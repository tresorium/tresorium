import {
  type ContributionDto,
  type ContributionIdParamsDto,
  ContributionIdParamsSchema,
  type ContributionResponseDto,
  ContributionResponseSchema,
  type CreateContributionBodyDto,
  CreateContributionBodySchema,
  type GetRetirementLimitsQueryDto,
  GetRetirementLimitsQuerySchema,
  type GetRetirementLimitsResponseDto,
  GetRetirementLimitsResponseSchema,
  NoContentResponseSchema,
  type WrapperLimitSummaryDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  type ContributionParty,
  type Ctx,
  type EmploymentProfile,
  type Id,
  isUuid,
  type LimitResult,
  normalizeCurrency,
  NotFoundError,
  RETIREMENT_WRAPPER_KINDS,
  type RetirementWrapperKind,
  type Scope,
  ValidationError,
  type Visibility,
  type WrapperLimitOverride,
  type WorkspaceKind,
} from "@tresorium/core";
import {
  AVAILABLE_PL_LIMIT_YEARS,
  evaluatePlWrapperLimit,
  groupContributionsByPerson,
  isTransferContributionSource,
  type PersonContributionEntry,
} from "@tresorium/country-packs/pl/wrappers";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone, resolveTargetScope } from "./accounts.js";
import { AUDIT_ACTIONS, type AuditDb } from "./audit.js";
import {
  assertInvestmentsModuleEnabled,
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface RegisterRetirementRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

interface ContributionDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly portfolio_id: string | null;
  readonly portfolio_name: string | null;
  readonly year: number;
  readonly kind: RetirementWrapperKind;
  readonly employment_profile: string;
  readonly party: ContributionParty;
  readonly paid_minor: string;
  readonly payroll_minor: string | null;
  readonly currency: string;
  readonly occurred_on: string;
  readonly source: string;
  readonly version: number;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface DbLimitRow {
  readonly kind: RetirementWrapperKind;
  readonly employment_profile: string;
  readonly allowed_minor: string | null;
  readonly rate_bps: number | null;
  readonly currency: string;
  readonly source: string;
  readonly effective_from: string;
  readonly version: number;
}

interface RetirementPortfolioDbRow {
  readonly id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly tax_wrapper: string;
  readonly currency: string;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError("Invalid timestamp", { code: "INVALID_INSTANT" });
  }
  return parsed.toISOString();
}

