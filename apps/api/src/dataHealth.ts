import {
  type DataHealthResponseDto,
  DataHealthResponseSchema,
  type DataHealthSummaryResponseDto,
  DataHealthSummaryQuerySchema,
  DataHealthSummaryResponseSchema,
  GetDataHealthQuerySchema,
} from "@tresorium/contracts";
import {
  type AccountCoverageSummary,
  addDaysIsoDay,
  assertIsoDay,
  assertValidPeriod,
  assertView,
  buildDisabledModuleFixPath,
  type CalculationReportSource,
  computeDataHealthContinuity,
  coverageGaps,
  type Ctx,
  type Currency,
  DATA_HEALTH_VERSION,
  type DataHealthIssueCode,
  type DataHealthReport,
  type DataHealthReportKey,
  type Day,
  enabled,
  evaluateStatementCoverage,
  evaluateTradeCostBasisGaps,
  ForbiddenError,
  type HealthIssue,
  type HealthIssueParamValue,
  type Id,
  inclusiveRangeToPeriod,
  isAllowedFixPath,
  isModuleKey,
  isRole,
  issuesFromWealthGaps,
  isUuid,
  type ModuleKey,
  type OpeningState,
  type Period,
  periodsOverlap,
  type Role,
  singleDayPeriod,
  type StatementCoverageEntry,
  ValidationError,
  type View,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import { mapWealthGaps, resolveExpectedTradingSessionDay } from "./backfill.js";
import { getOkiYearSummaryDetail } from "./oki.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface GetDataHealthOptions {
  readonly accountId?: Id;
  readonly report?: DataHealthReportKey;
  /**
   * Optional set of transaction IDs excluded from AI/MCP health diagnostics
   * (e.g. bank transactions reconciled with child allowance entries).
   */
  readonly excludeTransactionIds?: readonly Id[];
  /**
   * Optional set of document IDs excluded from AI/MCP health diagnostics
   * (e.g. receipts linked to allowance-reconciled transactions).
   */
  readonly excludeDocumentIds?: readonly Id[];
}

const SEVERITY_ORDER: Readonly<Record<HealthIssue["severity"], number>> = {
  error: 0,
  warning: 1,
  info: 2,
};

function sanitizeParamValue(
  value: HealthIssueParamValue,
): HealthIssueParamValue {
  if (typeof value === "string") {
    return value.length > 128 ? value.slice(0, 128) : value;
  }
  return value;
}

function sanitizeParams(
  raw: Record<string, HealthIssueParamValue>,
): Readonly<Record<string, HealthIssueParamValue>> {
  const out: Record<string, HealthIssueParamValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = sanitizeParamValue(value);
  }
  return out;
}

function buildSafeIssue(
  issue: HealthIssue,
  enabledModules: readonly ModuleKey[],
): HealthIssue {
  const safeFixPath = isAllowedFixPath(issue.fixPath, enabledModules)
    ? issue.fixPath
    : issue.sourceModule
      ? buildDisabledModuleFixPath(issue.sourceModule)
      : "/dashboard";
  return {
    ...issue,
    fixPath: safeFixPath,
    params: sanitizeParams({ ...issue.params }),
  };
}

function compareIssues(a: HealthIssue, b: HealthIssue): number {
  const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
  if (sevDiff !== 0) return sevDiff;
  if (a.period.from !== b.period.from) {
    return a.period.from < b.period.from ? -1 : 1;
  }
  if (a.code !== b.code) {
    return a.code < b.code ? -1 : 1;
  }
  if (a.resourceId !== b.resourceId) {
    return a.resourceId < b.resourceId ? -1 : 1;
  }
  return a.fixPath < b.fixPath ? -1 : a.fixPath > b.fixPath ? 1 : 0;
}

function buildInstrumentCandidateKeys(
  kind: string,
  mic: string | null,
  symbol: string,
): string[] {
  const sym = symbol.trim().toUpperCase();
  const normMic = (mic ?? "").trim().toUpperCase();
  const keys = new Set<string>();
  if (sym.length === 0) return [];
  if (kind === "crypto") {
    keys.add(`crypto:${symbol.trim().toLowerCase()}`);
    keys.add(symbol.trim().toLowerCase());
    keys.add(sym);
  } else if (kind === "metal") {
    keys.add(`metal:${sym}`);
    keys.add(sym);
  } else {
    if (normMic.length > 0) {
      keys.add(`equity:${normMic}:${sym}`);
      keys.add(`${kind}:${normMic}:${sym}`);
      keys.add(`${normMic}:${sym}`);
    }
    keys.add(sym);
  }
  return [...keys];
}

function parseEnabledModules(raw: unknown): ModuleKey[] {
  if (!Array.isArray(raw)) return [];
  const out: ModuleKey[] = [];
  for (const item of raw) {
    if (typeof item === "string" && isModuleKey(item)) {
      out.push(item);
    }
  }
  return out;
}

/**
 * Evaluates workspace data health strictly under PostgreSQL `FORCE RLS` and
 * the caller's `view` (`mine` | `ours` | `all`), returning a structured
 * `CalculationReport<HealthIssue[]>` with ZERO numeric score and ZERO raw
 * bank/document descriptions.
 */