function mapContributionDto(row: ContributionDbRow): ContributionDto {
  const currency = normalizeCurrency(row.currency);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    portfolioId: row.portfolio_id,
    portfolioName: row.portfolio_name,
    year: row.year,
    kind: row.kind,
    employmentProfile: row.employment_profile,
    party: row.party,
    paid: {
      minor: assertPgBigInt(BigInt(row.paid_minor), "paid_minor").toString(10),
      currency,
    },
    payroll:
      row.payroll_minor !== null
        ? {
            minor: assertPgBigInt(
              BigInt(row.payroll_minor),
              "payroll_minor",
            ).toString(10),
            currency,
          }
        : null,
    occurredOn: assertIsoDay(String(row.occurred_on).slice(0, 10)),
    source: row.source,
    version: row.version,
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapWrapperLimitDto(res: LimitResult): WrapperLimitSummaryDto {
  return {
    kind: res.kind,
    employment: res.employment,
    status: res.status,
    code: res.code,
    currency: res.currency,
    allowedMinor: res.allowed !== null ? res.allowed.toString(10) : null,
    paidMinor: res.paid.toString(10),
    remainingMinor: res.remaining !== null ? res.remaining.toString(10) : null,
    excessMinor: res.excess !== null ? res.excess.toString(10) : null,
    employeeAllowedMinor:
      res.employeeAllowed !== null ? res.employeeAllowed.toString(10) : null,
    employerAllowedMinor:
      res.employerAllowed !== null ? res.employerAllowed.toString(10) : null,
    employeePaidMinor: res.employeePaid.toString(10),
    employerPaidMinor: res.employerPaid.toString(10),
    employeeRemainingMinor:
      res.employeeRemaining !== null
        ? res.employeeRemaining.toString(10)
        : null,
    employerRemainingMinor:
      res.employerRemaining !== null
        ? res.employerRemaining.toString(10)
        : null,
    employeeExcessMinor:
      res.employeeExcess !== null ? res.employeeExcess.toString(10) : null,
    employerExcessMinor:
      res.employerExcess !== null ? res.employerExcess.toString(10) : null,
    periodLimitsSumMinor:
      res.periodLimitsSum !== null ? res.periodLimitsSum.toString(10) : null,
    missingPayrollPeriods: [...res.missingPayrollPeriods],
    periods: (res.periods ?? []).map((p) => ({
      period: p.period,
      payrollMinor: p.payrollMinor !== null ? p.payrollMinor.toString(10) : null,
      employeeAllowedMinor:
        p.employeeAllowed !== null ? p.employeeAllowed.toString(10) : null,
      employerAllowedMinor:
        p.employerAllowed !== null ? p.employerAllowed.toString(10) : null,
      totalAllowedMinor:
        p.totalAllowed !== null ? p.totalAllowed.toString(10) : null,
      employeePaidMinor: p.employeePaid.toString(10),
      employerPaidMinor: p.employerPaid.toString(10),
      totalPaidMinor: p.totalPaid.toString(10),
      missingPayroll: p.missingPayroll,
    })),
    incompleteCoverage: res.incompleteCoverage,
    source: res.source
      ? {
          citation: res.source.citation,
          url: res.source.url,
          effectiveFrom: res.source.effectiveFrom,
          version: res.source.version,
          ruleKind: res.source.ruleKind,
          basis: res.source.basis,
          year: res.source.year,
          kind: res.source.kind,
          employment: res.source.employment,
        }
      : null,
  };
}

function buildDbOverrides(
  rows: readonly DbLimitRow[],
  employment: EmploymentProfile,
  country: string,
): Partial<Record<RetirementWrapperKind, WrapperLimitOverride>> {
  const overrides: Partial<Record<RetirementWrapperKind, WrapperLimitOverride>> =
    {};

  for (const kind of RETIREMENT_WRAPPER_KINDS) {
    const kindRows = rows.filter((r) => r.kind === kind);

    if (kind === "ppk" && kindRows.length > 0) {
      const empRow = kindRows.find((r) => r.employment_profile === "employee");
      const erRow = kindRows.find((r) => r.employment_profile === "employer");
      const fallbackRow = kindRows.find(
        (r) =>
          r.employment_profile === "all" || r.employment_profile === "standard",
      );

      // Prefer explicit per-party ('employee' / 'employer') PPK rows when present at >= fallback version;
      // otherwise split a single combined 'all'/'standard' rate_bps row across employee & employer (e.g. 800 -> 400 + 400)
      // so combined statutory caps are never doubled into 800 + 800 = 1600.
      const useSplitPerSide =
        Boolean(empRow || erRow) &&
        (!fallbackRow ||
          Math.max(empRow?.version ?? 0, erRow?.version ?? 0) >=
            fallbackRow.version);

      const primary = useSplitPerSide
        ? (empRow ?? erRow ?? fallbackRow)!
        : (fallbackRow ?? empRow ?? erRow)!;

      let employeeRateBps: number | undefined;
      let employerRateBps: number | undefined;
      let maxTotalRateBps: number | undefined;

      if (useSplitPerSide && (empRow || erRow)) {
        if (empRow?.rate_bps !== null && empRow?.rate_bps !== undefined) {
          employeeRateBps = empRow.rate_bps;
        }
        if (erRow?.rate_bps !== null && erRow?.rate_bps !== undefined) {
          employerRateBps = erRow.rate_bps;
        }
        if (employeeRateBps !== undefined && employerRateBps !== undefined) {
          maxTotalRateBps = employeeRateBps + employerRateBps;
        }
      } else if (primary.rate_bps !== null) {
        const half = Math.floor(primary.rate_bps / 2);
        employeeRateBps = half;
        employerRateBps = primary.rate_bps - half;
        maxTotalRateBps = primary.rate_bps;
      }

      overrides[kind] = {
        ...(primary.allowed_minor !== null
          ? { allowedMinor: BigInt(primary.allowed_minor) }
          : {}),
        ...(employeeRateBps !== undefined ? { employeeRateBps } : {}),
        ...(employerRateBps !== undefined ? { employerRateBps } : {}),
        ...(maxTotalRateBps !== undefined ? { maxTotalRateBps } : {}),
        currency: normalizeCurrency(primary.currency),
        ruleKind: primary.rate_bps !== null ? "payroll_percent" : "fixed_amount",
        basis:
          primary.rate_bps !== null ? "gross_payroll" : "projected_avg_wage",
        source: primary.source,
        effectiveFrom: assertIsoDay(String(primary.effective_from).slice(0, 10)),
        version: primary.version,
      };
      continue;
    }

    const exactMatch = kindRows.find((r) => r.employment_profile === employment);
    const fallbackMatch = kindRows.find(
      (r) =>
        r.employment_profile === "all" || r.employment_profile === "standard",
    );
    const selected =
      exactMatch && fallbackMatch
        ? fallbackMatch.version > exactMatch.version
          ? fallbackMatch
          : exactMatch
        : (exactMatch ?? fallbackMatch);

    if (selected) {
      overrides[kind] = {
        ...(selected.allowed_minor !== null
          ? { allowedMinor: BigInt(selected.allowed_minor) }
          : {}),
        ...(selected.rate_bps !== null
          ? {
              employeeRateBps: selected.rate_bps,
              employerRateBps: selected.rate_bps,
            }
          : {}),
        currency: normalizeCurrency(selected.currency),
        ruleKind: selected.rate_bps !== null ? "payroll_percent" : "fixed_amount",
        basis:
          selected.rate_bps !== null ? "gross_payroll" : "projected_avg_wage",
        source: selected.source,
        effectiveFrom: assertIsoDay(
          String(selected.effective_from).slice(0, 10),
        ),
        version: selected.version,
      };
    } else if (country !== "PL") {
      // Non-PL workspaces without explicit DB catalog entries must never copy PL limits
      overrides[kind] = { allowedMinor: null };
    }
  }

  return overrides;
}

function normalizeStoredEmployment(raw: string): EmploymentProfile {
  return raw === "self_employed" ? "self_employed" : "employee";
}

function buildMissingLimitResult(
  year: number,
  kind: RetirementWrapperKind,
  employment: EmploymentProfile,
  currency: string,
  paidMinor: bigint,
  employeePaidMinor: bigint,
  employerPaidMinor: bigint,
): LimitResult {
  return {
    status: "missing_limit",
    code: "MISSING_LIMIT",
    year,
    kind,
    employment,
    currency,
    allowed: null,
    paid: paidMinor,
    remaining: null,
    excess: null,
    source: null,
    employeeAllowed: null,
    employerAllowed: null,
    employeePaid: employeePaidMinor,
    employerPaid: employerPaidMinor,
    employeeRemaining: null,
    employerRemaining: null,
    employeeExcess: null,
    employerExcess: null,
    periodLimitsSum: null,
    missingPayrollPeriods: [],
    periods: [],
    incompleteCoverage: true,
  };
}

export interface EvaluateRetirementLimitsOptions {
  readonly excludeTransactionIds?: readonly Id[];
}

/**
 * Evaluates versioned per-person retirement limits and contributions across
 * RLS-visible scopes inside an active scoped transaction.
 */
export async function evaluateWorkspaceRetirementLimits(
  tx: Tx,
  ctx: Ctx,
  query: GetRetirementLimitsQueryDto = {},
  options: EvaluateRetirementLimitsOptions = {},
): Promise<GetRetirementLimitsResponseDto> {
  const view = parseViewParam(query.view, "all");
  const employmentProfile: EmploymentProfile =
    query.employmentProfile ?? "employee";
  const excludedTxIds = [
    ...new Set((options.excludeTransactionIds ?? []).filter((id) => isUuid(id))),
  ];

  // Sequential queries on single ScopeClient (never Promise.all!)
  const wsRes = await tx.client.query<{
    kind: WorkspaceKind;
    base_currency: string;
    timezone: string;
    country: string;
  }>(
    `SELECT kind, base_currency, timezone, country
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const ws = wsRes.rows[0];
  if (!ws) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const country = ws.country.trim().toUpperCase();
  const todayInTz = getTodayInTimeZone(ws.timezone);
  const defaultYear = Number.parseInt(todayInTz.slice(0, 4), 10);
  const year = query.year ?? defaultYear;

  const membersRes = await tx.client.query<{ user_id: string }>(
    `SELECT user_id
     FROM public.memberships
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND status = 'active'`,
  );
  const activeMemberCount = membersRes.rows.length;

  const sharedScopeRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.scopes
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND visibility = 'shared'
     LIMIT 1`,
  );
  const hasSharedScope = sharedScopeRes.rows.length > 0;

  const scopeIds = await visibleScopes(tx, view);

  const dbLimitsRes = await tx.client.query<DbLimitRow>(
    `SELECT
       kind,
       employment_profile,
       allowed_minor::text AS allowed_minor,
       rate_bps,
       currency,
       source,
       effective_from::text AS effective_from,
       version
     FROM public.contribution_limits
     WHERE country = $1::text
       AND year = $2::integer
     ORDER BY version DESC, created_at DESC`,
    [country, year],
  );

  const portfolios: RetirementPortfolioDbRow[] = [];
  const contributions: ContributionDbRow[] = [];
  let tradeExcludedTransfersCount = 0;
  let tradeExcludedTransfersMinor = 0n;
  const portfolioKindsWithActivity = new Set<string>();

  if (scopeIds.length > 0) {
    const pfRes = await tx.client.query<RetirementPortfolioDbRow>(
      `SELECT
         id,
         scope_id,
         owner_user_id,
         visibility,
         name,
         tax_wrapper,
         currency
       FROM public.portfolios
       WHERE scope_id = ANY($1::uuid[])
         AND archived_at IS NULL
         AND tax_wrapper IN ('ike', 'ikze', 'oipe', 'ppe', 'ppk')
       ORDER BY created_at ASC, id ASC`,
      [scopeIds],
    );
    portfolios.push(...pfRes.rows);

    const contribRes = await tx.client.query<ContributionDbRow>(
      `SELECT
         c.id,
         c.workspace_id,
         c.scope_id,
         c.owner_user_id,
         c.visibility,
         c.portfolio_id,
         p.name AS portfolio_name,
         c.year,
         c.kind,
         c.employment_profile,
         c.party,
         c.paid_minor::text AS paid_minor,
         c.payroll_minor::text AS payroll_minor,
         c.currency,
         c.occurred_on::text AS occurred_on,
         c.source,
         c.version,
         c.notes,
         c.created_at,
         c.updated_at,
         c.revision::text AS revision
       FROM public.contributions AS c
       LEFT JOIN public.portfolios AS p
         ON p.workspace_id = c.workspace_id
        AND p.scope_id = c.scope_id
        AND p.id = c.portfolio_id
       WHERE c.scope_id = ANY($1::uuid[])
         AND c.year = $2::integer
       ORDER BY c.occurred_on ASC, c.created_at ASC, c.id ASC`,
      [scopeIds, year],
    );
    contributions.push(...contribRes.rows);

    if (portfolios.length > 0) {
      const tradeRes = await tx.client.query<{
        portfolio_id: string;
        trade_kind: string;
        gross_minor: string | null;
        tax_wrapper: string;
        owner_user_id: string;
        is_internal_transfer: boolean;
      }>(
        `SELECT
           tr.portfolio_id,
           tr.kind AS trade_kind,
           tr.gross_minor::text AS gross_minor,
           p.tax_wrapper,
           p.owner_user_id,
           (
             tr.linked_transaction_id IS NOT NULL
             AND (
               EXISTS (
                 SELECT 1
                 FROM public.transfer_pairs AS tp
                 JOIN public.transactions AS lt
                   ON lt.workspace_id = tp.workspace_id
                  AND lt.scope_id = tp.scope_id
                  AND lt.id = tp.left_transaction_id
                  AND lt.status = 'posted'
                  AND lt.voided_at IS NULL
                 JOIN public.transactions AS rt
                   ON rt.workspace_id = tp.workspace_id
                  AND rt.scope_id = tp.scope_id
                  AND rt.id = tp.right_transaction_id
                  AND rt.status = 'posted'
                  AND rt.voided_at IS NULL
                 WHERE tp.workspace_id = tr.workspace_id
                   AND tp.scope_id = tr.scope_id
                   AND tp.status = 'confirmed'${
                     excludedTxIds.length > 0
                       ? "\n                   AND NOT (tp.left_transaction_id = ANY($3::uuid[]))\n                   AND NOT (tp.right_transaction_id = ANY($3::uuid[]))"
                       : ""
                   }
                   AND (
                     tp.left_transaction_id = tr.linked_transaction_id
                     OR tp.right_transaction_id = tr.linked_transaction_id
                   )
               )
               OR EXISTS (
                 SELECT 1
                 FROM public.transactions AS t
                 JOIN public.categories AS cat
                   ON cat.workspace_id = t.workspace_id
                  AND cat.scope_id = t.scope_id
                  AND cat.id = t.category_id
                 WHERE t.workspace_id = tr.workspace_id
                   AND t.scope_id = tr.scope_id
                   AND t.id = tr.linked_transaction_id
                   AND t.status = 'posted'
                   AND t.voided_at IS NULL
                   AND cat.kind = 'transfer'
               )
               OR EXISTS (
                 SELECT 1
                 FROM public.splits AS sp
                 JOIN public.categories AS cat
                   ON cat.workspace_id = sp.workspace_id
                  AND cat.scope_id = sp.scope_id
                  AND cat.id = sp.category_id
                 WHERE sp.workspace_id = tr.workspace_id
                   AND sp.scope_id = tr.scope_id
                   AND sp.transaction_id = tr.linked_transaction_id
                   AND cat.kind = 'transfer'
               )
             )
           ) AS is_internal_transfer
         FROM public.trades AS tr
         JOIN public.portfolios AS p
           ON p.workspace_id = tr.workspace_id
          AND p.scope_id = tr.scope_id
          AND p.id = tr.portfolio_id
         WHERE tr.scope_id = ANY($1::uuid[])
           AND tr.status = 'active'
           AND p.archived_at IS NULL
           AND p.tax_wrapper IN ('ike', 'ikze', 'oipe', 'ppe', 'ppk')
           AND EXTRACT(YEAR FROM tr.tax_day)::integer = $2::integer${
             excludedTxIds.length > 0
               ? "\n           AND (tr.linked_transaction_id IS NULL OR NOT (tr.linked_transaction_id = ANY($3::uuid[])))"
               : ""
           }
         ORDER BY tr.occurred_at ASC, tr.id ASC`,
        excludedTxIds.length > 0 ? [scopeIds, year, excludedTxIds] : [scopeIds, year],
      );

      for (const row of tradeRes.rows) {
        if (row.trade_kind === "deposit" && row.is_internal_transfer) {
          tradeExcludedTransfersCount += 1;
          if (row.gross_minor !== null) {
            tradeExcludedTransfersMinor = assertPgBigInt(
              tradeExcludedTransfersMinor + BigInt(row.gross_minor),
              "tradeExcludedTransfersMinor",
            );
          }
        } else if (
          row.trade_kind === "buy" ||
          row.trade_kind === "deposit"
        ) {
          portfolioKindsWithActivity.add(
            `${row.owner_user_id}:${row.tax_wrapper}`,
          );
        }
      }
    }
  }

  const personIdSet = new Set<string>([ctx.user_id]);
  for (const c of contributions) {
    personIdSet.add(c.owner_user_id);
  }
  for (const p of portfolios) {
    personIdSet.add(p.owner_user_id);
  }

  const entries: PersonContributionEntry[] = contributions.map((c) => ({
    personId: c.owner_user_id,
    kind: c.kind,
    employment: normalizeStoredEmployment(c.employment_profile),
    party: c.party,
    paidMinor: assertPgBigInt(BigInt(c.paid_minor), "paid_minor"),
    payrollMinor:
      c.payroll_minor !== null
        ? assertPgBigInt(BigInt(c.payroll_minor), "payroll_minor")
        : null,
    currency: normalizeCurrency(c.currency),
    occurredOn: assertIsoDay(String(c.occurred_on).slice(0, 10)),
    source: c.source,
    isTransfer: isTransferContributionSource(c.source),
  }));

  const overridesByKind = buildDbOverrides(
    dbLimitsRes.rows,
    employmentProfile,
    country,
  );

  const grouped = groupContributionsByPerson({
    year,
    defaultEmployment: employmentProfile,
    personIds: [...personIdSet],
    entries,
    overridesByKind,
  });

  const globalReasons = new Set<string>();
  if (view === "mine" && hasSharedScope) {
    globalReasons.add("view_narrowed_mine");
  }
  if (view === "ours") {
    globalReasons.add("view_narrowed_ours");
  }
  if (activeMemberCount > 1) {
    globalReasons.add("household_other_members_private");
  }

  const recordedKindsByPerson = new Set<string>();
  for (const c of contributions) {
    if (!isTransferContributionSource(c.source)) {
      recordedKindsByPerson.add(`${c.owner_user_id}:${c.kind}`);
    }
  }

  const persons = grouped.persons.map((p) => {
    const personReasons = new Set<string>([
      ...globalReasons,
      ...p.incompleteCoverageReasons,
    ]);

    for (const key of portfolioKindsWithActivity) {
      if (
        key.startsWith(`${p.personId}:`) &&
        !recordedKindsByPerson.has(key)
      ) {
        personReasons.add("unlinked_retirement_portfolios");
      }
    }

    const finalWrappers =
      country !== "PL" && dbLimitsRes.rows.length === 0
        ? p.wrappers.map((w) =>
            buildMissingLimitResult(
              year,
              w.kind,
              w.employment,
              normalizeCurrency(ws.base_currency),
              w.paid,
              w.employeePaid,
              w.employerPaid,
            ),
          )
        : p.wrappers;

    if (finalWrappers.some((w) => w.code === "MISSING_LIMIT")) {
      personReasons.add("missing_statutory_limit");
    }

    return {
      personId: p.personId,
      isSelf: p.personId === ctx.user_id,
      employmentProfile: p.employmentProfile,
      wrappers: finalWrappers.map(mapWrapperLimitDto),
      incompleteCoverage: personReasons.size > 0,
      incompleteCoverageReasons: [...personReasons],
    };
  });

  const allReasons = new Set<string>();
  for (const p of persons) {
    for (const r of p.incompleteCoverageReasons) {
      allReasons.add(r);
    }
  }

  const totalExcludedCount =
    grouped.excludedTransfersCount + tradeExcludedTransfersCount;
  const totalExcludedMinor = assertPgBigInt(
    grouped.excludedTransfersMinor + tradeExcludedTransfersMinor,
    "totalExcludedMinor",
  );

  const canWrite = ctx.role === "owner" || ctx.role === "member";

  // Filter out internal-transfer-marked contribution rows from active contributions view
  const nonTransferContributions = contributions.filter(
    (c) => !isTransferContributionSource(c.source),
  );

  const availableYears =
    country === "PL" ? [...AVAILABLE_PL_LIMIT_YEARS] : [];

  return {
    country,
    year,
    availableYears,
    view,
    employmentProfile,
    canWrite,
    incompleteCoverage: allReasons.size > 0,
    incompleteCoverageReasons: [...allReasons],
    excludedTransfersCount: totalExcludedCount,
    excludedTransfersMinor: totalExcludedMinor.toString(10),
    persons,
    contributions: nonTransferContributions.map(mapContributionDto),
    portfolios: portfolios.map((p) => ({
      id: p.id,
      name: p.name,
      taxWrapper: p.tax_wrapper,
      currency: normalizeCurrency(p.currency),
      visibility: p.visibility,
      scopeId: p.scope_id,
    })),
  } satisfies GetRetirementLimitsResponseDto;
}

export function registerRetirementRoutes(
  app: FastifyInstance,
  options: RegisterRetirementRoutesOptions = {},
): void {
  const auditCfg = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route<unknown, GetRetirementLimitsQueryDto, unknown, GetRetirementLimitsResponseDto>(
    app,
    {
      method: "GET",
      path: "/retirement/limits",
      scope: "read:accounts",
      moduleKey: "investments_net_worth",
      summary:
        "Compute versioned per-person retirement contribution limits (IKE, IKZE, OIPE, PPE additional, PPK) across RLS-visible scopes excluding internal transfers",
      tags: ["investments"],
      querySchema: GetRetirementLimitsQuerySchema,
      responseSchema: GetRetirementLimitsResponseSchema,
      handler: async ({ ctx, query, withScope: runScoped }) => {
        const result = await runScoped(async (tx) => {
          await assertInvestmentsModuleEnabled(tx);
          return evaluateWorkspaceRetirementLimits(tx, ctx, query);
        });

        return {
          statusCode: 200,
          body: result,
        };
      },
    },
  );

  registerV1Route<unknown, unknown, CreateContributionBodyDto, ContributionResponseDto>(
    app,
    {
      method: "POST",
      path: "/retirement/contributions",
      scope: "write:accounts",
      moduleKey: "investments_net_worth",
      summary:
        "Record a retirement wrapper contribution (excluding internal transfers)",
      tags: ["investments"],
      bodySchema: CreateContributionBodySchema,
      responseSchema: ContributionResponseSchema,
      handler: async ({ request, body, ctx, tx }) => {
        await assertWriterRole(tx!);
        await assertInvestmentsModuleEnabled(tx!);

        if (isTransferContributionSource(body.source)) {
          throw new ValidationError(
            "Internal transfers do not count toward retirement contribution limits",
            { code: "INTERNAL_TRANSFER_EXCLUDED" },
          );
        }

        if (body.notes !== undefined && body.notes !== null) {
          assertNoCardSecretsInText(body.notes, "notes");
        }

        const occurredOn = assertIsoDay(body.occurredOn);
        const year = body.year ?? Number.parseInt(occurredOn.slice(0, 4), 10);
        const currency = normalizeCurrency(body.currency);
        const paidMinor = assertPgBigInt(BigInt(body.paidMinor), "paidMinor");
        if (paidMinor <= 0n) {
          throw new ValidationError("paidMinor must be strictly positive", {
            code: "VALIDATION_ERROR",
          });
        }
        const payrollMinor =
          body.payrollMinor !== undefined && body.payrollMinor !== null
            ? assertPgBigInt(BigInt(body.payrollMinor), "payrollMinor")
            : null;
        if (payrollMinor !== null && payrollMinor < 0n) {
          throw new ValidationError("payrollMinor cannot be negative", {
            code: "VALIDATION_ERROR",
          });
        }

        if (body.linkedTransactionId) {
          const linkedTxRes = await tx!.client.query<{
            id: string;
            posting_kind: string;
            is_transfer: boolean;
          }>(
            `SELECT
               t.id,
               t.posting_kind,
               (
                 EXISTS (
                   SELECT 1
                   FROM public.transfer_pairs AS tp
                   WHERE tp.workspace_id = t.workspace_id
                     AND tp.scope_id = t.scope_id
                     AND tp.status = 'confirmed'
                     AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
                 )
                 OR EXISTS (
                   SELECT 1
                   FROM public.categories AS cat
                   WHERE cat.workspace_id = t.workspace_id
                     AND cat.scope_id = t.scope_id
                     AND cat.id = t.category_id
                     AND cat.kind = 'transfer'
                 )
                 OR EXISTS (
                   SELECT 1
                   FROM public.splits AS sp
                   JOIN public.categories AS cat
                     ON cat.workspace_id = sp.workspace_id
                    AND cat.scope_id = sp.scope_id
                    AND cat.id = sp.category_id
                   WHERE sp.workspace_id = t.workspace_id
                     AND sp.scope_id = t.scope_id
                     AND sp.transaction_id = t.id
                     AND cat.kind = 'transfer'
                 )
               ) AS is_transfer
             FROM public.transactions AS t
             WHERE t.id = $1::uuid
             LIMIT 1`,
            [body.linkedTransactionId],
          );
          const linkedTx = linkedTxRes.rows[0];
          if (!linkedTx) {
            throw new NotFoundError(
              "Linked transaction not found in active scope",
              { code: "NOT_FOUND" },
            );
          }
          if (linkedTx.posting_kind !== "ordinary") {
            throw new ValidationError(
              "Balance adjustment transactions cannot be linked to retirement contributions",
              { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
            );
          }
          if (linkedTx.is_transfer) {
            throw new ValidationError(
              "Internal transfers cannot be recorded as retirement contributions",
              { code: "INTERNAL_TRANSFER_EXCLUDED" },
            );
          }
        }

        const targetScope = await resolveTargetScope(tx!, ctx, body.visibility);

        let portfolioName: string | null = null;
        if (body.portfolioId) {
          const pfRes = await tx!.client.query<{
            id: string;
            scope_id: string;
            visibility: Visibility;
            name: string;
            tax_wrapper: string;
            archived_at: Date | string | null;
          }>(
            `SELECT id, scope_id, visibility, name, tax_wrapper, archived_at
             FROM public.portfolios
             WHERE id = $1::uuid
             LIMIT 1`,
            [body.portfolioId],
          );
          const pf = pfRes.rows[0];
          if (!pf) {
            throw new NotFoundError(
              "Target portfolio not found in active scope",
              { code: "NOT_FOUND" },
            );
          }
          if (pf.archived_at !== null) {
            throw new ValidationError(
              "Cannot record contribution on an archived portfolio",
              { code: "PORTFOLIO_ARCHIVED" },
            );
          }
          if (
            pf.scope_id !== targetScope.scope_id ||
            pf.visibility !== targetScope.visibility
          ) {
            throw new ValidationError(
              "Contribution portfolio must belong to the same visibility scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
          if (pf.tax_wrapper === "taxable") {
            throw new ValidationError(
              "Cannot record a retirement wrapper contribution on a taxable portfolio",
              { code: "INVALID_PORTFOLIO_WRAPPER" },
            );
          }
          if (pf.tax_wrapper === "oki") {
            throw new ValidationError(
              "OKI accounts have no annual contribution limits and cannot receive retirement contribution records",
              { code: "INVALID_PORTFOLIO_WRAPPER" },
            );
          }
          if (pf.tax_wrapper !== "other" && pf.tax_wrapper !== body.kind) {
            throw new ValidationError(
              `Portfolio tax wrapper '${pf.tax_wrapper}' does not match contribution kind '${body.kind}'`,
              { code: "WRAPPER_KIND_MISMATCH" },
            );
          }
          portfolioName = pf.name;
        }

        const insertRes = await tx!.client.query<
          Omit<ContributionDbRow, "portfolio_name">
        >(
          `INSERT INTO public.contributions (
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             portfolio_id,
             year,
             kind,
             employment_profile,
             party,
             paid_minor,
             payroll_minor,
             currency,
             occurred_on,
             source,
             version,
             notes
           )
           VALUES (
             $1::uuid,
             $2::uuid,
             $3::uuid,
             $4::text,
             $5::uuid,
             $6::integer,
             $7::text,
             $8::text,
             $9::text,
             $10::bigint,
             $11::bigint,
             $12::text,
             $13::date,
             $14::text,
             1,
             $15::text
           )
           RETURNING
             id,
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             portfolio_id,
             year,
             kind,
             employment_profile,
             party,
             paid_minor::text AS paid_minor,
             payroll_minor::text AS payroll_minor,
             currency,
             occurred_on::text AS occurred_on,
             source,
             version,
             notes,
             created_at,
             updated_at,
             revision::text AS revision`,
          [
            targetScope.workspace_id,
            targetScope.scope_id,
            targetScope.owner_user_id,
            targetScope.visibility,
            body.portfolioId ?? null,
            year,
            body.kind,
            body.employmentProfile,
            body.party,
            paidMinor.toString(10),
            payrollMinor !== null ? payrollMinor.toString(10) : null,
            currency,
            occurredOn,
            body.source.trim(),
            body.notes?.trim() ? body.notes.trim() : null,
          ],
        );

        const inserted = insertRes.rows[0]!;
        const meta = getRequestAuditMeta(request);
        schedulePortfolioAudit(tx!, { ...auditCfg, ...meta }, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.CONTRIBUTION_CREATE,
          result: "success",
          scope: targetScope,
        });

        return {
          statusCode: 201,
          body: {
            contribution: mapContributionDto({
              ...inserted,
              portfolio_name: portfolioName,
            }),
          },
        };
      },
    },
  );

  registerV1Route<ContributionIdParamsDto, unknown, unknown, null>(app, {
    method: "DELETE",
    path: "/retirement/contributions/:id",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    summary: "Delete a recorded retirement contribution in active RLS scope",
    tags: ["investments"],
    paramsSchema: ContributionIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, params, ctx, tx }) => {
      await assertWriterRole(tx!);
      await assertInvestmentsModuleEnabled(tx!);

      const delRes = await tx!.client.query<{
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
      }>(
        `DELETE FROM public.contributions
         WHERE id = $1::uuid
         RETURNING workspace_id, scope_id, owner_user_id, visibility`,
        [params.id],
      );

      const deleted = delRes.rows[0];
      if (!deleted) {
        throw new NotFoundError(
          "Retirement contribution not found in active scope",
          { code: "NOT_FOUND" },
        );
      }

      const deletedScope: Scope = {
        workspace_id: deleted.workspace_id,
        scope_id: deleted.scope_id,
        owner_user_id: deleted.owner_user_id,
        visibility: deleted.visibility,
      };
      const meta = getRequestAuditMeta(request);
      schedulePortfolioAudit(tx!, { ...auditCfg, ...meta }, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.CONTRIBUTION_DELETE,
        result: "success",
        scope: deletedScope,
      });

      return {
        statusCode: 204,
      };
    },
  });
}