export async function getDataHealth(
  tx: Tx,
  view: View,
  period: Period,
  options: GetDataHealthOptions = {},
): Promise<DataHealthReport> {
  const validView = assertView(view);
  const validPeriod = assertValidPeriod(period);
  if (options.accountId !== undefined && !isUuid(options.accountId)) {
    throw new ValidationError("Invalid accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  const excludedTxIds =
    options.excludeTransactionIds && options.excludeTransactionIds.length > 0
      ? [...new Set(options.excludeTransactionIds.filter((id) => isUuid(id)))]
      : [];
  const excludedDocIds =
    options.excludeDocumentIds && options.excludeDocumentIds.length > 0
      ? [...new Set(options.excludeDocumentIds.filter((id) => isUuid(id)))]
      : [];

  const moduleEnabled = await enabled(tx, "data_health");
  if (!moduleEnabled) {
    throw new ForbiddenError(
      "Module 'data_health' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }

  const wsRes = await tx.client.query<{
    id: string;
    base_currency: string;
    timezone: string;
    country: string;
    enabled_modules: unknown;
  }>(
    `SELECT id, base_currency, timezone, country, enabled_modules
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const ws = wsRes.rows[0];
  if (!ws) {
    throw new ForbiddenError("Workspace context is not accessible", {
      code: "FORBIDDEN_WORKSPACE",
    });
  }

  const workspaceId: Id = ws.id;
  const baseCurrency = ws.base_currency as Currency;
  const enabledModules = parseEnabledModules(ws.enabled_modules);
  const enabledSet = new Set<ModuleKey>(enabledModules);
  const receiptsEnabled = enabledSet.has("receipts_invoices");
  const investmentsEnabled = enabledSet.has("investments_net_worth");
  const countryPacksEnabled = enabledSet.has("country_packs");

  const today = getTodayInTimeZone(ws.timezone);
  const inclusiveEndDay = addDaysIsoDay(validPeriod.to, -1);
  const referenceEndDay: Day =
    inclusiveEndDay <= today ? inclusiveEndDay : today;
  const asOfDay: Day = referenceEndDay;

  const scopeIds = await visibleScopes(tx, validView);

  const sources: CalculationReportSource[] = [
    { id: "ledger", day: asOfDay, version: DATA_HEALTH_VERSION },
    { id: "statement_coverage", day: asOfDay, version: "035" },
  ];
  if (receiptsEnabled) {
    sources.push({ id: "documents", day: asOfDay, version: "v1" });
  }
  if (investmentsEnabled) {
    sources.push({ id: "market_and_lots", day: asOfDay, version: "v1" });
  }

  const assumptions = [
    "Period is half-open [from, to) in ISO calendar days.",
    "Statement gaps are derived strictly from confirmed committed statement_coverage intervals, never from spending silence.",
    "Valuations are checked against expected exchange trading sessions (Mon-Fri or 24/7 for CRYPTO).",
    "No numeric health score is computed; every issue links directly to its allowed remediation route.",
  ];

  if (scopeIds.length === 0) {
    return {
      view: validView,
      value: [],
      period: validPeriod,
      currency: baseCurrency,
      complete: true,
      missing: [],
      sources,
      asOf: asOfDay,
      version: DATA_HEALTH_VERSION,
      assumptions,
      coverageStatus: "unknown",
      completeSince: null,
      statementCompleteSince: null,
      affectedReports: [],
      accountCoverage: [],
    };
  }

  const accountFilter = options.accountId ?? null;
  const collectedIssues: HealthIssue[] = [];
  const pushIssue = (issue: HealthIssue): void => {
    collectedIssues.push(buildSafeIssue(issue, enabledModules));
  };

  // =========================================================================
  // 1. Active accounts, statement coverage & opening_state = 'unknown'
  // =========================================================================
  const accountsRes = await tx.client.query<{
    id: string;
    currency: string;
    opening_state: OpeningState;
    opening_balance_minor: string;
    opening_balance_on: string;
  }>(
    `SELECT
       id,
       currency,
       opening_state,
       opening_balance_minor::text AS opening_balance_minor,
       opening_balance_on::text AS opening_balance_on
     FROM public.accounts
     WHERE scope_id = ANY($1::uuid[])
       AND archived_at IS NULL
       AND ($2::uuid IS NULL OR id = $2::uuid)
     ORDER BY created_at ASC, id ASC`,
    [scopeIds, accountFilter],
  );

  const activeAccounts = accountsRes.rows;
  const activeAccountIds = activeAccounts.map((a) => a.id);
  const coreForeignCurrencies = new Set<string>();
  for (const acc of activeAccounts) {
    if (acc.currency !== baseCurrency) {
      coreForeignCurrencies.add(acc.currency);
    }
  }

  const activeAccountIdsWithActivity = new Set<Id>();
  const accountCoverage: AccountCoverageSummary[] = [];

  if (activeAccountIds.length > 0) {
    const activityRes = await tx.client.query<{ account_id: string }>(
      `SELECT DISTINCT account_id
       FROM (
         SELECT account_id
         FROM public.transactions
         WHERE scope_id = ANY($1::uuid[])
           AND account_id = ANY($2::uuid[])
           AND status = 'posted'
           AND voided_at IS NULL${
             excludedTxIds.length > 0
               ? "\n           AND NOT (id = ANY($3::uuid[]))"
               : ""
           }
         UNION
         SELECT account_id
         FROM public.import_batches
         WHERE scope_id = ANY($1::uuid[])
           AND account_id = ANY($2::uuid[])
           AND status IN ('committed', 'partially_reversed')
       ) AS src`,
      excludedTxIds.length > 0
        ? [scopeIds, activeAccountIds, excludedTxIds]
        : [scopeIds, activeAccountIds],
    );
    for (const row of activityRes.rows) {
      activeAccountIdsWithActivity.add(row.account_id);
    }

    const coverageRes = await tx.client.query<{
      id: string;
      account_id: string;
      batch_id: string;
      from_day: string;
      to_day: string;
      confirmed: boolean;
      closing_minor: string | null;
      batch_status: string;
    }>(
      `SELECT
         sc.id,
         sc.account_id,
         sc.batch_id,
         sc.from_day::text AS from_day,
         sc.to_day::text AS to_day,
         sc.confirmed,
         sc.closing_minor::text AS closing_minor,
         ib.status AS batch_status
       FROM public.statement_coverage AS sc
       JOIN public.import_batches AS ib
         ON ib.workspace_id = sc.workspace_id
        AND ib.scope_id = sc.scope_id
        AND ib.id = sc.batch_id
       WHERE sc.scope_id = ANY($1::uuid[])
         AND sc.account_id = ANY($2::uuid[])
       ORDER BY sc.from_day ASC, sc.to_day ASC, sc.id ASC`,
      [scopeIds, activeAccountIds],
    );

    const coverageByAccount = new Map<Id, StatementCoverageEntry[]>();
    for (const row of coverageRes.rows) {
      const list = coverageByAccount.get(row.account_id) ?? [];
      list.push({
        batchId: row.batch_id,
        fromDay: assertIsoDay(row.from_day),
        toDay: assertIsoDay(row.to_day),
        confirmed: row.confirmed,
        batchStatus: row.batch_status,
        closingMinor:
          row.closing_minor !== null ? BigInt(row.closing_minor) : null,
      });
      coverageByAccount.set(row.account_id, list);
    }

    for (const acc of activeAccounts) {
      const entries = coverageByAccount.get(acc.id) ?? [];
      const evalRes = evaluateStatementCoverage(entries);
      accountCoverage.push({
        accountId: acc.id,
        status: evalRes.status,
        openingState: acc.opening_state,
        coveredRanges: evalRes.coveredRanges,
        gaps: evalRes.gaps,
        completeSince: evalRes.completeSince,
        coveredThrough: evalRes.coveredThrough,
      });

      for (const gap of evalRes.gaps) {
        if (!periodsOverlap(gap, validPeriod)) continue;
        pushIssue({
          code: "STATEMENT_GAP",
          category: "statements",
          severity: "warning",
          resourceId: acc.id,
          period: gap,
          reports: ["accounts", "cashflow", "budgets", "net_worth"],
          fixPath: `/import?accountId=${encodeURIComponent(acc.id)}&from=${encodeURIComponent(gap.from)}&to=${encodeURIComponent(gap.to)}`,
          sourceModule: null,
          params: {
            accountId: acc.id,
            currency: acc.currency,
            missingFrom: gap.from,
            missingTo: gap.to,
          },
        });
      }

      if (
        evalRes.status === "unknown" &&
        activeAccountIdsWithActivity.has(acc.id)
      ) {
        pushIssue({
          code: "STATEMENT_COVERAGE_UNKNOWN",
          category: "statements",
          severity: "info",
          resourceId: acc.id,
          period: validPeriod,
          reports: ["accounts", "cashflow", "budgets"],
          fixPath: `/import?accountId=${encodeURIComponent(acc.id)}`,
          sourceModule: null,
          params: {
            accountId: acc.id,
            currency: acc.currency,
          },
        });
      }

      if (acc.opening_state === "unknown") {
        pushIssue({
          code: "OPENING_BALANCE_UNKNOWN",
          category: "balances",
          severity: "warning",
          resourceId: acc.id,
          period: validPeriod,
          reports: ["accounts", "net_worth"],
          fixPath: `/accounts?accountId=${encodeURIComponent(acc.id)}`,
          sourceModule: null,
          params: {
            accountId: acc.id,
            currency: acc.currency,
            openingBalanceOn: acc.opening_balance_on,
          },
        });
      }
    }

    // =======================================================================
    // 2. Confirmed EOD closing balance reconciliation
    // =======================================================================
    const eodRes = await tx.client.query<{
      id: string;
      account_id: string;
      batch_id: string;
      to_day: string;
      declared_closing_minor: string;
      currency: string;
      opening_state: OpeningState;
      opening_balance_minor: string;
      opening_balance_on: string;
      posted_delta_minor: string;
      raw_posted_delta_minor: string;
    }>(
      `SELECT
         sc.id,
         sc.account_id,
         sc.batch_id,
         sc.to_day::text AS to_day,
         sc.closing_minor::text AS declared_closing_minor,
         a.currency,
         a.opening_state,
         a.opening_balance_minor::text AS opening_balance_minor,
         a.opening_balance_on::text AS opening_balance_on,
         COALESCE((
           SELECT SUM(t.amount_minor)
           FROM public.transactions AS t
           WHERE t.workspace_id = sc.workspace_id
             AND t.scope_id = sc.scope_id
             AND t.account_id = sc.account_id
             AND t.status = 'posted'
             AND t.voided_at IS NULL
             AND t.booked_on >= a.opening_balance_on
             AND t.booked_on <= sc.to_day${
               excludedTxIds.length > 0
                 ? "\n             AND NOT (t.id = ANY($5::uuid[]))"
                 : ""
             }
         ), 0)::text AS posted_delta_minor,
         COALESCE((
           SELECT SUM(t.amount_minor)
           FROM public.transactions AS t
           WHERE t.workspace_id = sc.workspace_id
             AND t.scope_id = sc.scope_id
             AND t.account_id = sc.account_id
             AND t.status = 'posted'
             AND t.voided_at IS NULL
             AND t.booked_on >= a.opening_balance_on
             AND t.booked_on <= sc.to_day
         ), 0)::text AS raw_posted_delta_minor
       FROM public.statement_coverage AS sc
       JOIN public.import_batches AS ib
         ON ib.workspace_id = sc.workspace_id
        AND ib.scope_id = sc.scope_id
        AND ib.id = sc.batch_id
       JOIN public.accounts AS a
         ON a.workspace_id = sc.workspace_id
        AND a.scope_id = sc.scope_id
        AND a.id = sc.account_id
       WHERE sc.scope_id = ANY($1::uuid[])
         AND sc.account_id = ANY($2::uuid[])
         AND sc.confirmed = true
         AND sc.closing_minor IS NOT NULL
         AND ib.status = 'committed'
         AND a.archived_at IS NULL
         AND a.opening_state = 'known'
         AND sc.to_day >= $3::date
         AND sc.to_day < $4::date
       ORDER BY sc.to_day DESC, sc.id ASC`,
      excludedTxIds.length > 0
        ? [scopeIds, activeAccountIds, validPeriod.from, validPeriod.to, excludedTxIds]
        : [scopeIds, activeAccountIds, validPeriod.from, validPeriod.to],
    );

    for (const row of eodRes.rows) {
      const toDay = assertIsoDay(row.to_day);
      const openingOn = assertIsoDay(row.opening_balance_on);
      const actualMinor =
        toDay < openingOn
          ? 0n
          : BigInt(row.opening_balance_minor) + BigInt(row.posted_delta_minor);
      const rawActualMinor =
        toDay < openingOn
          ? 0n
          : BigInt(row.opening_balance_minor) + BigInt(row.raw_posted_delta_minor);
      const declaredMinor = BigInt(row.declared_closing_minor);
      // When AI exclusion is active and the full bank statement is already genuinely
      // reconciled (rawActualMinor === declaredMinor), suppress any spurious delta
      // caused solely by excluding allowance-reconciled transactions.
      if (excludedTxIds.length > 0 && rawActualMinor === declaredMinor) {
        continue;
      }
      const deltaMinor = actualMinor - declaredMinor;
      if (deltaMinor !== 0n) {
        pushIssue({
          code: "BALANCE_UNRECONCILED",
          category: "balances",
          severity: "error",
          resourceId: row.account_id,
          period: singleDayPeriod(toDay),
          reports: ["accounts", "net_worth"],
          fixPath: `/accounts?accountId=${encodeURIComponent(row.account_id)}&asOf=${encodeURIComponent(toDay)}`,
          sourceModule: null,
          params: {
            accountId: row.account_id,
            batchId: row.batch_id,
            currency: row.currency,
            asOfDay: toDay,
            declaredMinor: declaredMinor.toString(),
            actualMinor: actualMinor.toString(),
            deltaMinor: deltaMinor.toString(),
          },
        });
      }
    }
  }

  // =========================================================================
  // 3. Partially reversed import batches
  // =========================================================================
  const partialBatchRes = await tx.client.query<{
    id: string;
    account_id: string;
    format: string;
    batch_day: string;
    min_booked_on: string | null;
    max_booked_on: string | null;
    cov_from_day: string | null;
    cov_to_day: string | null;
    reversed_count: number;
    blocked_count: number;
  }>(
    `SELECT
       ib.id,
       ib.account_id,
       ib.format,
       COALESCE(ib.committed_at, ib.created_at)::date::text AS batch_day,
       (SELECT MIN(ir.booked_on)::text
        FROM public.import_rows AS ir
        WHERE ir.workspace_id = ib.workspace_id
          AND ir.scope_id = ib.scope_id
          AND ir.batch_id = ib.id) AS min_booked_on,
       (SELECT MAX(ir.booked_on)::text
        FROM public.import_rows AS ir
        WHERE ir.workspace_id = ib.workspace_id
          AND ir.scope_id = ib.scope_id
          AND ir.batch_id = ib.id) AS max_booked_on,
       (SELECT sc.from_day::text
        FROM public.statement_coverage AS sc
        WHERE sc.workspace_id = ib.workspace_id
          AND sc.scope_id = ib.scope_id
          AND sc.batch_id = ib.id
        LIMIT 1) AS cov_from_day,
       (SELECT sc.to_day::text
        FROM public.statement_coverage AS sc
        WHERE sc.workspace_id = ib.workspace_id
          AND sc.scope_id = ib.scope_id
          AND sc.batch_id = ib.id
        LIMIT 1) AS cov_to_day,
       COALESCE((SELECT COUNT(ie.id) FILTER (WHERE re.id IS NOT NULL)::int
        FROM public.import_effects AS ie
        LEFT JOIN public.reversal_effects AS re
          ON re.workspace_id = ie.workspace_id
         AND re.scope_id = ie.scope_id
         AND re.effect_id = ie.id
        WHERE ie.workspace_id = ib.workspace_id
          AND ie.scope_id = ib.scope_id
          AND ie.batch_id = ib.id), 0) AS reversed_count,
       COALESCE((SELECT COUNT(ie.id) FILTER (WHERE re.id IS NULL)::int
        FROM public.import_effects AS ie
        LEFT JOIN public.reversal_effects AS re
          ON re.workspace_id = ie.workspace_id
         AND re.scope_id = ie.scope_id
         AND re.effect_id = ie.id
        WHERE ie.workspace_id = ib.workspace_id
          AND ie.scope_id = ib.scope_id
          AND ie.batch_id = ib.id), 0) AS blocked_count
     FROM public.import_batches AS ib
     WHERE ib.scope_id = ANY($1::uuid[])
       AND ib.status = 'partially_reversed'
       AND ($2::uuid IS NULL OR ib.account_id = $2::uuid)
     ORDER BY ib.created_at DESC, ib.id ASC`,
    [scopeIds, accountFilter],
  );

  for (const row of partialBatchRes.rows) {
    const issuePeriod =
      row.min_booked_on && row.max_booked_on
        ? inclusiveRangeToPeriod(
            assertIsoDay(row.min_booked_on),
            assertIsoDay(row.max_booked_on),
          )
        : row.cov_from_day && row.cov_to_day
          ? inclusiveRangeToPeriod(
              assertIsoDay(row.cov_from_day),
              assertIsoDay(row.cov_to_day),
            )
          : singleDayPeriod(assertIsoDay(row.batch_day));
    if (!periodsOverlap(issuePeriod, validPeriod)) continue;
    pushIssue({
      code: "IMPORT_PARTIAL_ROLLBACK",
      category: "balances",
      severity: "warning",
      resourceId: row.id,
      period: issuePeriod,
      reports: ["accounts", "cashflow", "budgets", "net_worth"],
      fixPath: `/import?accountId=${encodeURIComponent(row.account_id)}&batchId=${encodeURIComponent(row.id)}`,
      sourceModule: null,
      params: {
        accountId: row.account_id,
        batchId: row.id,
        format: row.format,
        reversedCount: row.reversed_count,
        blockedCount: row.blocked_count,
      },
    });
  }

  // =========================================================================
  // 4. Import row conflicts / errors (NEVER selects payee/title/source_id!)
  // =========================================================================
  const conflictRowsRes = await tx.client.query<{
    batch_id: string;
    account_id: string;
    batch_status: string;
    row_count: number;
    min_booked_on: string;
    max_booked_on: string;
    error_codes: string[] | null;
  }>(
    `SELECT
       ir.batch_id,
       ib.account_id,
       ib.status AS batch_status,
       COUNT(*)::int AS row_count,
       MIN(ir.booked_on)::text AS min_booked_on,
       MAX(ir.booked_on)::text AS max_booked_on,
       ARRAY_AGG(DISTINCT ir.error_code) FILTER (WHERE ir.error_code IS NOT NULL) AS error_codes
     FROM public.import_rows AS ir
     JOIN public.import_batches AS ib
       ON ib.workspace_id = ir.workspace_id
      AND ib.scope_id = ir.scope_id
      AND ib.id = ir.batch_id
     WHERE ir.scope_id = ANY($1::uuid[])
       AND ($2::uuid IS NULL OR ib.account_id = $2::uuid)
       AND (
         (ir.decision = 'conflict'
           AND ib.status IN ('preview', 'committed', 'partially_reversed')
           AND (ib.status <> 'preview' OR ib.expires_at > now())
           AND (ir.error_code IS NULL OR ir.error_code NOT IN ('INBOX_REVIEW_REQUIRED', 'PRIOR_REVIEW_REQUIRED')))
         OR (ir.decision = 'error'
           AND ib.status IN ('committed', 'partially_reversed'))
       )
       AND ir.booked_on >= $3::date
       AND ir.booked_on < $4::date
     GROUP BY ir.batch_id, ib.account_id, ib.status
     ORDER BY MIN(ir.booked_on) ASC, ir.batch_id ASC`,
    [scopeIds, accountFilter, validPeriod.from, validPeriod.to],
  );

  for (const row of conflictRowsRes.rows) {
    const errorCodes = (row.error_codes ?? [])
      .filter((c) => /^[A-Z0-9_]{1,64}$/.test(c))
      .sort()
      .slice(0, 4);
    pushIssue({
      code: "IMPORT_CONFLICT",
      category: "imports",
      severity: "error",
      resourceId: row.batch_id,
      period: inclusiveRangeToPeriod(
        assertIsoDay(row.min_booked_on),
        assertIsoDay(row.max_booked_on),
      ),
      reports: ["accounts", "cashflow", "budgets", "net_worth"],
      fixPath: `/import?accountId=${encodeURIComponent(row.account_id)}&batchId=${encodeURIComponent(row.batch_id)}`,
      sourceModule: null,
      params: {
        accountId: row.account_id,
        batchId: row.batch_id,
        batchStatus: row.batch_status,
        conflictCount: row.row_count,
        errorCodes: errorCodes.join(","),
      },
    });
  }

  // =========================================================================
  // 5. Subsequent booking confirmations conflicts (ZERO raw text!)
  // =========================================================================
  const confirmationConflictRes = await tx.client.query<{
    transaction_id: string;
    account_id: string;
    booked_on: string;
    tx_status: string;
    tx_voided: boolean;
    confirmation_count: number;
    distinct_sources: number;
  }>(
    `SELECT
       t.id AS transaction_id,
       t.account_id,
       t.booked_on::text AS booked_on,
       t.status AS tx_status,
       (t.voided_at IS NOT NULL) AS tx_voided,
       COUNT(bc.id)::int AS confirmation_count,
       COUNT(DISTINCT bc.source)::int AS distinct_sources
     FROM public.booking_confirmations AS bc
     JOIN public.transactions AS t
       ON t.workspace_id = bc.workspace_id
      AND t.scope_id = bc.scope_id
      AND t.id = bc.transaction_id
     LEFT JOIN public.import_batches AS ib
       ON ib.workspace_id = bc.workspace_id
      AND ib.scope_id = bc.scope_id
      AND ib.id = bc.batch_id
     WHERE bc.scope_id = ANY($1::uuid[])
       AND bc.state = 'confirmed'
       AND ($2::uuid IS NULL OR t.account_id = $2::uuid)
       AND t.booked_on >= $3::date
       AND t.booked_on < $4::date${
         excludedTxIds.length > 0
           ? "\n       AND NOT (t.id = ANY($5::uuid[]))"
           : ""
       }
     GROUP BY t.workspace_id, t.scope_id, t.id, t.account_id, t.booked_on, t.status, t.voided_at, t.source, t.source_id
     HAVING
       t.status = 'voided'
       OR t.voided_at IS NOT NULL
       OR EXISTS (
         SELECT 1
         FROM public.booking_confirmations AS bc2
         WHERE bc2.workspace_id = t.workspace_id
           AND bc2.scope_id = t.scope_id
           AND bc2.state = 'confirmed'
           AND bc2.transaction_id = t.id
           AND bc2.source_ref !~ '^[0-9a-f]{64}$'
           AND bc2.source_ref NOT LIKE 'fp:%'
         GROUP BY bc2.source
         HAVING COUNT(DISTINCT bc2.source_ref) >= 2
       )
       OR BOOL_OR(
         t.source_id IS NOT NULL
         AND bc.source = t.source
         AND bc.source_ref !~ '^[0-9a-f]{64}$'
         AND bc.source_ref NOT LIKE 'fp:%'
         AND bc.source_ref <> t.source_id
       )
       OR (
         BOOL_OR(ib.status IN ('reversed', 'partially_reversed'))
         AND BOOL_OR(bc.batch_id IS NULL)
       )
     ORDER BY t.booked_on ASC, t.id ASC`,
    excludedTxIds.length > 0
      ? [scopeIds, accountFilter, validPeriod.from, validPeriod.to, excludedTxIds]
      : [scopeIds, accountFilter, validPeriod.from, validPeriod.to],
  );

  for (const row of confirmationConflictRes.rows) {
    pushIssue({
      code: "IMPORT_CONFIRMATION_CONFLICT",
      category: "imports",
      severity: "warning",
      resourceId: row.transaction_id,
      period: singleDayPeriod(assertIsoDay(row.booked_on)),
      reports: ["accounts", "cashflow"],
      fixPath: `/transactions?accountId=${encodeURIComponent(row.account_id)}&txId=${encodeURIComponent(row.transaction_id)}`,
      sourceModule: null,
      params: {
        accountId: row.account_id,
        confirmationCount: row.confirmation_count,
        distinctSources: row.distinct_sources,
        txVoided: row.tx_status === "voided" || row.tx_voided,
      },
    });
  }

  // =========================================================================
  // 5b. Unresolved Inbox bidirectional reconciliation reviews (ZERO raw text!)
  // =========================================================================
  const inboxBankReviewRes = await tx.client.query<{
    account_id: string;
    review_count: number;
    distinct_sources: number;
    min_day: string;
    max_day: string;
  }>(
    `SELECT
       bc.account_id,
       COUNT(bc.id)::int AS review_count,
       COUNT(DISTINCT bc.source)::int AS distinct_sources,
       MIN(
         COALESCE(
           CASE
             WHEN bc.bank_row_payload->>'booked' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
             THEN (bc.bank_row_payload->>'booked')::date
             ELSE NULL
           END,
           bc.confirmed_at::date
         )
       )::text AS min_day,
       MAX(
         COALESCE(
           CASE
             WHEN bc.bank_row_payload->>'booked' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
             THEN (bc.bank_row_payload->>'booked')::date
             ELSE NULL
           END,
           bc.confirmed_at::date
         )
       )::text AS max_day
     FROM public.booking_confirmations AS bc
     WHERE bc.scope_id = ANY($1::uuid[])
       AND bc.state = 'review_required'
       AND bc.account_id IS NOT NULL
       AND ($2::uuid IS NULL OR bc.account_id = $2::uuid)
       AND NOT EXISTS (
         SELECT 1
         FROM public.booking_confirmations AS res
         WHERE res.workspace_id = bc.workspace_id
           AND res.scope_id = bc.scope_id
           AND res.resolves_confirmation_id = bc.id
       )
       AND NOT EXISTS (
         SELECT 1
         FROM public.booking_review_dismissals AS brd
         WHERE brd.workspace_id = bc.workspace_id
           AND brd.scope_id = bc.scope_id
           AND brd.confirmation_id = bc.id
       )
       AND COALESCE(
         CASE
           WHEN bc.bank_row_payload->>'booked' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
           THEN (bc.bank_row_payload->>'booked')::date
           ELSE NULL
         END,
         bc.confirmed_at::date
       ) >= $3::date
       AND COALESCE(
         CASE
           WHEN bc.bank_row_payload->>'booked' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
           THEN (bc.bank_row_payload->>'booked')::date
           ELSE NULL
         END,
         bc.confirmed_at::date
       ) < $4::date
     GROUP BY bc.account_id
     ORDER BY MIN(
       COALESCE(
         CASE
           WHEN bc.bank_row_payload->>'booked' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
           THEN (bc.bank_row_payload->>'booked')::date
           ELSE NULL
         END,
         bc.confirmed_at::date
       )
     ) ASC, bc.account_id ASC`,
    [scopeIds, accountFilter, validPeriod.from, validPeriod.to],
  );

  const inboxBookingReviewRes = await tx.client.query<{
    account_id: string;
    booking_count: number;
    min_day: string;
    max_day: string;
  }>(
    `SELECT
       t.account_id,
       COUNT(ib.id)::int AS booking_count,
       MIN(t.booked_on)::text AS min_day,
       MAX(t.booked_on)::text AS max_day
     FROM public.inbox_bookings AS ib
     JOIN public.transactions AS t
       ON t.workspace_id = ib.workspace_id
      AND t.scope_id = ib.scope_id
      AND t.id = ib.transaction_id
     WHERE ib.scope_id = ANY($1::uuid[])
       AND ib.reconciliation_state = 'review_required'
       AND t.status = 'posted'
       AND ($2::uuid IS NULL OR t.account_id = $2::uuid)
       AND t.booked_on >= $3::date
       AND t.booked_on < $4::date${
         excludedTxIds.length > 0
           ? "\n       AND NOT (t.id = ANY($5::uuid[]))"
           : ""
       }
     GROUP BY t.account_id
     ORDER BY MIN(t.booked_on) ASC, t.account_id ASC`,
    excludedTxIds.length > 0
      ? [scopeIds, accountFilter, validPeriod.from, validPeriod.to, excludedTxIds]
      : [scopeIds, accountFilter, validPeriod.from, validPeriod.to],
  );

  const inboxReviewByAccount = new Map<
    Id,
    {
      reviewCount: number;
      distinctSources: number;
      minDay: Day;
      maxDay: Day;
    }
  >();
  for (const row of inboxBankReviewRes.rows) {
    inboxReviewByAccount.set(row.account_id, {
      reviewCount: row.review_count,
      distinctSources: row.distinct_sources,
      minDay: assertIsoDay(row.min_day),
      maxDay: assertIsoDay(row.max_day),
    });
  }
  for (const row of inboxBookingReviewRes.rows) {
    const existing = inboxReviewByAccount.get(row.account_id);
    const minDay = assertIsoDay(row.min_day);
    const maxDay = assertIsoDay(row.max_day);
    if (!existing) {
      inboxReviewByAccount.set(row.account_id, {
        reviewCount: row.booking_count,
        distinctSources: 1,
        minDay,
        maxDay,
      });
    } else {
      existing.reviewCount = Math.max(existing.reviewCount, row.booking_count);
      if (minDay < existing.minDay) existing.minDay = minDay;
      if (maxDay > existing.maxDay) existing.maxDay = maxDay;
    }
  }

  for (const [accountId, summary] of inboxReviewByAccount.entries()) {
    const issuePeriod = inclusiveRangeToPeriod(summary.minDay, summary.maxDay);
    if (!enabledSet.has("inbox")) {
      pushIssue({
        code: "SOURCE_MODULE_DISABLED",
        category: "modules",
        severity: "warning",
        resourceId: accountId,
        period: issuePeriod,
        reports: ["accounts", "cashflow", "budgets", "net_worth"],
        fixPath: buildDisabledModuleFixPath("inbox"),
        sourceModule: "inbox",
        params: {
          moduleKey: "inbox",
          accountId,
          reviewCount: summary.reviewCount,
        },
      });
    } else {
      pushIssue({
        code: "IMPORT_CONFIRMATION_CONFLICT",
        category: "imports",
        severity: "warning",
        resourceId: accountId,
        period: issuePeriod,
        reports: ["accounts", "cashflow", "budgets", "net_worth"],
        fixPath: `/inbox?filter=review_required&accountId=${encodeURIComponent(accountId)}`,
        sourceModule: "inbox",
        params: {
          reconciliationKind: "inbox_review_required",
          accountId,
          confirmationCount: summary.reviewCount,
          distinctSources: summary.distinctSources,
        },
      });
    }
  }

  // =========================================================================
  // 6. Transfer pairs: inconsistent legs & pending proposals (ZERO raw text!)
  // =========================================================================
  const transferPairsRes = await tx.client.query<{
    id: string;
    status: string;
    fee_minor: string | null;
    left_account_id: string;
    left_booked_on: string;
    left_amount_minor: string;
    left_currency: string;
    left_status: string;
    left_voided: boolean;
    right_account_id: string;
    right_booked_on: string;
    right_amount_minor: string;
    right_currency: string;
    right_status: string;
    right_voided: boolean;
  }>(
    `SELECT
       tp.id,
       tp.status,
       tp.fee_minor::text AS fee_minor,
       lt.account_id AS left_account_id,
       lt.booked_on::text AS left_booked_on,
       lt.amount_minor::text AS left_amount_minor,
       lt.currency AS left_currency,
       lt.status AS left_status,
       (lt.voided_at IS NOT NULL) AS left_voided,
       rt.account_id AS right_account_id,
       rt.booked_on::text AS right_booked_on,
       rt.amount_minor::text AS right_amount_minor,
       rt.currency AS right_currency,
       rt.status AS right_status,
       (rt.voided_at IS NOT NULL) AS right_voided
     FROM public.transfer_pairs AS tp
     JOIN public.transactions AS lt
       ON lt.workspace_id = tp.workspace_id
      AND lt.scope_id = tp.scope_id
      AND lt.id = tp.left_transaction_id
     JOIN public.transactions AS rt
       ON rt.workspace_id = tp.workspace_id
      AND rt.scope_id = tp.scope_id
      AND rt.id = tp.right_transaction_id
     WHERE tp.scope_id = ANY($1::uuid[])
       AND tp.status IN ('proposed', 'confirmed')
       AND (
         $2::uuid IS NULL
         OR lt.account_id = $2::uuid
         OR rt.account_id = $2::uuid
       )
       AND LEAST(lt.booked_on, rt.booked_on) < $4::date
       AND GREATEST(lt.booked_on, rt.booked_on) >= $3::date${
         excludedTxIds.length > 0
           ? "\n       AND NOT (lt.id = ANY($5::uuid[]))\n       AND NOT (rt.id = ANY($5::uuid[]))"
           : ""
       }
     ORDER BY LEAST(lt.booked_on, rt.booked_on) ASC, tp.id ASC`,
    excludedTxIds.length > 0
      ? [scopeIds, accountFilter, validPeriod.from, validPeriod.to, excludedTxIds]
      : [scopeIds, accountFilter, validPeriod.from, validPeriod.to],
  );

  for (const row of transferPairsRes.rows) {
    const leftDay = assertIsoDay(row.left_booked_on);
    const rightDay = assertIsoDay(row.right_booked_on);
    const minDay = leftDay <= rightDay ? leftDay : rightDay;
    const maxDay = leftDay >= rightDay ? leftDay : rightDay;
    const pairPeriod = inclusiveRangeToPeriod(minDay, maxDay);

    const hasVoidedLeg =
      row.left_status === "voided" ||
      row.left_voided ||
      row.right_status === "voided" ||
      row.right_voided;
    const sameAccount = row.left_account_id === row.right_account_id;
    const leftAmt = BigInt(row.left_amount_minor);
    const rightAmt = BigInt(row.right_amount_minor);
    const sameSign =
      (leftAmt > 0n && rightAmt > 0n) ||
      (leftAmt < 0n && rightAmt < 0n) ||
      leftAmt === 0n ||
      rightAmt === 0n;

    let amountMismatch = false;
    if (row.left_currency === row.right_currency) {
      const absLeft = leftAmt < 0n ? -leftAmt : leftAmt;
      const absRight = rightAmt < 0n ? -rightAmt : rightAmt;
      const diff = absLeft >= absRight ? absLeft - absRight : absRight - absLeft;
      const feeAbs =
        row.fee_minor !== null
          ? BigInt(row.fee_minor) < 0n
            ? -BigInt(row.fee_minor)
            : BigInt(row.fee_minor)
          : 0n;
      amountMismatch = diff !== feeAbs;
    }

    if (hasVoidedLeg || sameAccount || sameSign || amountMismatch) {
      const reason = hasVoidedLeg
        ? "VOIDED_LEG"
        : sameAccount
          ? "SAME_ACCOUNT"
          : sameSign
            ? "SAME_SIGN"
            : "AMOUNT_MISMATCH";
      pushIssue({
        code: "TRANSFER_PAIR_INCONSISTENT",
        category: "transfers",
        severity: "error",
        resourceId: row.id,
        period: pairPeriod,
        reports: ["accounts", "cashflow", "budgets"],
        fixPath: `/transactions?pairId=${encodeURIComponent(row.id)}`,
        sourceModule: null,
        params: {
          pairStatus: row.status,
          reason,
        },
      });
    } else if (row.status === "proposed") {
      pushIssue({
        code: "TRANSFER_PROPOSAL_PENDING",
        category: "transfers",
        severity: "warning",
        resourceId: row.id,
        period: pairPeriod,
        reports: ["cashflow", "budgets", "accounts"],
        fixPath: `/transactions?pairId=${encodeURIComponent(row.id)}`,
        sourceModule: null,
        params: {
          pairStatus: row.status,
        },
      });
    }
  }

  // =========================================================================
  // 7. Incomplete documents (receipts_invoices) — ZERO filenames/vendors/notes
  // =========================================================================
  if (accountFilter === null) {
    const docsRes = await tx.client.query<{
      id: string;
      doc_type: string;
      status: string;
      effective_day: string;
      missing_captured_on: boolean;
      missing_total: boolean;
      missing_currency: boolean;
      missing_invoice_fields: boolean;
      is_unlinked: boolean;
    }>(
      `SELECT
         d.id,
         d.doc_type,
         d.status,
         COALESCE(d.captured_on, d.created_at::date)::text AS effective_day,
         (d.captured_on IS NULL) AS missing_captured_on,
         (d.total_minor IS NULL) AS missing_total,
         (d.currency IS NULL) AS missing_currency,
         (d.doc_type = 'invoice' AND (d.net_minor IS NULL OR d.vat_minor IS NULL OR d.counterparty_tax_id IS NULL)) AS missing_invoice_fields,
         NOT EXISTS (
           SELECT 1
           FROM public.document_transaction_links AS dtl
           WHERE dtl.workspace_id = d.workspace_id
             AND dtl.scope_id = d.scope_id
             AND dtl.document_id = d.id
         ) AS is_unlinked
       FROM public.documents AS d
       WHERE d.scope_id = ANY($1::uuid[])
         AND d.deleted_at IS NULL
         AND d.status IN ('pending', 'ready')
         AND COALESCE(d.captured_on, d.created_at::date) >= $2::date
         AND COALESCE(d.captured_on, d.created_at::date) < $3::date${
           excludedDocIds.length > 0
             ? "\n         AND NOT (d.id = ANY($4::uuid[]))"
             : ""
         }
         AND (
           d.status = 'pending'
           OR d.captured_on IS NULL
           OR d.total_minor IS NULL
           OR d.currency IS NULL
           OR (d.doc_type = 'invoice' AND (d.net_minor IS NULL OR d.vat_minor IS NULL OR d.counterparty_tax_id IS NULL))
           OR NOT EXISTS (
             SELECT 1
             FROM public.document_transaction_links AS dtl
             WHERE dtl.workspace_id = d.workspace_id
               AND dtl.scope_id = d.scope_id
               AND dtl.document_id = d.id
           )
         )
       ORDER BY COALESCE(d.captured_on, d.created_at::date) ASC, d.id ASC`,
      excludedDocIds.length > 0
        ? [scopeIds, validPeriod.from, validPeriod.to, excludedDocIds]
        : [scopeIds, validPeriod.from, validPeriod.to],
    );

    if (docsRes.rows.length > 0) {
      if (!receiptsEnabled) {
        pushIssue({
          code: "SOURCE_MODULE_DISABLED",
          category: "modules",
          severity: "info",
          resourceId: workspaceId,
          period: validPeriod,
          reports: ["documents"],
          fixPath: buildDisabledModuleFixPath("receipts_invoices"),
          sourceModule: "receipts_invoices",
          params: {
            moduleKey: "receipts_invoices",
          },
        });
      } else {
        for (const doc of docsRes.rows) {
          pushIssue({
            code: "DOCUMENT_INCOMPLETE",
            category: "documents",
            severity: doc.status === "pending" ? "error" : "warning",
            resourceId: doc.id,
            period: singleDayPeriod(assertIsoDay(doc.effective_day)),
            reports: ["documents"],
            fixPath: `/receipts/${encodeURIComponent(doc.id)}`,
            sourceModule: "receipts_invoices",
            params: {
              docType: doc.doc_type,
              status: doc.status,
              missingCapturedOn: doc.missing_captured_on,
              missingTotal: doc.missing_total,
              missingCurrency: doc.missing_currency,
              missingInvoiceFields: doc.missing_invoice_fields,
              unlinked: doc.is_unlinked,
            },
          });
        }
      }
    }
  }

  // =========================================================================
  // 8. Investments: lots.fx_pending, cost basis gaps, market_gaps,
  //    byok_market_gaps, stale valuations & valuation gaps
  // =========================================================================
  let hiddenInvestmentIssueDetected = false;

  if (accountFilter === null) {
    // 8a. lots.fx_pending
    const pendingLotsRes = await tx.client.query<{
      id: string;
      portfolio_id: string;
      tax_day: string;
      symbol: string;
      currency: string;
    }>(
      `SELECT
         l.id,
         l.portfolio_id,
         l.tax_day::text AS tax_day,
         i.symbol,
         i.currency
       FROM public.lots AS l
       JOIN public.instruments AS i ON i.id = l.instrument_id
       WHERE l.scope_id = ANY($1::uuid[])
         AND l.is_current = true
         AND l.fx_pending = true
         AND l.tax_day < $3::date
         AND (l.tax_day >= $2::date OR l.remaining_qty_atoms > 0)
       ORDER BY l.tax_day ASC, l.id ASC`,
      [scopeIds, validPeriod.from, validPeriod.to],
    );

    for (const row of pendingLotsRes.rows) {
      if (!investmentsEnabled) {
        hiddenInvestmentIssueDetected = true;
      } else {
        pushIssue({
          code: "LOT_FX_PENDING",
          category: "lots",
          severity: "error",
          resourceId: row.id,
          period: singleDayPeriod(assertIsoDay(row.tax_day)),
          reports: ["net_worth", "tax_pit38"],
          fixPath: `/investments?portfolioId=${encodeURIComponent(row.portfolio_id)}&lotId=${encodeURIComponent(row.id)}`,
          sourceModule: "investments_net_worth",
          params: {
            portfolioId: row.portfolio_id,
            symbol: row.symbol,
            currency: row.currency,
            sourceTable: "lots",
          },
        });
      }
    }

    // 8b. lot_matches.fx_pending
    const pendingMatchesRes = await tx.client.query<{
      id: string;
      lot_id: string;
      portfolio_id: string;
      disposed_tax_day: string;
      symbol: string;
      currency: string;
    }>(
      `SELECT
         lm.id,
         lm.lot_id,
         lm.portfolio_id,
         lm.disposed_tax_day::text AS disposed_tax_day,
         i.symbol,
         i.currency
       FROM public.lot_matches AS lm
       JOIN public.instruments AS i ON i.id = lm.instrument_id
       WHERE lm.scope_id = ANY($1::uuid[])
         AND lm.is_current = true
         AND lm.fx_pending = true
         AND lm.disposed_tax_day >= $2::date
         AND lm.disposed_tax_day < $3::date
       ORDER BY lm.disposed_tax_day ASC, lm.id ASC`,
      [scopeIds, validPeriod.from, validPeriod.to],
    );

    for (const row of pendingMatchesRes.rows) {
      if (!investmentsEnabled) {
        hiddenInvestmentIssueDetected = true;
      } else {
        pushIssue({
          code: "LOT_FX_PENDING",
          category: "lots",
          severity: "error",
          resourceId: row.id,
          period: singleDayPeriod(assertIsoDay(row.disposed_tax_day)),
          reports: ["net_worth", "tax_pit38"],
          fixPath: `/tax?lotId=${encodeURIComponent(row.lot_id)}`,
          sourceModule: "investments_net_worth",
          params: {
            portfolioId: row.portfolio_id,
            symbol: row.symbol,
            currency: row.currency,
            sourceTable: "lot_matches",
          },
        });
      }
    }

    // 8c. dividends.fx_pending
    const pendingDivsRes = await tx.client.query<{
      id: string;
      portfolio_id: string;
      pay_day: string;
      symbol: string;
      gross_currency: string;
    }>(
      `SELECT
         d.id,
         d.portfolio_id,
         d.pay_day::text AS pay_day,
         i.symbol,
         d.gross_currency
       FROM public.dividends AS d
       JOIN public.instruments AS i ON i.id = d.instrument_id
       WHERE d.scope_id = ANY($1::uuid[])
         AND d.fx_pending = true
         AND d.pay_day >= $2::date
         AND d.pay_day < $3::date
       ORDER BY d.pay_day ASC, d.id ASC`,
      [scopeIds, validPeriod.from, validPeriod.to],
    );

    for (const row of pendingDivsRes.rows) {
      if (!investmentsEnabled) {
        hiddenInvestmentIssueDetected = true;
      } else {
        pushIssue({
          code: "LOT_FX_PENDING",
          category: "lots",
          severity: "error",
          resourceId: row.id,
          period: singleDayPeriod(assertIsoDay(row.pay_day)),
          reports: ["tax_pit38"],
          fixPath: `/tax?dividendId=${encodeURIComponent(row.id)}`,
          sourceModule: "investments_net_worth",
          params: {
            portfolioId: row.portfolio_id,
            symbol: row.symbol,
            currency: row.gross_currency,
            sourceTable: "dividends",
          },
        });
      }
    }

    // 8d. Cost basis gaps: split-adjusted uncovered broker sells & missing-cost buys
    const tradeTimelineRes = await tx.client.query<{
      trade_id: string;
      scope_id: string;
      portfolio_id: string;
      instrument_id: string;
      symbol: string;
      kind: "buy" | "sell" | "split";
      tax_day: string;
      qty_atoms: string | null;
      qty_scale: number | null;
      gross_minor: string | null;
      split_n: string | null;
      split_d: string | null;
    }>(
      `SELECT
         t.id AS trade_id,
         t.scope_id,
         t.portfolio_id,
         t.instrument_id,
         i.symbol,
         t.kind,
         t.tax_day::text AS tax_day,
         t.qty_atoms::text AS qty_atoms,
         t.qty_scale,
         t.gross_minor::text AS gross_minor,
         t.split_n::text AS split_n,
         t.split_d::text AS split_d
       FROM public.trades AS t
       JOIN public.instruments AS i ON i.id = t.instrument_id
       WHERE t.scope_id = ANY($1::uuid[])
         AND t.status = 'active'
         AND t.instrument_id IS NOT NULL
         AND t.kind IN ('buy', 'sell', 'split')
         AND t.tax_day < $2::date
       ORDER BY t.scope_id ASC, t.portfolio_id ASC, t.instrument_id ASC, t.occurred_at ASC, t.sequence ASC, t.id ASC`,
      [scopeIds, validPeriod.to],
    );

    const tradeCostBasisGaps = evaluateTradeCostBasisGaps(
      tradeTimelineRes.rows.map((r) => ({
        tradeId: r.trade_id,
        scopeId: r.scope_id,
        portfolioId: r.portfolio_id,
        instrumentId: r.instrument_id,
        symbol: r.symbol,
        kind: r.kind,
        taxDay: assertIsoDay(r.tax_day),
        qtyAtoms: r.qty_atoms !== null ? BigInt(r.qty_atoms) : null,
        qtyScale: r.qty_scale !== null ? Number(r.qty_scale) : null,
        grossMinor: r.gross_minor !== null ? BigInt(r.gross_minor) : null,
        splitN: r.split_n !== null ? BigInt(r.split_n) : null,
        splitD: r.split_d !== null ? BigInt(r.split_d) : null,
      })),
      validPeriod,
    );

    for (const row of tradeCostBasisGaps) {
      if (!investmentsEnabled) {
        hiddenInvestmentIssueDetected = true;
      } else {
        pushIssue({
          code: "COST_BASIS_GAP",
          category: "lots",
          severity: "error",
          resourceId: row.tradeId,
          period: singleDayPeriod(row.taxDay),
          reports: ["net_worth", "tax_pit38"],
          fixPath: `/investments?portfolioId=${encodeURIComponent(row.portfolioId)}&tradeId=${encodeURIComponent(row.tradeId)}`,
          sourceModule: "investments_net_worth",
          params: {
            portfolioId: row.portfolioId,
            symbol: row.symbol,
            reason: row.reason,
          },
        });
      }
    }

    // 8e. Crypto manual positions missing acquisition cost basis
    const cryptoCostGapRes = await tx.client.query<{
      id: string;
      symbol: string;
      tax_day: string;
      trade_kind: string;
    }>(
      `SELECT id, symbol, tax_day::text AS tax_day, trade_kind
       FROM public.crypto_manual_positions
       WHERE scope_id = ANY($1::uuid[])
         AND trade_kind IN ('buy', 'deposit')
         AND cost_basis_minor IS NULL
         AND tax_day >= $2::date
         AND tax_day < $3::date
       ORDER BY tax_day ASC, id ASC`,
      [scopeIds, validPeriod.from, validPeriod.to],
    );

    for (const row of cryptoCostGapRes.rows) {
      if (!investmentsEnabled) {
        hiddenInvestmentIssueDetected = true;
      } else {
        pushIssue({
          code: "COST_BASIS_GAP",
          category: "lots",
          severity: "warning",
          resourceId: row.id,
          period: singleDayPeriod(assertIsoDay(row.tax_day)),
          reports: ["net_worth", "tax_pit38"],
          fixPath: `/crypto?symbol=${encodeURIComponent(row.symbol)}`,
          sourceModule: "investments_net_worth",
          params: {
            symbol: row.symbol,
            reason: "MISSING_CRYPTO_COST_BASIS",
            tradeKind: row.trade_kind,
          },
        });
      }
    }

    // 8f. Precious metal lots missing acquisition cost basis
    const metalCostGapRes = await tx.client.query<{
      id: string;
      metal_code: string;
      acquired_on: string;
    }>(
      `SELECT id, metal_code, acquired_on::text AS acquired_on
       FROM public.metal_lots
       WHERE scope_id = ANY($1::uuid[])
         AND archived_at IS NULL
         AND cost_minor <= 0
         AND acquired_on >= $2::date
         AND acquired_on < $3::date
       ORDER BY acquired_on ASC, id ASC`,
      [scopeIds, validPeriod.from, validPeriod.to],
    );

    for (const row of metalCostGapRes.rows) {
      if (!investmentsEnabled) {
        hiddenInvestmentIssueDetected = true;
      } else {
        pushIssue({
          code: "COST_BASIS_GAP",
          category: "lots",
          severity: "warning",
          resourceId: row.id,
          period: singleDayPeriod(assertIsoDay(row.acquired_on)),
          reports: ["net_worth"],
          fixPath: `/metals?metal=${encodeURIComponent(row.metal_code)}`,
          sourceModule: "investments_net_worth",
          params: {
            metalCode: row.metal_code,
            reason: "MISSING_METAL_COST_BASIS",
          },
        });
      }
    }

    // 8g. Collect caller's visible instruments & investment currencies to scope global market_gaps
    const heldInstRes = await tx.client.query<{
      instrument_id: string;
      kind: string;
      mic: string | null;
      symbol: string;
      currency: string;
    }>(
      `SELECT DISTINCT
         i.id AS instrument_id,
         i.kind,
         i.mic,
         i.symbol,
         i.currency
       FROM public.trades AS t
       JOIN public.instruments AS i ON i.id = t.instrument_id
       WHERE t.scope_id = ANY($1::uuid[])
         AND t.status = 'active'
         AND t.instrument_id IS NOT NULL`,
      [scopeIds],
    );

    const heldCryptoRes = await tx.client.query<{
      coingecko_id: string;
      symbol: string;
    }>(
      `SELECT DISTINCT coingecko_id, symbol
       FROM public.crypto_manual_positions
       WHERE scope_id = ANY($1::uuid[])`,
      [scopeIds],
    );

    const heldMetalsRes = await tx.client.query<{ metal_code: string }>(
      `SELECT DISTINCT metal_code
       FROM public.metal_lots
       WHERE scope_id = ANY($1::uuid[])
         AND archived_at IS NULL`,
      [scopeIds],
    );

    const visibleInstrumentKeys = new Set<string>();
    const investmentForeignCurrencies = new Set<string>();

    for (const row of heldInstRes.rows) {
      for (const key of buildInstrumentCandidateKeys(
        row.kind,
        row.mic,
        row.symbol,
      )) {
        visibleInstrumentKeys.add(key);
      }
      if (row.currency !== baseCurrency) {
        investmentForeignCurrencies.add(row.currency);
      }
    }
    for (const row of heldCryptoRes.rows) {
      const idLower = row.coingecko_id.trim().toLowerCase();
      const symLower = row.symbol.trim().toLowerCase();
      visibleInstrumentKeys.add(`crypto:${idLower}`);
      visibleInstrumentKeys.add(`crypto:${symLower}`);
      visibleInstrumentKeys.add(idLower);
      visibleInstrumentKeys.add(row.symbol.trim().toUpperCase());
    }
    for (const row of heldMetalsRes.rows) {
      const code = row.metal_code.trim().toUpperCase();
      visibleInstrumentKeys.add(`metal:${code}`);
      visibleInstrumentKeys.add(code);
    }

    const allForeignCurrencies = new Set<string>([
      ...coreForeignCurrencies,
      ...investmentForeignCurrencies,
    ]);

    // 8h. Global public.market_gaps filtered strictly to caller's visible instruments/currencies
    if (visibleInstrumentKeys.size > 0 || allForeignCurrencies.size > 0) {
      const marketGapRes = await tx.client.query<{
        id: string;
        gap_kind: "fx" | "market";
        source: string;
        from_currency: string | null;
        to_currency: string | null;
        requested_day: string | null;
        instrument: string | null;
        currency: string | null;
        range_from: string | null;
        range_to: string | null;
        status: string;
      }>(
        `SELECT
           id,
           gap_kind,
           source,
           from_currency,
           to_currency,
           requested_day::text AS requested_day,
           instrument,
           currency,
           range_from::text AS range_from,
           range_to::text AS range_to,
           status
         FROM public.market_gaps
         WHERE status IN ('pending', 'entitlement_denied', 'unavailable')
           AND (
             (
               gap_kind = 'market'
               AND instrument = ANY($1::text[])
               AND range_from < $4::date
               AND range_to >= $3::date
             )
             OR (
               gap_kind = 'fx'
               AND (
                 (from_currency = ANY($2::text[]) AND to_currency = $5::text)
                 OR (to_currency = ANY($2::text[]) AND from_currency = $5::text)
               )
               AND requested_day >= $3::date
               AND requested_day < $4::date
             )
           )
         ORDER BY COALESCE(range_from, requested_day) ASC, id ASC`,
        [
          [...visibleInstrumentKeys],
          [...allForeignCurrencies],
          validPeriod.from,
          validPeriod.to,
          baseCurrency,
        ],
      );

      for (const row of marketGapRes.rows) {
        if (row.gap_kind === "market" && row.instrument && row.range_from && row.range_to) {
          if (!investmentsEnabled) {
            hiddenInvestmentIssueDetected = true;
          } else {
            pushIssue({
              code: "MARKET_GAP",
              category: "market",
              severity: row.status === "entitlement_denied" ? "error" : "warning",
              resourceId: row.id,
              period: inclusiveRangeToPeriod(
                assertIsoDay(row.range_from),
                assertIsoDay(row.range_to),
              ),
              reports: ["net_worth"],
              fixPath: `/net-worth?source=${encodeURIComponent(row.source)}&instrument=${encodeURIComponent(row.instrument)}`,
              sourceModule: "investments_net_worth",
              params: {
                gapKind: "market",
                source: row.source,
                instrument: row.instrument,
                currency: row.currency ?? baseCurrency,
                status: row.status,
              },
            });
          }
        } else if (row.gap_kind === "fx" && row.requested_day && row.from_currency && row.to_currency) {
          const isCoreCurrency =
            coreForeignCurrencies.has(row.from_currency) ||
            coreForeignCurrencies.has(row.to_currency);
          if (!isCoreCurrency && !investmentsEnabled) {
            hiddenInvestmentIssueDetected = true;
          } else {
            pushIssue({
              code: "MARKET_GAP",
              category: "market",
              severity: "warning",
              resourceId: row.id,
              period: singleDayPeriod(assertIsoDay(row.requested_day)),
              reports: isCoreCurrency
                ? ["accounts", "cashflow", "net_worth"]
                : ["net_worth", "tax_pit38"],
              fixPath: investmentsEnabled
                ? `/net-worth?source=${encodeURIComponent(row.source)}`
                : "/accounts",
              sourceModule: isCoreCurrency ? null : "investments_net_worth",
              params: {
                gapKind: "fx",
                source: row.source,
                fromCurrency: row.from_currency,
                toCurrency: row.to_currency,
                status: row.status,
              },
            });
          }
        }
      }
    }

    // 8i. Tenant-scoped public.byok_market_gaps
    const byokGapRes = await tx.client.query<{
      id: string;
      source: string;
      instrument: string;
      currency: string;
      range_from: string;
      range_to: string;
      status: string;
    }>(
      `SELECT
         id,
         source,
         instrument,
         currency,
         range_from::text AS range_from,
         range_to::text AS range_to,
         status
       FROM public.byok_market_gaps
       WHERE scope_id = ANY($1::uuid[])
         AND status IN ('pending', 'entitlement_denied', 'unavailable')
         AND range_from < $3::date
         AND range_to >= $2::date
       ORDER BY range_from ASC, id ASC`,
      [scopeIds, validPeriod.from, validPeriod.to],
    );

    for (const row of byokGapRes.rows) {
      if (!investmentsEnabled) {
        hiddenInvestmentIssueDetected = true;
      } else {
        pushIssue({
          code: "BYOK_MARKET_GAP",
          category: "market",
          severity: row.status === "entitlement_denied" ? "error" : "warning",
          resourceId: row.id,
          period: inclusiveRangeToPeriod(
            assertIsoDay(row.range_from),
            assertIsoDay(row.range_to),
          ),
          reports: ["net_worth"],
          fixPath: `/net-worth?source=${encodeURIComponent(row.source)}&instrument=${encodeURIComponent(row.instrument)}`,
          sourceModule: "investments_net_worth",
          params: {
            source: row.source,
            instrument: row.instrument,
            currency: row.currency,
            status: row.status,
          },
        });
      }
    }

    // 8j. Active valuation runs: missing_summary gaps & expected trading session staleness
    const valRunsRes = await tx.client.query<{
      id: string;
      base_currency: string;
      from_day: string;
      to_day: string;
      missing_summary: unknown;
    }>(
      `SELECT
         id,
         base_currency,
         from_day::text AS from_day,
         to_day::text AS to_day,
         missing_summary
       FROM public.valuation_runs
       WHERE scope_id = ANY($1::uuid[])
         AND is_active = true
       ORDER BY to_day ASC, id ASC`,
      [scopeIds],
    );

    const defaultExpectedSession = resolveExpectedTradingSessionDay(
      referenceEndDay,
      null,
    );

    for (const run of valRunsRes.rows) {
      const wealthGaps = mapWealthGaps(run.missing_summary);
      if (wealthGaps.length > 0) {
        const mapped = issuesFromWealthGaps(wealthGaps, validPeriod, {
          resourceId: run.id,
          investmentsEnabled,
          workspaceId,
        });
        if (!investmentsEnabled) {
          if (mapped.length > 0) {
            hiddenInvestmentIssueDetected = true;
          }
        } else {
          for (const issue of mapped) {
            pushIssue(issue);
          }
        }
      }

      const runToDay = assertIsoDay(run.to_day);
      if (runToDay < defaultExpectedSession) {
        const staleFrom = addDaysIsoDay(runToDay, 1);
        const stalePeriod =
          staleFrom <= defaultExpectedSession
            ? inclusiveRangeToPeriod(staleFrom, defaultExpectedSession)
            : singleDayPeriod(defaultExpectedSession);
        if (periodsOverlap(stalePeriod, validPeriod)) {
          if (!investmentsEnabled) {
            hiddenInvestmentIssueDetected = true;
          } else {
            pushIssue({
              code: "VALUATION_STALE",
              category: "market",
              severity: "warning",
              resourceId: run.id,
              period: stalePeriod,
              reports: ["net_worth"],
              fixPath: `/net-worth?runId=${encodeURIComponent(run.id)}`,
              sourceModule: "investments_net_worth",
              params: {
                lastValuationDay: runToDay,
                expectedSessionDay: defaultExpectedSession,
                baseCurrency: run.base_currency,
              },
            });
          }
        }
      }
    }

    // 8j-oki. Published OKI daily valuation outages (open session missing quotes / missing D-1 NBP tax FX)
    const okiOutageRes = await tx.client.query<{
      portfolio_id: string;
      oki_group: string;
      min_day: string;
      max_day: string;
      days_affected: number;
      missing_codes: string[] | null;
    }>(
      `WITH active_runs AS (
         SELECT DISTINCT ON (workspace_id, scope_id) id
         FROM public.valuation_runs
         WHERE scope_id = ANY($1::uuid[])
           AND is_active = true
           AND state = 'published'
         ORDER BY workspace_id, scope_id,
                  (base_currency = 'PLN') DESC,
                  published_at DESC NULLS LAST,
                  generation DESC
       )
       SELECT
         od.portfolio_id,
         od.oki_group,
         MIN(od.day)::text AS min_day,
         MAX(od.day)::text AS max_day,
         COUNT(DISTINCT od.day)::int AS days_affected,
         ARRAY_AGG(DISTINCT mc) FILTER (WHERE mc IS NOT NULL) AS missing_codes
       FROM public.oki_days AS od
       JOIN active_runs AS ar ON ar.id = od.run_id
       LEFT JOIN LATERAL unnest(od.missing_codes) AS mc ON true
       WHERE od.scope_id = ANY($1::uuid[])
         AND od.day >= $2::date
         AND od.day < $3::date
         AND (od.minor IS NULL OR cardinality(od.missing_codes) > 0)
       GROUP BY od.portfolio_id, od.oki_group
       ORDER BY MIN(od.day) ASC, od.portfolio_id ASC, od.oki_group ASC`,
      [scopeIds, validPeriod.from, validPeriod.to],
    );

    for (const row of okiOutageRes.rows) {
      if (!investmentsEnabled) {
        hiddenInvestmentIssueDetected = true;
      } else if (ws.country === "PL" && countryPacksEnabled) {
        const missingList = [...(row.missing_codes ?? [])].sort();
        pushIssue({
          code: "VALUATION_GAP",
          category: "market",
          severity: "warning",
          resourceId: row.portfolio_id,
          period: inclusiveRangeToPeriod(
            assertIsoDay(row.min_day),
            assertIsoDay(row.max_day),
          ),
          reports: ["net_worth"],
          fixPath: `/investments?portfolioId=${encodeURIComponent(row.portfolio_id)}`,
          sourceModule: "investments_net_worth",
          params: {
            gapKind: "oki_daily_valuation",
            instrument: `oki:${row.oki_group}`,
            okiGroup: row.oki_group,
            portfolioId: row.portfolio_id,
            daysAffected: row.days_affected,
            missingCodes: missingList.join(",").slice(0, 128),
          },
        });
      }
    }

    // 8j-oki-statements. Private OKI-IN / reconciliation statement discrepancies
    // (oki_statements is strictly private; view === "ours" naturally has 0 rows in scopeIds)
    const minOkiYear = Number.parseInt(validPeriod.from.slice(0, 4), 10);
    const maxOkiYear = Number.parseInt(inclusiveEndDay.slice(0, 4), 10);
    const okiStmtYearsRes = await tx.client.query<{ year: number }>(
      `SELECT DISTINCT year
       FROM public.oki_statements
       WHERE scope_id = ANY($1::uuid[])
         AND year BETWEEN $2::integer AND $3::integer
       ORDER BY year ASC`,
      [scopeIds, minOkiYear, maxOkiYear],
    );

    if (okiStmtYearsRes.rows.length > 0) {
      if (!investmentsEnabled) {
        hiddenInvestmentIssueDetected = true;
      } else if (validView !== "ours" && ws.country === "PL" && countryPacksEnabled) {
        const callerRes = await tx.client.query<{
          workspace_id: string | null;
          user_id: string | null;
          role: string | null;
        }>(
          `SELECT
             app_rls.ctx_workspace_id()::text AS workspace_id,
             app_rls.ctx_user_id()::text AS user_id,
             app_rls.ctx_role()::text AS role`,
        );
        const callerRow = callerRes.rows[0];
        if (
          callerRow?.workspace_id &&
          callerRow.user_id &&
          callerRow.role &&
          isRole(callerRow.role)
        ) {
          const callerCtx: Ctx = {
            workspace_id: callerRow.workspace_id,
            user_id: callerRow.user_id,
            role: callerRow.role as Role,
          };
          for (const yrRow of okiStmtYearsRes.rows) {
            const okiYear = Number(yrRow.year);
            const detail = await getOkiYearSummaryDetail(tx, callerCtx, okiYear, {
              view: validView,
            });
            const yyyy = String(okiYear).padStart(4, "0");
            const yearStartDay = `${yyyy}-01-01` as Day;
            const yearEndDay = `${yyyy}-12-31` as Day;
            const endDayPeriod = singleDayPeriod(yearEndDay);
            const issuePeriod = periodsOverlap(endDayPeriod, validPeriod)
              ? endDayPeriod
              : inclusiveRangeToPeriod(yearStartDay, yearEndDay);

            for (const stmt of detail.response.statements) {
              if (!stmt.isActive) continue;
              const versionDiff =
                stmt.versionTaxDiffMinor !== null
                  ? BigInt(stmt.versionTaxDiffMinor)
                  : null;
              const projectionDiff =
                stmt.projectionTaxDiffMinor !== null
                  ? BigInt(stmt.projectionTaxDiffMinor)
                  : null;
              const discrepancyMinor =
                versionDiff !== null && versionDiff !== 0n
                  ? versionDiff
                  : projectionDiff !== null && projectionDiff !== 0n
                    ? projectionDiff
                    : null;
              if (discrepancyMinor === null) continue;

              pushIssue({
                code: "BALANCE_UNRECONCILED",
                category: "balances",
                severity: "warning",
                resourceId: stmt.id,
                period: issuePeriod,
                reports: ["net_worth", "tax_pit38"],
                fixPath: `/tax?year=${encodeURIComponent(String(okiYear))}`,
                sourceModule: "investments_net_worth",
                params: {
                  reconciliationKind: "oki_statement",
                  okiYear,
                  statementId: stmt.id,
                  statementVersion: stmt.version,
                  asOfDay: yearEndDay,
                  currency: "PLN",
                  deltaMinor: discrepancyMinor.toString(10),
                },
              });
            }
          }
        }
      }
    }

    // 8k. Held open instrument quotes staleness by exchange MIC trading session (strict scope & currency separation)
    const openLotsInstRes = await tx.client.query<{
      scope_id: string;
      instrument_id: string;
      kind: string;
      mic: string | null;
      symbol: string;
      currency: string;
    }>(
      `SELECT DISTINCT
         l.scope_id,
         i.id AS instrument_id,
         i.kind,
         i.mic,
         i.symbol,
         i.currency
       FROM public.lots AS l
       JOIN public.instruments AS i ON i.id = l.instrument_id
       WHERE l.scope_id = ANY($1::uuid[])
         AND l.is_current = true
         AND l.remaining_qty_atoms > 0`,
      [scopeIds],
    );

    if (openLotsInstRes.rows.length > 0) {
      const openKeys = new Set<string>();
      for (const inst of openLotsInstRes.rows) {
        for (const k of buildInstrumentCandidateKeys(
          inst.kind,
          inst.mic,
          inst.symbol,
        )) {
          openKeys.add(k);
        }
      }

      const sharedQuotesRes = await tx.client.query<{
        instrument: string;
        currency: string;
        max_day: string;
      }>(
        `SELECT instrument, currency, MAX(effective_day)::text AS max_day
         FROM public.market_quotes
         WHERE is_current = true
           AND instrument = ANY($1::text[])
           AND effective_day <= $2::date
         GROUP BY instrument, currency`,
        [[...openKeys], referenceEndDay],
      );

      const byokQuotesRes = await tx.client.query<{
        scope_id: string;
        instrument: string;
        currency: string;
        max_day: string;
      }>(
        `SELECT scope_id, instrument, currency, MAX(effective_day)::text AS max_day
         FROM public.byok_market_quotes
         WHERE scope_id = ANY($2::uuid[])
           AND is_current = true
           AND instrument = ANY($1::text[])
           AND effective_day <= $3::date
         GROUP BY scope_id, instrument, currency`,
        [[...openKeys], scopeIds, referenceEndDay],
      );

      const latestSharedByInstCcy = new Map<string, Day>();
      for (const q of sharedQuotesRes.rows) {
        const d = assertIsoDay(q.max_day);
        const key = `${q.instrument}|${q.currency.trim().toUpperCase()}`;
        const existing = latestSharedByInstCcy.get(key);
        if (!existing || d > existing) {
          latestSharedByInstCcy.set(key, d);
        }
      }

      const latestByokByScopeInstCcy = new Map<string, Day>();
      for (const q of byokQuotesRes.rows) {
        const d = assertIsoDay(q.max_day);
        const key = `${q.scope_id}|${q.instrument}|${q.currency.trim().toUpperCase()}`;
        const existing = latestByokByScopeInstCcy.get(key);
        if (!existing || d > existing) {
          latestByokByScopeInstCcy.set(key, d);
        }
      }

      for (const inst of openLotsInstRes.rows) {
        const keys = buildInstrumentCandidateKeys(
          inst.kind,
          inst.mic,
          inst.symbol,
        );
        const instCcy = inst.currency.trim().toUpperCase();
        let latestDay: Day | null = null;
        for (const k of keys) {
          const sharedFound = latestSharedByInstCcy.get(`${k}|${instCcy}`);
          if (sharedFound && (!latestDay || sharedFound > latestDay)) {
            latestDay = sharedFound;
          }
          const byokFound = latestByokByScopeInstCcy.get(
            `${inst.scope_id}|${k}|${instCcy}`,
          );
          if (byokFound && (!latestDay || byokFound > latestDay)) {
            latestDay = byokFound;
          }
        }
        if (latestDay === null) {
          // Absence of any quote is tracked by market_gaps/byok_market_gaps or valuation run gaps
          continue;
        }
        const expectedSession = resolveExpectedTradingSessionDay(
          referenceEndDay,
          inst.kind === "crypto" ? "CRYPTO" : inst.mic,
        );
        if (latestDay < expectedSession) {
          const staleFrom = addDaysIsoDay(latestDay, 1);
          const stalePeriod = inclusiveRangeToPeriod(
            staleFrom,
            expectedSession,
          );
          if (periodsOverlap(stalePeriod, validPeriod)) {
            if (!investmentsEnabled) {
              hiddenInvestmentIssueDetected = true;
            } else {
              pushIssue({
                code: "VALUATION_STALE",
                category: "market",
                severity: "warning",
                resourceId: inst.instrument_id,
                period: stalePeriod,
                reports: ["net_worth"],
                fixPath: `/investments?symbol=${encodeURIComponent(inst.symbol)}`,
                sourceModule: "investments_net_worth",
                params: {
                  symbol: inst.symbol,
                  mic: inst.mic ?? "",
                  lastQuoteDay: latestDay,
                  expectedSessionDay: expectedSession,
                },
              });
            }
          }
        }
      }
    }

    if (!investmentsEnabled && hiddenInvestmentIssueDetected) {
      pushIssue({
        code: "SOURCE_MODULE_DISABLED",
        category: "modules",
        severity: "info",
        resourceId: workspaceId,
        period: validPeriod,
        reports: ["net_worth", "tax_pit38"],
        fixPath: buildDisabledModuleFixPath("investments_net_worth"),
        sourceModule: "investments_net_worth",
        params: {
          moduleKey: "investments_net_worth",
        },
      });
    }
  } else if (coreForeignCurrencies.size > 0) {
    // Account-scoped core FX gaps when accountId filter is provided
    const coreFxGapRes = await tx.client.query<{
      id: string;
      source: string;
      from_currency: string;
      to_currency: string;
      requested_day: string;
      status: string;
    }>(
      `SELECT
         id,
         source,
         from_currency,
         to_currency,
         requested_day::text AS requested_day,
         status
       FROM public.market_gaps
       WHERE gap_kind = 'fx'
         AND status IN ('pending', 'entitlement_denied', 'unavailable')
         AND (
           (from_currency = ANY($1::text[]) AND to_currency = $4::text)
           OR (to_currency = ANY($1::text[]) AND from_currency = $4::text)
         )
         AND requested_day >= $2::date
         AND requested_day < $3::date
       ORDER BY requested_day ASC, id ASC`,
      [[...coreForeignCurrencies], validPeriod.from, validPeriod.to, baseCurrency],
    );

    for (const row of coreFxGapRes.rows) {
      pushIssue({
        code: "MARKET_GAP",
        category: "market",
        severity: "warning",
        resourceId: row.id,
        period: singleDayPeriod(assertIsoDay(row.requested_day)),
        reports: ["accounts", "cashflow", "net_worth"],
        fixPath: investmentsEnabled
          ? `/net-worth?source=${encodeURIComponent(row.source)}`
          : "/accounts",
        sourceModule: null,
        params: {
          gapKind: "fx",
          source: row.source,
          fromCurrency: row.from_currency,
          toCurrency: row.to_currency,
          status: row.status,
        },
      });
    }
  }

  // M3v2-49: Inspect visible broker_coverage windows and unresolved broker_events (strictly RLS-scoped!)
  if (enabledModules.includes("broker_sync") && validView !== "ours") {
    const brokerAccRes = await tx.client.query<{
      id: string;
      portfolio_id: string | null;
      provider: string;
    }>(
      `SELECT ba.id, ba.portfolio_id, bc.provider
       FROM public.broker_accounts ba
       INNER JOIN public.broker_connections bc
         ON bc.id = ba.connection_id
       WHERE ba.workspace_id = app_rls.ctx_workspace_id()
         AND ba.scope_id = ANY($1::uuid[])
         AND ba.active = true`,
      [scopeIds],
    );

    if (brokerAccRes.rows.length > 0) {
      const accIds = brokerAccRes.rows.map((r) => r.id);
      const covRes = await tx.client.query<{
        broker_account_id: string;
        event_kind: string;
        from_day: Date | string;
        to_day: Date | string;
        state: string;
      }>(
        `SELECT broker_account_id, event_kind, from_day, to_day, state
         FROM public.broker_coverage
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND broker_account_id = ANY($1::uuid[])`,
        [accIds],
      );

      const covByAccKind = new Map<string, Period[]>();
      for (const row of covRes.rows) {
        // Only fully proven 'covered' periods count as complete coverage (exclude 'gap', 'partial', 'unsupported') (C4)
        if (row.state !== "covered") continue;
        const f = (
          row.from_day instanceof Date
            ? row.from_day.toISOString().slice(0, 10)
            : String(row.from_day).slice(0, 10)
        ) as Day;
        const t = (
          row.to_day instanceof Date
            ? row.to_day.toISOString().slice(0, 10)
            : String(row.to_day).slice(0, 10)
        ) as Day;
        const key = `${row.broker_account_id}|${row.event_kind}`;
        const list = covByAccKind.get(key) ?? [];
        list.push({ from: f, to: t });
        covByAccKind.set(key, list);
      }

      for (const acc of brokerAccRes.rows) {
        for (const eventKind of ["fill", "dividend"] as const) {
          const covered = covByAccKind.get(`${acc.id}|${eventKind}`) ?? [];
          const gaps = coverageGaps(validPeriod, covered);
          for (const gap of gaps) {
            pushIssue({
              code: "STATEMENT_GAP",
              category: "statements",
              severity: "warning",
              resourceId: acc.portfolio_id ?? acc.id,
              period: gap,
              reports: ["tax_pit38", "net_worth"],
              fixPath: "/import",
              sourceModule: "broker_sync",
              params: {
                provider: acc.provider,
                eventKind,
              },
            });
          }
        }
      }

      const unresRes = await tx.client.query<{
        id: string;
        broker_account_id: string;
        external_id: string;
        occurred_at: Date | string;
        state: string;
      }>(
        `SELECT id, broker_account_id, external_id, occurred_at, state
         FROM public.broker_events
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND broker_account_id = ANY($1::uuid[])
           AND state IN ('unresolved', 'unsupported')`,
        [accIds],
      );
      for (const row of unresRes.rows) {
        const day = (
          row.occurred_at instanceof Date
            ? row.occurred_at.toISOString().slice(0, 10)
            : String(row.occurred_at).slice(0, 10)
        ) as Day;
        pushIssue({
          code: "IMPORT_CONFLICT",
          category: "imports",
          severity: "warning",
          resourceId: row.id,
          period: singleDayPeriod(day),
          reports: ["tax_pit38", "net_worth"],
          fixPath: "/portfolios",
          sourceModule: "broker_sync",
          params: {
            state: row.state,
          },
        });
      }
    }
  }

  // Filter by report if requested, then sort deterministically
  const filteredIssues = (
    options.report
      ? collectedIssues.filter((i) => i.reports.includes(options.report!))
      : collectedIssues
  ).sort(compareIssues);

  const continuity = computeDataHealthContinuity({
    accountCoverage,
    activeAccountIdsWithActivity,
    issues: filteredIssues,
    period: validPeriod,
  });

  const missingCodes = Array.from(
    new Set<DataHealthIssueCode>(filteredIssues.map((i) => i.code)),
  ).sort();

  const complete =
    filteredIssues.length === 0 && continuity.coverageStatus !== "gapped";

  return {
    view: validView,
    value: filteredIssues,
    period: validPeriod,
    currency: baseCurrency,
    complete,
    missing: missingCodes,
    sources,
    asOf: asOfDay,
    version: DATA_HEALTH_VERSION,
    assumptions,
    coverageStatus: continuity.coverageStatus,
    completeSince: continuity.completeSince,
    statementCompleteSince: continuity.statementCompleteSince,
    affectedReports: continuity.affectedReports,
    accountCoverage,
  };
}

function resolveDefaultDataHealthPeriod(
  rawFrom: Day | undefined,
  rawTo: Day | undefined,
  today: Day,
): Period {
  const defaultTo = addDaysIsoDay(today, 1);
  if (rawFrom !== undefined && rawTo !== undefined) {
    return assertValidPeriod({ from: rawFrom, to: rawTo });
  }
  if (rawFrom !== undefined) {
    const candidateTo =
      defaultTo > rawFrom ? defaultTo : addDaysIsoDay(rawFrom, 1);
    return assertValidPeriod({ from: rawFrom, to: candidateTo });
  }
  if (rawTo !== undefined) {
    return assertValidPeriod({
      from: addDaysIsoDay(rawTo, -365),
      to: rawTo,
    });
  }
  return assertValidPeriod({
    from: addDaysIsoDay(defaultTo, -365),
    to: defaultTo,
  });
}

/**
 * Lightweight actionable data-health summary computed via compact SQL counts
 * under active `FORCE RLS` without running full per-year OKI / valuation loops.
 */
export async function getDataHealthSummary(
  tx: Tx,
  view: View,
  period: Period,
  options: { readonly accountId?: Id; readonly skipModuleCheck?: boolean } = {},
): Promise<DataHealthSummaryResponseDto> {
  const validView = assertView(view);
  const validPeriod = assertValidPeriod(period);
  if (options.accountId !== undefined && !isUuid(options.accountId)) {
    throw new ValidationError("Invalid accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  if (!options.skipModuleCheck) {
    const moduleEnabled = await enabled(tx, "data_health");
    if (!moduleEnabled) {
      throw new ForbiddenError(
        "Module 'data_health' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
  }

  const wsRes = await tx.client.query<{ enabled_modules: unknown }>(
    `SELECT enabled_modules
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const enabledSet = new Set<ModuleKey>(
    parseEnabledModules(wsRes.rows[0]?.enabled_modules),
  );
  const scopeIds = await visibleScopes(tx, validView);
  if (scopeIds.length === 0) {
    return {
      view: validView,
      period: { from: validPeriod.from, to: validPeriod.to },
      totalIssues: 0,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      topIssueCodes: [],
      coverageStatus: "unknown",
    };
  }

  const accountFilter = options.accountId ?? null;
  const aggRes = await tx.client.query<{
    active_accounts: string;
    opening_unknown_count: string;
    unconfirmed_stmt_count: string;
    confirmed_stmt_accounts: string;
    conflict_count: string;
    incomplete_doc_count: string;
    pending_fx_lot_count: string;
  }>(
    `SELECT
       (SELECT count(*)::text FROM public.accounts
         WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
           AND ($2::uuid IS NULL OR id = $2::uuid)) AS active_accounts,
       (SELECT count(*)::text FROM public.accounts
         WHERE scope_id = ANY($1::uuid[]) AND archived_at IS NULL
           AND opening_state = 'unknown'
           AND ($2::uuid IS NULL OR id = $2::uuid)) AS opening_unknown_count,
       (SELECT count(*)::text FROM public.statement_coverage
         WHERE scope_id = ANY($1::uuid[]) AND confirmed = false
           AND ($2::uuid IS NULL OR account_id = $2::uuid)) AS unconfirmed_stmt_count,
       (SELECT count(DISTINCT account_id)::text FROM public.statement_coverage
         WHERE scope_id = ANY($1::uuid[]) AND confirmed = true
           AND ($2::uuid IS NULL OR account_id = $2::uuid)) AS confirmed_stmt_accounts,
       (SELECT count(*)::text FROM public.import_batches
         WHERE scope_id = ANY($1::uuid[]) AND status = 'partially_reversed'
           AND ($2::uuid IS NULL OR account_id = $2::uuid)) AS conflict_count,
       CASE WHEN $3::boolean THEN
         (SELECT count(*)::text FROM public.documents
           WHERE scope_id = ANY($1::uuid[])
             AND deleted_at IS NULL
             AND status IN ('pending', 'ready')
             AND (status = 'pending' OR captured_on IS NULL OR total_minor IS NULL OR currency IS NULL))
       ELSE '0' END AS incomplete_doc_count,
       CASE WHEN $4::boolean THEN
         (SELECT count(*)::text FROM public.lots
           WHERE scope_id = ANY($1::uuid[])
             AND is_current = true
             AND fx_pending = true)
       ELSE '0' END AS pending_fx_lot_count`,
    [
      scopeIds,
      accountFilter,
      enabledSet.has("receipts_invoices"),
      enabledSet.has("investments_net_worth"),
    ],
  );

  const row = aggRes.rows[0];
  const activeAccounts = Number(row?.active_accounts ?? "0");
  const openingUnknown = Number(row?.opening_unknown_count ?? "0");
  const unconfirmedStmt = Number(row?.unconfirmed_stmt_count ?? "0");
  const confirmedStmtAccounts = Number(row?.confirmed_stmt_accounts ?? "0");
  const conflicts = Number(row?.conflict_count ?? "0");
  const incompleteDocs = Number(row?.incomplete_doc_count ?? "0");
  const pendingFxLots = Number(row?.pending_fx_lot_count ?? "0");

  const errorCount = conflicts;
  const warningCount = openingUnknown + unconfirmedStmt + pendingFxLots;
  const infoCount = incompleteDocs;
  const totalIssues = errorCount + warningCount + infoCount;

  const topIssueCodes: DataHealthIssueCode[] = [];
  if (conflicts > 0) topIssueCodes.push("IMPORT_CONFLICT");
  if (openingUnknown > 0) topIssueCodes.push("OPENING_BALANCE_UNKNOWN");
  if (unconfirmedStmt > 0) topIssueCodes.push("STATEMENT_COVERAGE_UNKNOWN");
  if (pendingFxLots > 0) topIssueCodes.push("LOT_FX_PENDING");
  if (incompleteDocs > 0) topIssueCodes.push("DOCUMENT_INCOMPLETE");

  const coverageStatus: "complete" | "gapped" | "unknown" =
    activeAccounts === 0 || confirmedStmtAccounts === 0
      ? "unknown"
      : confirmedStmtAccounts >= activeAccounts && openingUnknown === 0
        ? "complete"
        : "gapped";

  return {
    view: validView,
    period: { from: validPeriod.from, to: validPeriod.to },
    totalIssues,
    errorCount,
    warningCount,
    infoCount,
    topIssueCodes,
    coverageStatus,
  };
}

export function registerDataHealthRoutes(app: FastifyInstance): void {
  registerV1Route(app, {
    method: "GET",
    path: "/data-health/summary",
    scope: "read:finance",
    moduleKey: "data_health",
    summary:
      "Compute lightweight actionable data-health counts without running full per-year OKI diagnostics",
    tags: ["data-health"],
    querySchema: DataHealthSummaryQuerySchema,
    responseSchema: DataHealthSummaryResponseSchema,
    handler: async ({ query, withScope }) => {
      const view = parseViewParam(query.view);
      const summary = await withScope(async (tx) => {
        const tzRes = await tx.client.query<{ timezone: string }>(
          `SELECT timezone
           FROM public.workspaces
           WHERE id = app_rls.ctx_workspace_id()
           LIMIT 1`,
        );
        const today = getTodayInTimeZone(
          tzRes.rows[0]?.timezone ?? "Europe/Warsaw",
        );
        const period = resolveDefaultDataHealthPeriod(
          query.from,
          query.to,
          today,
        );
        return getDataHealthSummary(tx, view, period, {
          ...(query.accountId !== undefined
            ? { accountId: query.accountId }
            : {}),
        });
      });

      return {
        statusCode: 200,
        body: summary,
      };
    },
  });
  registerV1Route(app, {
    method: "GET",
    path: "/data-health",
    scope: "read:finance",
    moduleKey: "data_health",
    summary:
      "Inspect statement coverage gaps, EOD balance reconciliation, import conflicts, incomplete documents, transfer pairs, pending FX lots, cost basis gaps, and market valuation health",
    tags: ["data-health"],
    querySchema: GetDataHealthQuerySchema,
    responseSchema: DataHealthResponseSchema,
    handler: async ({ query, withScope }) => {
      const view = parseViewParam(query.view);
      const report = await withScope(async (tx) => {
        const tzRes = await tx.client.query<{ timezone: string }>(
          `SELECT timezone
           FROM public.workspaces
           WHERE id = app_rls.ctx_workspace_id()
           LIMIT 1`,
        );
        const today = getTodayInTimeZone(
          tzRes.rows[0]?.timezone ?? "Europe/Warsaw",
        );
        const period = resolveDefaultDataHealthPeriod(
          query.from,
          query.to,
          today,
        );
        return getDataHealth(tx, view, period, {
          ...(query.accountId !== undefined
            ? { accountId: query.accountId }
            : {}),
          ...(query.report !== undefined ? { report: query.report } : {}),
        });
      });

      const body: DataHealthResponseDto = {
        view: report.view,
        value: report.value.map((issue) => ({
          code: issue.code,
          category: issue.category,
          severity: issue.severity,
          resourceId: issue.resourceId,
          period: { from: issue.period.from, to: issue.period.to },
          reports: [...issue.reports],
          fixPath: issue.fixPath,
          sourceModule: issue.sourceModule,
          params: { ...issue.params },
        })),
        period: { from: report.period.from, to: report.period.to },
        currency: report.currency,
        complete: report.complete,
        missing: [...report.missing],
        sources: report.sources.map((s) => ({
          id: s.id,
          day: s.day,
          version: s.version,
        })),
        asOf: report.asOf,
        version: report.version,
        assumptions: [...report.assumptions],
        coverageStatus: report.coverageStatus,
        completeSince: report.completeSince,
        statementCompleteSince: report.statementCompleteSince,
        affectedReports: [...report.affectedReports],
        accountCoverage: report.accountCoverage.map((cov) => ({
          accountId: cov.accountId,
          status: cov.status,
          openingState: cov.openingState,
          coveredRanges: cov.coveredRanges.map((r) => ({
            from: r.from,
            to: r.to,
          })),
          gaps: cov.gaps.map((g) => ({ from: g.from, to: g.to })),
          completeSince: cov.completeSince,
          coveredThrough: cov.coveredThrough,
        })),
      };

      return {
        statusCode: 200,
        body,
      };
    },
  });
}
