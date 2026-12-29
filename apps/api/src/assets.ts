import {
  type AppraisalDto,
  type AssetsOverviewResponseDto,
  AssetsOverviewResponseSchema,
  type CreateLoanBodyDto,
  CreateLoanBodySchema,
  type CreatePropertyBodyDto,
  CreatePropertyBodySchema,
  type DebtPayoffComparisonDto,
  type DebtPayoffStrategyPlanDto,
  type GetAssetsOverviewQueryDto,
  GetAssetsOverviewQuerySchema,
  type LoanActualInstallmentDto,
  type LoanActualTotalsDto,
  type LoanDto,
  type LoanForecastInstallmentDto,
  type LoanIdParamsDto,
  LoanIdParamsSchema,
  type LoanResponseDto,
  LoanResponseSchema,
  type MoneyDto,
  type PropertyDto,
  type PropertyIdParamsDto,
  PropertyIdParamsSchema,
  type PropertyResponseDto,
  PropertyResponseSchema,
  type RecordAppraisalBodyDto,
  RecordAppraisalBodySchema,
  type RecordAppraisalResponseDto,
  RecordAppraisalResponseSchema,
  type RecordLoanInstallmentBodyDto,
  RecordLoanInstallmentBodySchema,
  type RecordLoanInstallmentResponseDto,
  RecordLoanInstallmentResponseSchema,
  type SimulateDebtPayoffBodyDto,
  SimulateDebtPayoffBodySchema,
  type SimulateDebtPayoffResponseDto,
  SimulateDebtPayoffResponseSchema,
  type UpdateLoanBodyDto,
  UpdateLoanBodySchema,
  type UpdatePropertyBodyDto,
  UpdatePropertyBodySchema,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  addMonthsToIsoDay,
  annualBpsToMonthlyRatio,
  type AppraisalMethod,
  assertAmortizingScheduledPayment,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  buildOccurrenceKey,
  compareDebtPayoff,
  computeSingleInstallment,
  ConflictError,
  convertMoney,
  type Ctx,
  type Day,
  type Debt,
  DomainError,
  type Due,
  ensureAmortizingScheduledPayment,
  forecastRemainingSchedule,
  type Id,
  type Instant,
  isAmortizingPayment,
  isUuid,
  type LoanKind,
  type LoanScheduleMode,
  NotFoundError,
  normalizeCurrency,
  type PayoffPlan,
  type Period,
  projectLoanInstallmentDates,
  type PropertyAssetKind,
  type Quote,
  reducePositiveRatio,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import { type ScopeDb, type Tx } from "@tresorium/db";
import { fix, type FixOptions, type MarketGapRecorder } from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { getTodayInTimeZone, resolveTargetScope } from "./accounts.js";
import { AUDIT_ACTIONS, type AuditDb } from "./audit.js";
import {
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface RegisterAssetRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
  readonly now?: () => Instant;
}

interface PropertyDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly asset_kind: PropertyAssetKind;
  readonly name: string;
  readonly currency: string;
  readonly acquired_on: string;
  readonly acquisition_cost_minor: string;
  readonly disposed_on: string | null;
  readonly disposal_proceeds_minor: string | null;
  readonly notes: string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface AppraisalDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly property_id: string;
  readonly valued_on: string;
  readonly value_minor: string;
  readonly currency: string;
  readonly method: AppraisalMethod;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface LoanDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly property_id: string | null;
  readonly name: string;
  readonly lender: string | null;
  readonly loan_kind: LoanKind;
  readonly currency: string;
  readonly principal_minor: string;
  readonly current_balance_minor: string;
  readonly annual_rate_bps: number;
  readonly term_months: number;
  readonly remaining_months: number;
  readonly prepayment_mode: LoanScheduleMode;
  readonly scheduled_payment_minor: string;
  readonly started_on: string;
  readonly notes: string | null;
  readonly closed_at: Date | string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface InstallmentDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly loan_id: string;
  readonly paid_on: string;
  readonly opening_balance_minor: string;
  readonly principal_minor: string;
  readonly interest_minor: string;
  readonly extra_minor: string;
  readonly total_minor: string;
  readonly outstanding_minor: string;
  readonly annual_rate_bps: number;
  readonly linked_transaction_id: string | null;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface AssetsFxContext {
  readonly asOf: Day;
  readonly baseCurrency: SupportedCurrency;
  readonly country: string;
  readonly quotes: ReadonlyMap<SupportedCurrency, Quote>;
}

const PROPERTY_SELECT_SQL = `
  SELECT id, workspace_id, scope_id, owner_user_id, visibility,
         asset_kind, name, currency,
         acquired_on::text AS acquired_on,
         acquisition_cost_minor::text AS acquisition_cost_minor,
         disposed_on::text AS disposed_on,
         disposal_proceeds_minor::text AS disposal_proceeds_minor,
         notes, archived_at, created_at, updated_at,
         revision::text AS revision
  FROM public.properties`;

const APPRAISAL_SELECT_SQL = `
  SELECT id, workspace_id, scope_id, owner_user_id, visibility,
         property_id, valued_on::text AS valued_on,
         value_minor::text AS value_minor,
         currency, method, notes, created_at,
         revision::text AS revision
  FROM public.appraisals`;

const LOAN_SELECT_SQL = `
  SELECT id, workspace_id, scope_id, owner_user_id, visibility,
         property_id, name, lender, loan_kind, currency,
         principal_minor::text AS principal_minor,
         current_balance_minor::text AS current_balance_minor,
         annual_rate_bps, term_months, remaining_months,
         prepayment_mode,
         scheduled_payment_minor::text AS scheduled_payment_minor,
         started_on::text AS started_on,
         notes, closed_at, archived_at, created_at, updated_at,
         revision::text AS revision
  FROM public.loans`;

const INSTALLMENT_SELECT_SQL = `
  SELECT id, workspace_id, scope_id, owner_user_id, visibility,
         loan_id, paid_on::text AS paid_on,
         opening_balance_minor::text AS opening_balance_minor,
         principal_minor::text AS principal_minor,
         interest_minor::text AS interest_minor,
         extra_minor::text AS extra_minor,
         total_minor::text AS total_minor,
         outstanding_minor::text AS outstanding_minor,
         annual_rate_bps, linked_transaction_id, notes, created_at,
         revision::text AS revision
  FROM public.installments`;

function toIsoInstant(value: Date | string): Instant {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableIsoInstant(value: Date | string | null): Instant | null {
  return value === null ? null : toIsoInstant(value);
}

function moneyDto(minor: bigint, currency: SupportedCurrency): MoneyDto {
  return {
    minor: minor.toString(10),
    currency,
  };
}

function convertOptionalMinor(
  minor: bigint,
  fromCurrency: SupportedCurrency,
  baseCurrency: SupportedCurrency,
  fxQuote: Quote | null,
): { readonly money: MoneyDto | null; readonly fxMissing: boolean } {
  if (fromCurrency === baseCurrency) {
    return { money: moneyDto(minor, baseCurrency), fxMissing: false };
  }
  if (!fxQuote) {
    return { money: null, fxMissing: true };
  }
  const converted = convertMoney({ minor, currency: fromCurrency }, fxQuote);
  return { money: moneyDto(converted.minor, baseCurrency), fxMissing: false };
}

async function resolveAssetsFxContextOutsideLocks(params: {
  readonly runScoped: ScopedRunner;
  readonly options: RegisterAssetRoutesOptions;
  readonly viewScopesOnly?: View;
  readonly extraCurrencies?: readonly string[];
}): Promise<AssetsFxContext> {
  const pre = await params.runScoped(async (tx) => {
    const wsRes = await tx.client.query<{
      base_currency: string;
      country: string;
      timezone: string;
    }>(
      `SELECT base_currency, country, timezone
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       LIMIT 1`,
    );
    const wsRow = wsRes.rows[0];
    const baseCurrency = wsRow
      ? normalizeCurrency(wsRow.base_currency)
      : ("PLN" as SupportedCurrency);
    const country = wsRow?.country ? wsRow.country.trim().toLowerCase() : "pl";
    const asOf = params.options.now
      ? assertIsoDay(params.options.now().slice(0, 10))
      : getTodayInTimeZone(wsRow?.timezone ?? "Europe/Warsaw");

    const currencies = new Set<SupportedCurrency>();
    for (const ccy of params.extraCurrencies ?? []) {
      const norm = normalizeCurrency(ccy);
      if (norm !== baseCurrency) {
        currencies.add(norm);
      }
    }

    const scopeIds = params.viewScopesOnly
      ? await visibleScopes(tx, params.viewScopesOnly)
      : null;

    if (!scopeIds || scopeIds.length > 0) {
      const propCcyRes = await tx.client.query<{ currency: string }>(
        scopeIds
          ? `SELECT DISTINCT currency FROM public.properties
             WHERE scope_id = ANY($1::uuid[]) AND currency <> $2::text`
          : `SELECT DISTINCT currency FROM public.properties
             WHERE workspace_id = app_rls.ctx_workspace_id() AND currency <> $1::text`,
        scopeIds ? [scopeIds, baseCurrency] : [baseCurrency],
      );
      for (const r of propCcyRes.rows) {
        currencies.add(normalizeCurrency(r.currency));
      }

      const loanCcyRes = await tx.client.query<{ currency: string }>(
        scopeIds
          ? `SELECT DISTINCT currency FROM public.loans
             WHERE scope_id = ANY($1::uuid[]) AND currency <> $2::text`
          : `SELECT DISTINCT currency FROM public.loans
             WHERE workspace_id = app_rls.ctx_workspace_id() AND currency <> $1::text`,
        scopeIds ? [scopeIds, baseCurrency] : [baseCurrency],
      );
      for (const r of loanCcyRes.rows) {
        currencies.add(normalizeCurrency(r.currency));
      }
    }

    return {
      asOf,
      baseCurrency,
      country,
      foreignCurrencies: [...currencies].sort(),
    };
  });

  const quotes = new Map<SupportedCurrency, Quote>();
  if (pre.foreignCurrencies.length > 0) {
    const shortScopedDb = {
      query: (sql: string, queryParams?: readonly unknown[]) =>
        params.runScoped((rtx) => rtx.client.query(sql, queryParams as unknown[])),
    };
    const noopGapRecorder: MarketGapRecorder = async () => undefined;
    const fxOpts = params.options.fxOptions ?? {};
    for (const fromCcy of pre.foreignCurrencies) {
      try {
        const resolved = await fix(
          pre.asOf,
          fromCcy,
          pre.baseCurrency,
          "ledger",
          {
            country: pre.country,
            ...fxOpts,
            db: fxOpts.db ?? shortScopedDb,
            gapRecorder: noopGapRecorder,
          },
        );
        quotes.set(fromCcy, resolved);
      } catch (err) {
        if (err instanceof DomainError) {
          continue;
        }
        throw err;
      }
    }
  }

  return {
    asOf: pre.asOf,
    baseCurrency: pre.baseCurrency,
    country: pre.country,
    quotes,
  };
}

function mapAppraisalRow(row: AppraisalDbRow): AppraisalDto {
  const ccy = normalizeCurrency(row.currency);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    propertyId: row.property_id,
    valuedOn: row.valued_on,
    value: moneyDto(BigInt(row.value_minor), ccy),
    method: row.method,
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    revision: row.revision,
  };
}

function mapInstallmentRow(
  row: InstallmentDbRow,
  currency: SupportedCurrency,
): LoanActualInstallmentDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    loanId: row.loan_id,
    paidOn: row.paid_on,
    openingBalance: moneyDto(BigInt(row.opening_balance_minor), currency),
    principal: moneyDto(BigInt(row.principal_minor), currency),
    interest: moneyDto(BigInt(row.interest_minor), currency),
    extra: moneyDto(BigInt(row.extra_minor), currency),
    total: moneyDto(BigInt(row.total_minor), currency),
    outstanding: moneyDto(BigInt(row.outstanding_minor), currency),
    annualRateBps: row.annual_rate_bps,
    linkedTransactionId: row.linked_transaction_id,
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    revision: row.revision,
  };
}

interface MappedLoanResult {
  readonly dto: LoanDto;
  readonly currentBalanceInBaseMinor: bigint | null;
  readonly scheduledPaymentInBaseMinor: bigint | null;
  readonly fxMissing: boolean;
}

function mapLoanRow(params: {
  readonly row: LoanDbRow;
  readonly actualRows: readonly InstallmentDbRow[];
  readonly baseCurrency: SupportedCurrency;
  readonly fxQuote: Quote | null;
}): MappedLoanResult {
  const { row, actualRows, baseCurrency, fxQuote } = params;
  const currency = normalizeCurrency(row.currency);
  const principalMinor = BigInt(row.principal_minor);
  const currentBalanceMinor = BigInt(row.current_balance_minor);
  const scheduledPaymentMinor = BigInt(row.scheduled_payment_minor);
  const monthlyRate = annualBpsToMonthlyRatio(row.annual_rate_bps);

  let paidPrincipal = 0n;
  let paidInterest = 0n;
  let paidExtra = 0n;
  let totalPaid = 0n;
  const actualInstallments: LoanActualInstallmentDto[] = [];
  for (const inst of actualRows) {
    paidPrincipal += BigInt(inst.principal_minor);
    paidInterest += BigInt(inst.interest_minor);
    paidExtra += BigInt(inst.extra_minor);
    totalPaid += BigInt(inst.total_minor);
    actualInstallments.push(mapInstallmentRow(inst, currency));
  }
  const actualTotals: LoanActualTotalsDto = {
    count: actualInstallments.length,
    principalPaid: moneyDto(paidPrincipal, currency),
    interestPaid: moneyDto(paidInterest, currency),
    extraPaid: moneyDto(paidExtra, currency),
    totalPaid: moneyDto(totalPaid, currency),
  };

  const isActive =
    row.archived_at === null && row.closed_at === null && currentBalanceMinor > 0n;
  const forecastRaw = isActive
    ? forecastRemainingSchedule({
        currentBalance: currentBalanceMinor,
        monthlyRate,
        remainingMonths: row.remaining_months,
        scheduledPayment: scheduledPaymentMinor,
        mode: row.prepayment_mode,
      })
    : [];

  let forecastTotalInterest = 0n;
  let forecastTotalPayment = 0n;
  const forecastSchedule: LoanForecastInstallmentDto[] = forecastRaw.map((step) => {
    forecastTotalInterest += step.interest;
    forecastTotalPayment += step.payment;
    return {
      month: step.month,
      openingBalance: moneyDto(step.openingBalance, currency),
      interest: moneyDto(step.interest, currency),
      principal: moneyDto(step.principal, currency),
      extra: moneyDto(step.extra, currency),
      payment: moneyDto(step.payment, currency),
      outstanding: moneyDto(step.outstanding, currency),
      rate: {
        n: step.rate.n.toString(10),
        d: step.rate.d.toString(10),
      },
    };
  });

  const balanceConv = convertOptionalMinor(
    currentBalanceMinor,
    currency,
    baseCurrency,
    fxQuote,
  );
  const paymentConv = convertOptionalMinor(
    scheduledPaymentMinor,
    currency,
    baseCurrency,
    fxQuote,
  );
  const currentBalanceInBaseMinor = balanceConv.money
    ? BigInt(balanceConv.money.minor)
    : null;
  let scheduledPaymentInBaseMinor = paymentConv.money
    ? BigInt(paymentConv.money.minor)
    : null;
  if (
    currentBalanceInBaseMinor !== null &&
    currentBalanceInBaseMinor > 0n &&
    scheduledPaymentInBaseMinor !== null &&
    scheduledPaymentInBaseMinor <= 0n
  ) {
    scheduledPaymentInBaseMinor = 1n;
  }

  const dto: LoanDto = {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    propertyId: row.property_id,
    name: row.name,
    lender: row.lender,
    loanKind: row.loan_kind,
    currency,
    principal: moneyDto(principalMinor, currency),
    currentBalance: moneyDto(currentBalanceMinor, currency),
    currentBalanceInBase: balanceConv.money,
    fxMissing: balanceConv.fxMissing,
    annualRateBps: row.annual_rate_bps,
    monthlyRate: {
      n: monthlyRate.n.toString(10),
      d: monthlyRate.d.toString(10),
    },
    termMonths: row.term_months,
    remainingMonths: row.remaining_months,
    prepaymentMode: row.prepayment_mode,
    scheduledPayment: moneyDto(scheduledPaymentMinor, currency),
    startedOn: row.started_on,
    notes: row.notes,
    closedAt: toNullableIsoInstant(row.closed_at),
    archivedAt: toNullableIsoInstant(row.archived_at),
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: row.revision,
    actualTotals,
    actualInstallments,
    forecastSchedule,
    forecastTotalInterest: moneyDto(forecastTotalInterest, currency),
    forecastTotalPayment: moneyDto(forecastTotalPayment, currency),
    forecastMonths: forecastSchedule.length,
  };

  return {
    dto,
    currentBalanceInBaseMinor,
    scheduledPaymentInBaseMinor,
    fxMissing: balanceConv.fxMissing,
  };
}

function mapPropertyRow(params: {
  readonly row: PropertyDbRow;
  readonly appraisalRows: readonly AppraisalDbRow[];
  readonly linkedLoans: readonly MappedLoanResult[];
  readonly baseCurrency: SupportedCurrency;
  readonly fxQuote: Quote | null;
}): PropertyDto {
  const { row, appraisalRows, linkedLoans, baseCurrency, fxQuote } = params;
  const currency = normalizeCurrency(row.currency);
  const acquisitionCostMinor = BigInt(row.acquisition_cost_minor);
  const disposalProceedsMinor =
    row.disposal_proceeds_minor !== null
      ? BigInt(row.disposal_proceeds_minor)
      : null;

  const appraisals = appraisalRows.map(mapAppraisalRow);
  const latestAppraisal = appraisals[0] ?? null;

  const currentValueMinor =
    latestAppraisal !== null &&
    (row.disposed_on === null ||
      disposalProceedsMinor === null ||
      latestAppraisal.valuedOn >= row.disposed_on)
      ? BigInt(latestAppraisal.value.minor)
      : disposalProceedsMinor !== null
        ? disposalProceedsMinor
        : acquisitionCostMinor;

  const gainLossMinor = assertPgBigInt(
    currentValueMinor - acquisitionCostMinor,
    "property gainLoss",
  );
  const valueConv = convertOptionalMinor(
    currentValueMinor,
    currency,
    baseCurrency,
    fxQuote,
  );

  const activeLinkedLoans = linkedLoans.filter(
    (l) => l.dto.archivedAt === null && l.dto.closedAt === null,
  );
  let linkedDebtSum = 0n;
  let linkedFxMissing = false;
  for (const loan of activeLinkedLoans) {
    if (loan.currentBalanceInBaseMinor === null) {
      linkedFxMissing = true;
    } else {
      linkedDebtSum = assertPgBigInt(
        linkedDebtSum + loan.currentBalanceInBaseMinor,
        "linkedDebtSum",
      );
    }
  }
  const linkedDebtInBase = linkedFxMissing
    ? null
    : moneyDto(linkedDebtSum, baseCurrency);
  const equityInBase =
    valueConv.money !== null && linkedDebtInBase !== null
      ? moneyDto(
          assertPgBigInt(
            BigInt(valueConv.money.minor) - BigInt(linkedDebtInBase.minor),
            "property equityInBase",
          ),
          baseCurrency,
        )
      : null;

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    assetKind: row.asset_kind,
    name: row.name,
    currency,
    acquiredOn: row.acquired_on,
    acquisitionCost: moneyDto(acquisitionCostMinor, currency),
    disposedOn: row.disposed_on,
    disposalProceeds:
      disposalProceedsMinor !== null
        ? moneyDto(disposalProceedsMinor, currency)
        : null,
    notes: row.notes,
    archivedAt: toNullableIsoInstant(row.archived_at),
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: row.revision,
    latestAppraisal,
    appraisals,
    currentValue: moneyDto(currentValueMinor, currency),
    currentValueInBase: valueConv.money,
    gainLoss: moneyDto(gainLossMinor, currency),
    linkedLoansCount: activeLinkedLoans.length,
    linkedDebtInBase,
    equityInBase,
    fxMissing: valueConv.fxMissing || linkedFxMissing,
  };
}

function mapStrategyPlanDto(
  plan: PayoffPlan,
  baseCurrency: SupportedCurrency,
  asOf: Day,
  bpsByLoanId: ReadonlyMap<string, number>,
): DebtPayoffStrategyPlanDto {
  const hasDebts = plan.timeline.length > 0;
  return {
    strategy: plan.strategy,
    months: plan.months,
    monthsSaved: plan.monthsSaved,
    debtFreeDate: hasDebts ? addMonthsToIsoDay(asOf, plan.months) : null,
    totalInterest: moneyDto(plan.totalInterest, baseCurrency),
    interestSaved: moneyDto(plan.interestSaved, baseCurrency),
    totalPrincipal: moneyDto(plan.totalPrincipal, baseCurrency),
    totalPaid: moneyDto(plan.totalPaid, baseCurrency),
    timeline: plan.timeline.map((item) => ({
      loanId: item.debtId,
      name: item.name,
      currency: baseCurrency,
      initialBalance: moneyDto(item.initialBalance, baseCurrency),
      annualRateBps: bpsByLoanId.get(item.debtId) ?? 0,
      minPayment: moneyDto(item.minPayment, baseCurrency),
      payoffMonth: item.payoffMonth,
      debtFreeDate: addMonthsToIsoDay(asOf, item.payoffMonth),
      totalInterest: moneyDto(item.totalInterest, baseCurrency),
      totalPrincipal: moneyDto(item.totalPrincipal, baseCurrency),
      totalExtra: moneyDto(item.totalExtra, baseCurrency),
      totalPaid: moneyDto(item.totalPaid, baseCurrency),
    })),
  };
}

function buildDebtPayoffComparisonDto(params: {
  readonly mappedLoans: readonly MappedLoanResult[];
  readonly baseCurrency: SupportedCurrency;
  readonly asOf: Day;
  readonly extraMonthlyMinor: bigint;
  readonly filterLoanIds?: ReadonlySet<string>;
}): DebtPayoffComparisonDto {
  const debts: Debt[] = [];
  const excludedLoanIds: string[] = [];
  const bpsByLoanId = new Map<string, number>();

  for (const item of params.mappedLoans) {
    const loan = item.dto;
    if (loan.archivedAt !== null || loan.closedAt !== null) {
      continue;
    }
    if (params.filterLoanIds && !params.filterLoanIds.has(loan.id)) {
      continue;
    }
    if (BigInt(loan.currentBalance.minor) <= 0n) {
      continue;
    }
    if (
      item.currentBalanceInBaseMinor === null ||
      item.scheduledPaymentInBaseMinor === null ||
      item.currentBalanceInBaseMinor <= 0n
    ) {
      excludedLoanIds.push(loan.id);
      continue;
    }
    const monthlyRate = annualBpsToMonthlyRatio(loan.annualRateBps);
    if (
      !isAmortizingPayment(
        item.currentBalanceInBaseMinor,
        monthlyRate,
        item.scheduledPaymentInBaseMinor,
      )
    ) {
      excludedLoanIds.push(loan.id);
      continue;
    }
    bpsByLoanId.set(loan.id, loan.annualRateBps);
    debts.push({
      id: loan.id,
      name: loan.name,
      balance: item.currentBalanceInBaseMinor,
      rate: monthlyRate,
      minPayment: item.scheduledPaymentInBaseMinor,
    });
  }

  const comparison = compareDebtPayoff(debts, params.extraMonthlyMinor);
  const hasDebts = debts.length > 0;

  return {
    baseCurrency: params.baseCurrency,
    asOf: params.asOf,
    extraMonthly: moneyDto(params.extraMonthlyMinor, params.baseCurrency),
    activeDebtCount: debts.length,
    excludedLoanIds,
    baselineMonths: comparison.baselineMonths,
    baselineDebtFreeDate: hasDebts
      ? addMonthsToIsoDay(params.asOf, comparison.baselineMonths)
      : null,
    baselineTotalInterest: moneyDto(
      comparison.baselineTotalInterest,
      params.baseCurrency,
    ),
    recommendedStrategy: comparison.recommendedStrategy,
    interestDelta: moneyDto(comparison.interestDelta, params.baseCurrency),
    monthsDelta: comparison.monthsDelta,
    avalanche: mapStrategyPlanDto(
      comparison.avalanche,
      params.baseCurrency,
      params.asOf,
      bpsByLoanId,
    ),
    snowball: mapStrategyPlanDto(
      comparison.snowball,
      params.baseCurrency,
      params.asOf,
      bpsByLoanId,
    ),
  };
}

export async function resolvePropertyOrNotFound(
  tx: Tx,
  propertyId: string,
): Promise<PropertyDbRow> {
  const res = await tx.client.query<PropertyDbRow>(
    `${PROPERTY_SELECT_SQL}
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1`,
    [propertyId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Property not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return row;
}

async function resolveLoanOrNotFound(
  tx: Tx,
  loanId: string,
  options?: { readonly forUpdate?: boolean },
): Promise<LoanDbRow> {
  const lockSql = options?.forUpdate ? "\n     FOR UPDATE" : "";
  const res = await tx.client.query<LoanDbRow>(
    `${LOAN_SELECT_SQL}
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     LIMIT 1${lockSql}`,
    [loanId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Loan not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return row;
}

async function verifySameScopePropertyForLoan(
  tx: Tx,
  propertyId: string,
  targetScope: {
    readonly workspace_id: string;
    readonly scope_id: string;
    readonly owner_user_id: string;
    readonly visibility: Visibility;
  },
): Promise<void> {
  const row = await resolvePropertyOrNotFound(tx, propertyId);
  if (
    row.workspace_id !== targetScope.workspace_id ||
    row.scope_id !== targetScope.scope_id ||
    row.owner_user_id !== targetScope.owner_user_id ||
    row.visibility !== targetScope.visibility
  ) {
    throw new ValidationError(
      "Linked property and loan must share the same scope and visibility",
      { code: "SCOPE_MISMATCH" },
    );
  }
}

async function loadPropertyDto(params: {
  readonly tx: Tx;
  readonly row: PropertyDbRow;
  readonly fx: AssetsFxContext;
}): Promise<PropertyDto> {
  const { tx, row, fx } = params;
  const appraisalsRes = await tx.client.query<AppraisalDbRow>(
    `${APPRAISAL_SELECT_SQL}
     WHERE property_id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     ORDER BY valued_on DESC, created_at DESC, id DESC`,
    [row.id],
  );
  const loansRes = await tx.client.query<LoanDbRow>(
    `${LOAN_SELECT_SQL}
     WHERE property_id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     ORDER BY created_at ASC, id ASC`,
    [row.id],
  );
  const mappedLoans: MappedLoanResult[] = [];
  for (const loanRow of loansRes.rows) {
    const instRes = await tx.client.query<InstallmentDbRow>(
      `${INSTALLMENT_SELECT_SQL}
       WHERE loan_id = $1::uuid
         AND workspace_id = app_rls.ctx_workspace_id()
       ORDER BY paid_on DESC, created_at DESC, id DESC`,
      [loanRow.id],
    );
    const ccy = normalizeCurrency(loanRow.currency);
    mappedLoans.push(
      mapLoanRow({
        row: loanRow,
        actualRows: instRes.rows,
        baseCurrency: fx.baseCurrency,
        fxQuote: ccy === fx.baseCurrency ? null : fx.quotes.get(ccy) ?? null,
      }),
    );
  }
  const propCcy = normalizeCurrency(row.currency);
  return mapPropertyRow({
    row,
    appraisalRows: appraisalsRes.rows,
    linkedLoans: mappedLoans,
    baseCurrency: fx.baseCurrency,
    fxQuote: propCcy === fx.baseCurrency ? null : fx.quotes.get(propCcy) ?? null,
  });
}

async function loadLoanDto(params: {
  readonly tx: Tx;
  readonly row: LoanDbRow;
  readonly fx: AssetsFxContext;
}): Promise<MappedLoanResult> {
  const { tx, row, fx } = params;
  const instRes = await tx.client.query<InstallmentDbRow>(
    `${INSTALLMENT_SELECT_SQL}
     WHERE loan_id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
     ORDER BY paid_on DESC, created_at DESC, id DESC`,
    [row.id],
  );
  const ccy = normalizeCurrency(row.currency);
  return mapLoanRow({
    row,
    actualRows: instRes.rows,
    baseCurrency: fx.baseCurrency,
    fxQuote: ccy === fx.baseCurrency ? null : fx.quotes.get(ccy) ?? null,
  });
}

function assertCleanOptionalText(
  value: string | null | undefined,
  fieldName: string,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  assertNoCardSecretsInText(trimmed, fieldName);
  return trimmed;
}

export interface LoanDueItem extends Due {
  readonly label: string;
}

export interface ReconstructLoanInput {
  readonly id: Id;
  readonly principal_minor: string;
  readonly current_balance_minor: string;
  readonly annual_rate_bps: number;
  readonly term_months: number;
  readonly remaining_months: number;
  readonly prepayment_mode: LoanScheduleMode;
  readonly scheduled_payment_minor: string;
  readonly started_on: string;
  readonly closed_at: Date | string | null;
  readonly revision?: string | number;
}

export interface ReconstructInstallmentInput {
  readonly id: string;
  readonly paid_on: string;
  readonly opening_balance_minor: string;
  readonly principal_minor: string;
  readonly interest_minor: string;
  readonly extra_minor: string;
  readonly total_minor: string;
  readonly outstanding_minor: string;
  readonly annual_rate_bps: number;
  readonly linked_transaction_id: string | null;
}

export interface ReconstructedInstallment<
  T extends ReconstructInstallmentInput,
> {
  readonly row: T;
  readonly openingBalanceMinor: bigint;
  readonly principalMinor: bigint;
  readonly interestMinor: bigint;
  readonly extraMinor: bigint;
  readonly totalMinor: bigint;
  readonly outstandingMinor: bigint;
}

export interface ReconstructedLoanState<T extends ReconstructInstallmentInput> {
  readonly hasExcludedInstallments: boolean;
  readonly canReconstruct: boolean;
  readonly eligibleInstallments: readonly ReconstructedInstallment<T>[];
  readonly currentBalanceMinor: bigint;
  readonly remainingMonths: number | null;
  readonly scheduledPaymentMinor: bigint;
  readonly scheduledPaymentReliable: boolean;
  readonly closedDay: Day | null;
}

function closedAtToIsoDay(closedAt: Date | string | null): Day | null {
  if (closedAt === null || closedAt === undefined) return null;
  const iso =
    closedAt instanceof Date ? closedAt.toISOString() : String(closedAt);
  return assertIsoDay(iso.slice(0, 10));
}

/**
 * Reconstructs allowance-filtered loan state from an unaffected opening balance
 * and chronologically replayed eligible installments so excluded repayments
 * never leak through `loans.current_balance_minor` or subsequent installments'
 * persisted opening/outstanding balances (covering both isolated and
 * intermediate excluded installments). When ledger continuity is broken or
 * replaying a post-exclusion installment fails amortization, sets
 * `canReconstruct: false` so callers can suppress affected derived metrics.
 */
export function reconstructAllowanceFilteredLoanState<
  T extends ReconstructInstallmentInput,
>(
  loan: ReconstructLoanInput,
  allInstallmentsOrdered: readonly T[],
  excludedTxIds: ReadonlySet<string>,
): ReconstructedLoanState<T> {
  const hasExcludedInstallments =
    excludedTxIds.size > 0 &&
    allInstallmentsOrdered.some(
      (ins) =>
        ins.linked_transaction_id !== null &&
        excludedTxIds.has(ins.linked_transaction_id),
    );

  const persistedBalance = assertPgBigInt(
    BigInt(loan.current_balance_minor),
    "loans.current_balance_minor",
  );
  const persistedScheduledPayment = assertPgBigInt(
    BigInt(loan.scheduled_payment_minor),
    "loans.scheduled_payment_minor",
  );

  if (!hasExcludedInstallments) {
    return {
      hasExcludedInstallments: false,
      canReconstruct: true,
      eligibleInstallments: allInstallmentsOrdered.map((row) => ({
        row,
        openingBalanceMinor: assertPgBigInt(
          BigInt(row.opening_balance_minor),
          "installments.opening_balance_minor",
        ),
        principalMinor: assertPgBigInt(
          BigInt(row.principal_minor),
          "installments.principal_minor",
        ),
        interestMinor: assertPgBigInt(
          BigInt(row.interest_minor),
          "installments.interest_minor",
        ),
        extraMinor: assertPgBigInt(
          BigInt(row.extra_minor),
          "installments.extra_minor",
        ),
        totalMinor: assertPgBigInt(
          BigInt(row.total_minor),
          "installments.total_minor",
        ),
        outstandingMinor: assertPgBigInt(
          BigInt(row.outstanding_minor),
          "installments.outstanding_minor",
        ),
      })),
      currentBalanceMinor: persistedBalance,
      remainingMonths: Number(loan.remaining_months),
      scheduledPaymentMinor: persistedScheduledPayment,
      scheduledPaymentReliable: true,
      closedDay: closedAtToIsoDay(loan.closed_at),
    };
  }

  // Verify ledger chain continuity across ALL recorded installments before replaying.
  // Any manual balance jump between installments or after the last installment
  // makes unaffected reconstruction impossible -> fail closed.
  const firstInst = allInstallmentsOrdered[0];
  if (!firstInst) {
    return {
      hasExcludedInstallments: true,
      canReconstruct: false,
      eligibleInstallments: [],
      currentBalanceMinor: 0n,
      remainingMonths: null,
      scheduledPaymentMinor: 0n,
      scheduledPaymentReliable: false,
      closedDay: null,
    };
  }

  const baseOpening = assertPgBigInt(
    BigInt(firstInst.opening_balance_minor),
    "installments.opening_balance_minor",
  );
  let totalRegularCount = 0;
  let prevOutstanding: bigint | null = null;
  for (const ins of allInstallmentsOrdered) {
    const opening = assertPgBigInt(
      BigInt(ins.opening_balance_minor),
      "installments.opening_balance_minor",
    );
    const principal = assertPgBigInt(
      BigInt(ins.principal_minor),
      "installments.principal_minor",
    );
    const interest = assertPgBigInt(
      BigInt(ins.interest_minor),
      "installments.interest_minor",
    );
    const extra = assertPgBigInt(
      BigInt(ins.extra_minor),
      "installments.extra_minor",
    );
    const outstanding = assertPgBigInt(
      BigInt(ins.outstanding_minor),
      "installments.outstanding_minor",
    );
    if (prevOutstanding !== null && opening !== prevOutstanding) {
      return {
        hasExcludedInstallments: true,
        canReconstruct: false,
        eligibleInstallments: [],
        currentBalanceMinor: 0n,
        remainingMonths: null,
        scheduledPaymentMinor: 0n,
        scheduledPaymentReliable: false,
        closedDay: null,
      };
    }
    if (opening - (principal + extra) !== outstanding) {
      return {
        hasExcludedInstallments: true,
        canReconstruct: false,
        eligibleInstallments: [],
        currentBalanceMinor: 0n,
        remainingMonths: null,
        scheduledPaymentMinor: 0n,
        scheduledPaymentReliable: false,
        closedDay: null,
      };
    }
    const isExtraOnly = principal === 0n && interest === 0n && extra > 0n;
    if (!isExtraOnly) {
      totalRegularCount += 1;
    }
    prevOutstanding = outstanding;
  }
  if (prevOutstanding !== persistedBalance) {
    return {
      hasExcludedInstallments: true,
      canReconstruct: false,
      eligibleInstallments: [],
      currentBalanceMinor: 0n,
      remainingMonths: null,
      scheduledPaymentMinor: 0n,
      scheduledPaymentReliable: false,
      closedDay: null,
    };
  }

  const termMonths = Number(loan.term_months);
  const hasExactUnpatchedRevision =
    (loan.revision === undefined ||
      BigInt(loan.revision) === 1n + BigInt(allInstallmentsOrdered.length)) &&
    allInstallmentsOrdered.every(
      (ins) => Number(ins.annual_rate_bps) === Number(loan.annual_rate_bps),
    );

  let runningRemainingMonths: number | null;
  if (
    loan.closed_at === null &&
    Number(loan.remaining_months) > 1 &&
    hasExactUnpatchedRevision &&
    Number(loan.remaining_months) + totalRegularCount <= termMonths
  ) {
    // Open unpatched loan whose remaining_months never clamped at 1:
    // exact initial remaining_months is remaining_months + totalRegularCount.
    // Once a loan is closed (remaining_months = 0), clamped at 1, or patched,
    // initial remaining_months cannot be proven from frozen schema 026_assets
    // alone because POST /assets/loans accepts remainingMonths < termMonths
    // with arbitrary custom scheduledPaymentMinor that can coincide with another
    // term's canonical payment -> leave null so forecast callers fail closed.
    runningRemainingMonths = Number(loan.remaining_months) + totalRegularCount;
  } else {
    runningRemainingMonths = null;
  }

  let scheduledPaymentReliable = false;
  let runningScheduledPayment = persistedScheduledPayment;
  if (loan.prepayment_mode === "shorten" && hasExactUnpatchedRevision) {
    // In 'shorten' mode without any PATCH mutation, recordInstallment never alters
    // scheduled_payment_minor.
    scheduledPaymentReliable = true;
    runningScheduledPayment = persistedScheduledPayment;
  } else {
    // In 'reduce' mode (or after a PATCH mutation), public.loans does not preserve
    // prior custom scheduled_payment_minor values. Only establish payment reliability
    // when runningRemainingMonths is independently proven above AND an eligible
    // pre-exclusion installment with extra > 0 deterministically reset
    // scheduled_payment_minor via ensureAmortizingScheduledPayment.
    scheduledPaymentReliable = false;
    runningScheduledPayment = 0n;
  }

  const eligibleInstallments: ReconstructedInstallment<T>[] = [];
  let runningBalance = baseOpening;
  let seenExcluded = false;
  let lastEligiblePaidOn: Day | null = null;

  for (const ins of allInstallmentsOrdered) {
    const isExcluded =
      ins.linked_transaction_id !== null &&
      excludedTxIds.has(ins.linked_transaction_id);
    if (isExcluded) {
      seenExcluded = true;
      continue;
    }

    const storedOpening = BigInt(ins.opening_balance_minor);
    const storedPrincipal = BigInt(ins.principal_minor);
    const storedInterest = BigInt(ins.interest_minor);
    const storedExtra = BigInt(ins.extra_minor);
    const storedTotal = BigInt(ins.total_minor);
    const storedOutstanding = BigInt(ins.outstanding_minor);
    const isExtraOnly =
      storedPrincipal === 0n && storedInterest === 0n && storedExtra > 0n;

    if (!seenExcluded) {
      eligibleInstallments.push({
        row: ins,
        openingBalanceMinor: storedOpening,
        principalMinor: storedPrincipal,
        interestMinor: storedInterest,
        extraMinor: storedExtra,
        totalMinor: storedTotal,
        outstandingMinor: storedOutstanding,
      });
      runningBalance = storedOutstanding;
      lastEligiblePaidOn = assertIsoDay(ins.paid_on);
      if (runningRemainingMonths !== null) {
        runningRemainingMonths =
          runningBalance === 0n
            ? 0
            : isExtraOnly
              ? Math.max(1, runningRemainingMonths)
              : Math.max(1, runningRemainingMonths - 1);
      }
      if (
        loan.prepayment_mode === "reduce" &&
        runningBalance > 0n &&
        runningRemainingMonths !== null
      ) {
        if (storedExtra > 0n) {
          // Deterministic pre-exclusion reduce-mode reset establishes exact
          // scheduled_payment_minor independently of initial custom overrides
          // and independently of any later excluded installments.
          runningScheduledPayment = ensureAmortizingScheduledPayment(
            runningBalance,
            annualBpsToMonthlyRatio(Number(ins.annual_rate_bps)),
            runningRemainingMonths,
          );
          scheduledPaymentReliable = true;
        } else if (
          scheduledPaymentReliable &&
          !isExtraOnly &&
          storedPrincipal + storedInterest !== runningScheduledPayment
        ) {
          runningScheduledPayment = ensureAmortizingScheduledPayment(
            runningBalance,
            annualBpsToMonthlyRatio(Number(ins.annual_rate_bps)),
            runningRemainingMonths,
          );
        }
      }
      continue;
    }

    // Eligible installment occurred AFTER an excluded installment: replay it on
    // the unaffected runningBalance using the exact integer amortization engine.
    if (runningBalance <= 0n) {
      return {
        hasExcludedInstallments: true,
        canReconstruct: false,
        eligibleInstallments: [],
        currentBalanceMinor: 0n,
        remainingMonths: null,
        scheduledPaymentMinor: 0n,
        scheduledPaymentReliable: false,
        closedDay: null,
      };
    }

    const monthlyRate = annualBpsToMonthlyRatio(Number(ins.annual_rate_bps));
    try {
      const step = isExtraOnly
        ? computeSingleInstallment({
            openingBalance: runningBalance,
            monthlyRate,
            scheduledPayment: 0n,
            remainingMonths: Math.max(1, runningRemainingMonths ?? 1),
            extraRequested: storedExtra,
            extraOnly: true,
          })
        : computeSingleInstallment({
            openingBalance: runningBalance,
            monthlyRate,
            scheduledPayment: storedPrincipal + storedInterest,
            remainingMonths: Math.max(2, runningRemainingMonths ?? 2),
            paymentOverride: storedPrincipal + storedInterest,
            extraRequested: storedExtra,
          });

      eligibleInstallments.push({
        row: ins,
        openingBalanceMinor: runningBalance,
        principalMinor: step.principal,
        interestMinor: step.interest,
        extraMinor: step.extra,
        totalMinor: step.payment,
        outstandingMinor: step.outstanding,
      });
      runningBalance = step.outstanding;
      lastEligiblePaidOn = assertIsoDay(ins.paid_on);
      if (runningRemainingMonths !== null) {
        runningRemainingMonths =
          runningBalance === 0n
            ? 0
            : isExtraOnly
              ? Math.max(1, runningRemainingMonths)
              : Math.max(1, runningRemainingMonths - 1);
      }
      if (
        scheduledPaymentReliable &&
        loan.prepayment_mode === "reduce" &&
        runningBalance > 0n &&
        runningRemainingMonths !== null &&
        (step.extra > 0n ||
          (!isExtraOnly &&
            storedPrincipal + storedInterest !== runningScheduledPayment))
      ) {
        runningScheduledPayment = ensureAmortizingScheduledPayment(
          runningBalance,
          monthlyRate,
          runningRemainingMonths,
        );
      }
    } catch {
      return {
        hasExcludedInstallments: true,
        canReconstruct: false,
        eligibleInstallments: [],
        currentBalanceMinor: 0n,
        remainingMonths: null,
        scheduledPaymentMinor: 0n,
        scheduledPaymentReliable: false,
        closedDay: null,
      };
    }
  }

  return {
    hasExcludedInstallments: true,
    canReconstruct: true,
    eligibleInstallments,
    currentBalanceMinor: runningBalance,
    remainingMonths: runningRemainingMonths,
    scheduledPaymentMinor: runningScheduledPayment,
    scheduledPaymentReliable,
    closedDay: runningBalance === 0n ? lastEligiblePaidOn : null,
  };
}

export interface ReconstructedScopeLoanActivity {
  /** Non-archived loans whose allowance-filtered state is open (not closed). */
  readonly openLoanIds: ReadonlySet<Id>;
  /** Open loans with a reliable reconstructed remaining schedule (`balance > 0`, `remainingMonths > 0`). */
  readonly activeScheduleLoanIds: ReadonlySet<Id>;
  /** Loans persisted as closed (`closed_at IS NOT NULL`) that reopen when excluded payoffs are removed. */
  readonly reopenedFromExcludedPayoffLoanIds: ReadonlySet<Id>;
}

/**
 * Evaluates allowance-filtered loan activity across `scopeIds` using
 * `reconstructAllowanceFilteredLoanState` so forecast occurrence resolution,
 * historical variable-spend exclusions, and active loan counts share a single
 * consistent view of which loans are open vs closed.
 */
export async function loadReconstructedScopeLoanActivity(
  tx: Tx,
  scopeIds: readonly Id[],
  excludeTransactionIds: readonly Id[],
): Promise<ReconstructedScopeLoanActivity> {
  const openLoanIds = new Set<Id>();
  const activeScheduleLoanIds = new Set<Id>();
  const reopenedFromExcludedPayoffLoanIds = new Set<Id>();

  if (scopeIds.length === 0) {
    return { openLoanIds, activeScheduleLoanIds, reopenedFromExcludedPayoffLoanIds };
  }

  const excludedTxIds = [
    ...new Set(excludeTransactionIds.filter((id) => isUuid(id))),
  ];
  const excludedSet = new Set<string>(excludedTxIds);

  const loansRes = await tx.client.query<{
    id: string;
    principal_minor: string;
    current_balance_minor: string;
    annual_rate_bps: number;
    term_months: number;
    remaining_months: number;
    prepayment_mode: LoanScheduleMode;
    scheduled_payment_minor: string;
    started_on: string;
    closed_at: Date | string | null;
    revision: string;
  }>(
    `SELECT
       id,
       principal_minor::text AS principal_minor,
       current_balance_minor::text AS current_balance_minor,
       annual_rate_bps,
       term_months,
       remaining_months,
       prepayment_mode,
       scheduled_payment_minor::text AS scheduled_payment_minor,
       to_char(started_on, 'YYYY-MM-DD') AS started_on,
       closed_at,
       revision::text AS revision
     FROM public.loans
     WHERE scope_id = ANY($1::uuid[])
       AND archived_at IS NULL
       AND (
         closed_at IS NULL${
           excludedTxIds.length > 0
             ? `
         OR EXISTS (
           SELECT 1
           FROM public.installments AS ins
           WHERE ins.workspace_id = loans.workspace_id
             AND ins.scope_id = loans.scope_id
             AND ins.loan_id = loans.id
             AND ins.linked_transaction_id = ANY($2::uuid[])
         )`
             : ""
         }
       )
     ORDER BY created_at ASC, id ASC`,
    excludedTxIds.length > 0 ? [scopeIds, excludedTxIds] : [scopeIds],
  );

  const instsByLoan = new Map<string, ReconstructInstallmentInput[]>();
  if (excludedTxIds.length > 0 && loansRes.rows.length > 0) {
    const instRes = await tx.client.query<
      ReconstructInstallmentInput & { readonly loan_id: string }
    >(
      `SELECT
         id,
         loan_id,
         to_char(paid_on, 'YYYY-MM-DD') AS paid_on,
         opening_balance_minor::text AS opening_balance_minor,
         principal_minor::text AS principal_minor,
         interest_minor::text AS interest_minor,
         extra_minor::text AS extra_minor,
         total_minor::text AS total_minor,
         outstanding_minor::text AS outstanding_minor,
         annual_rate_bps,
         linked_transaction_id
       FROM public.installments
       WHERE scope_id = ANY($1::uuid[])
         AND loan_id = ANY($2::uuid[])
       ORDER BY paid_on ASC, created_at ASC, id ASC`,
      [scopeIds, loansRes.rows.map((r) => r.id)],
    );
    for (const r of instRes.rows) {
      const list = instsByLoan.get(r.loan_id) ?? [];
      list.push(r);
      instsByLoan.set(r.loan_id, list);
    }
  }

  for (const ln of loansRes.rows) {
    const recon = reconstructAllowanceFilteredLoanState(
      ln,
      instsByLoan.get(ln.id) ?? [],
      excludedSet,
    );
    const isOpen = !recon.hasExcludedInstallments
      ? ln.closed_at === null
      : recon.canReconstruct &&
        recon.currentBalanceMinor > 0n &&
        recon.closedDay === null;
    if (isOpen) {
      openLoanIds.add(ln.id);
      if (ln.closed_at !== null && recon.hasExcludedInstallments) {
        reopenedFromExcludedPayoffLoanIds.add(ln.id);
      }
      if (
        recon.canReconstruct &&
        recon.scheduledPaymentReliable &&
        recon.currentBalanceMinor > 0n &&
        recon.remainingMonths !== null &&
        recon.remainingMonths > 0
      ) {
        activeScheduleLoanIds.add(ln.id);
      }
    }
  }

  return { openLoanIds, activeScheduleLoanIds, reopenedFromExcludedPayoffLoanIds };
}

/**
 * Projects remaining scheduled installments of active loans in `scope` via
 * `forecastRemainingSchedule` across half-open `period` (`[from, to)`) into
 * native-currency `Due` outflows for unified forecast deduplication.
 */
export async function loadLoanDue(
  tx: Tx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
  period: Period,
  options: { readonly excludeTransactionIds?: readonly Id[] } = {},
): Promise<LoanDueItem[]> {
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError("Period 'from' must strictly precede 'to' ([from, to))", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const excludedTxIds = [
    ...new Set((options.excludeTransactionIds ?? []).filter((id) => isUuid(id))),
  ];
  const excludedSet = new Set<string>(excludedTxIds);

  const res = await tx.client.query<{
    id: string;
    name: string;
    currency: string;
    principal_minor: string;
    current_balance_minor: string;
    annual_rate_bps: number;
    term_months: number;
    remaining_months: number;
    prepayment_mode: LoanScheduleMode;
    scheduled_payment_minor: string;
    started_on: string;
    closed_at: Date | string | null;
    revision: string;
  }>(
    `SELECT
       id,
       name,
       currency,
       principal_minor::text AS principal_minor,
       current_balance_minor::text AS current_balance_minor,
       annual_rate_bps,
       term_months,
       remaining_months,
       prepayment_mode,
       scheduled_payment_minor::text AS scheduled_payment_minor,
       started_on::text AS started_on,
       closed_at,
       revision::text AS revision
     FROM public.loans
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND archived_at IS NULL
       AND (
         (closed_at IS NULL AND current_balance_minor > 0 AND remaining_months > 0)${
           excludedTxIds.length > 0
             ? `
         OR EXISTS (
           SELECT 1
           FROM public.installments AS ins
           WHERE ins.workspace_id = loans.workspace_id
             AND ins.scope_id = loans.scope_id
             AND ins.loan_id = loans.id
             AND ins.linked_transaction_id = ANY($3::uuid[])
         )`
             : ""
         }
       )
     ORDER BY created_at ASC, id ASC`,
    excludedTxIds.length > 0
      ? [scope.workspace_id, scope.scope_id, excludedTxIds]
      : [scope.workspace_id, scope.scope_id],
  );

  const instsByLoanId = new Map<string, ReconstructInstallmentInput[]>();
  if (excludedTxIds.length > 0 && res.rows.length > 0) {
    const instRes = await tx.client.query<
      ReconstructInstallmentInput & { readonly loan_id: string }
    >(
      `SELECT
         id,
         loan_id,
         to_char(paid_on, 'YYYY-MM-DD') AS paid_on,
         opening_balance_minor::text AS opening_balance_minor,
         principal_minor::text AS principal_minor,
         interest_minor::text AS interest_minor,
         extra_minor::text AS extra_minor,
         total_minor::text AS total_minor,
         outstanding_minor::text AS outstanding_minor,
         annual_rate_bps,
         linked_transaction_id
       FROM public.installments
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND loan_id = ANY($3::uuid[])
       ORDER BY paid_on ASC, created_at ASC, id ASC`,
      [scope.workspace_id, scope.scope_id, res.rows.map((r) => r.id)],
    );
    for (const row of instRes.rows) {
      const list = instsByLoanId.get(row.loan_id) ?? [];
      list.push(row);
      instsByLoanId.set(row.loan_id, list);
    }
  }

  const items: LoanDueItem[] = [];
  for (const row of res.rows) {
    let currentBalance = assertPgBigInt(
      BigInt(row.current_balance_minor),
      "loans.current_balance_minor",
    );
    let scheduledPayment = assertPgBigInt(
      BigInt(row.scheduled_payment_minor),
      "loans.scheduled_payment_minor",
    );
    let remainingMonths = Number(row.remaining_months);
    if (excludedTxIds.length > 0) {
      const recon = reconstructAllowanceFilteredLoanState(
        row,
        instsByLoanId.get(row.id) ?? [],
        excludedSet,
      );
      if (recon.hasExcludedInstallments) {
        if (!recon.canReconstruct) {
          throw new ConflictError(
            "Cashflow forecast cannot reconstruct an exact loan schedule because a loan affected by excluded allowance installments has broken balance continuity",
            { code: "FORECAST_EXCLUDED_LOAN_UNAVAILABLE" },
          );
        }
        if (recon.currentBalanceMinor === 0n || recon.closedDay !== null) {
          continue;
        }
        if (
          !recon.scheduledPaymentReliable ||
          recon.remainingMonths === null
        ) {
          throw new ConflictError(
            "Cashflow forecast cannot uniquely reconstruct remaining installments for a loan whose remaining term or scheduled payment is unavailable after excluding allowance installments",
            { code: "FORECAST_EXCLUDED_LOAN_UNAVAILABLE" },
          );
        }
      }
      currentBalance = recon.currentBalanceMinor;
      scheduledPayment = recon.scheduledPaymentMinor;
      remainingMonths = recon.remainingMonths ?? 0;
    }
    if (currentBalance <= 0n || remainingMonths <= 0) continue;

    const currency = normalizeCurrency(row.currency);
    const monthlyRate = annualBpsToMonthlyRatio(Number(row.annual_rate_bps));
    const remainingSchedule = forecastRemainingSchedule({
      currentBalance,
      monthlyRate,
      remainingMonths,
      scheduledPayment,
      mode: row.prepayment_mode,
    });
    if (remainingSchedule.length === 0) continue;

    const dates = projectLoanInstallmentDates(
      { from, to },
      {
        startedOn: assertIsoDay(String(row.started_on).slice(0, 10)),
        termMonths: Number(row.term_months),
        remainingMonths,
        scheduleLength: remainingSchedule.length,
      },
    );

    for (const entry of dates) {
      const step = remainingSchedule[entry.installmentIndex];
      if (!step || step.payment <= 0n) continue;
      items.push({
        source: "loan",
        sourceId: row.id,
        key: buildOccurrenceKey("loan", row.id, entry.due),
        due: entry.due,
        amount: {
          minor: assertPgBigInt(-step.payment, "loan installment due outflow"),
          currency,
        },
        state: "planned",
        label: row.name,
      });
    }
  }

  return items;
}

export interface ListedPropertyAssetSummary {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly visibility: Visibility;
  readonly assetKind: PropertyAssetKind;
  readonly name: string;
  readonly currency: SupportedCurrency;
  readonly acquiredOn: Day;
  readonly acquisitionCostMinor: string;
  readonly disposedOn: Day | null;
  readonly disposalProceedsMinor: string | null;
  readonly latestAppraisalValueMinor: string | null;
  readonly latestAppraisalOn: Day | null;
  readonly archivedAt: Instant | null;
  readonly revision: string;
}

export async function listPropertyAssets(
  tx: Tx,
  query: {
    readonly view?: View;
    readonly assetKind?: PropertyAssetKind;
    readonly includeArchived?: boolean;
  } = {},
): Promise<ListedPropertyAssetSummary[]> {
  const view = parseViewParam(query.view ?? "all");
  const includeArchived = query.includeArchived === true;
  const scopeIds = await visibleScopes(tx, view);
  if (scopeIds.length === 0) {
    return [];
  }

  const propsRes = await tx.client.query<PropertyDbRow>(
    `${PROPERTY_SELECT_SQL}
     WHERE scope_id = ANY($1::uuid[])
       AND ($2::boolean OR archived_at IS NULL)
       AND ($3::text IS NULL OR asset_kind = $3::text)
     ORDER BY acquired_on DESC, created_at DESC, id DESC`,
    [scopeIds, includeArchived, query.assetKind ?? null],
  );
  if (propsRes.rows.length === 0) {
    return [];
  }

  const appraisalsRes = await tx.client.query<{
    property_id: string;
    valued_on: string;
    value_minor: string;
  }>(
    `SELECT DISTINCT ON (property_id)
            property_id,
            valued_on::text AS valued_on,
            value_minor::text AS value_minor
     FROM public.appraisals
     WHERE scope_id = ANY($1::uuid[])
       AND property_id = ANY($2::uuid[])
     ORDER BY property_id, valued_on DESC, created_at DESC, id DESC`,
    [scopeIds, propsRes.rows.map((p) => p.id)],
  );
  const latestByProp = new Map(
    appraisalsRes.rows.map((r) => [
      r.property_id,
      {
        valuedOn: assertIsoDay(String(r.valued_on).slice(0, 10)),
        valueMinor: r.value_minor,
      },
    ]),
  );

  return propsRes.rows.map((row) => {
    const latest = latestByProp.get(row.id) ?? null;
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      scopeId: row.scope_id,
      visibility: row.visibility,
      assetKind: row.asset_kind,
      name: row.name,
      currency: normalizeCurrency(row.currency),
      acquiredOn: assertIsoDay(String(row.acquired_on).slice(0, 10)),
      acquisitionCostMinor: row.acquisition_cost_minor,
      disposedOn: row.disposed_on
        ? assertIsoDay(String(row.disposed_on).slice(0, 10))
        : null,
      disposalProceedsMinor: row.disposal_proceeds_minor,
      latestAppraisalValueMinor: latest?.valueMinor ?? null,
      latestAppraisalOn: latest?.valuedOn ?? null,
      archivedAt: toNullableIsoInstant(row.archived_at),
      revision: row.revision,
    };
  });
}

export interface CreatePropertyAssetOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
  readonly now?: () => Instant;
  readonly fx?: AssetsFxContext;
}

export async function createPropertyAsset(
  tx: Tx,
  ctx: Ctx,
  body: CreatePropertyBodyDto,
  options: CreatePropertyAssetOptions = {},
): Promise<PropertyDto> {
  await assertWriterRole(tx);
  const name = body.name.trim();
  assertNoCardSecretsInText(name, "name");
  const notes = assertCleanOptionalText(body.notes, "notes") ?? null;
  const currency = normalizeCurrency(body.currency);
  const acquiredOn = assertIsoDay(body.acquiredOn);
  const acquisitionCostMinor = assertPgBigInt(
    BigInt(body.acquisitionCostMinor),
    "acquisitionCostMinor",
  );
  const disposedOn = body.disposedOn ? assertIsoDay(body.disposedOn) : null;
  if (disposedOn && disposedOn < acquiredOn) {
    throw new ValidationError("Disposal date cannot precede acquisition date", {
      code: "INVALID_DISPOSAL_DATE",
    });
  }
  const disposalProceedsMinor =
    body.disposalProceedsMinor !== undefined &&
    body.disposalProceedsMinor !== null
      ? assertPgBigInt(
          BigInt(body.disposalProceedsMinor),
          "disposalProceedsMinor",
        )
      : null;
  if (disposalProceedsMinor !== null && !disposedOn) {
    throw new ValidationError("Disposal proceeds require a disposal date", {
      code: "INVALID_DISPOSAL_DATE",
    });
  }

  const visibility: Visibility = body.visibility ?? "private";
  const scope = await resolveTargetScope(tx, ctx, visibility);
  const nowIso = (options.now ?? (() => new Date().toISOString()))();

  const insRes = await tx.client.query<PropertyDbRow>(
    `INSERT INTO public.properties (
       workspace_id, scope_id, owner_user_id, visibility,
       asset_kind, name, currency, acquired_on, acquisition_cost_minor,
       disposed_on, disposal_proceeds_minor, notes,
       created_at, updated_at
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::text, $6::text, $7::text, $8::date, $9::bigint,
       $10::date, $11::bigint, $12::text,
       $13::timestamptz, $13::timestamptz
     )
     RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
               asset_kind, name, currency,
               acquired_on::text AS acquired_on,
               acquisition_cost_minor::text AS acquisition_cost_minor,
               disposed_on::text AS disposed_on,
               disposal_proceeds_minor::text AS disposal_proceeds_minor,
               notes, archived_at, created_at, updated_at,
               revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      body.assetKind,
      name,
      currency,
      acquiredOn,
      acquisitionCostMinor.toString(10),
      disposedOn,
      disposalProceedsMinor !== null
        ? disposalProceedsMinor.toString(10)
        : null,
      notes,
      nowIso,
    ],
  );
  const row = insRes.rows[0]!;

  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);
  schedulePortfolioAudit(
    tx,
    {
      ...(options.auditDb ? { auditDb: options.auditDb } : {}),
      auditEnabled,
      auditIp: options.auditIp ?? null,
      auditUserAgent: options.auditUserAgent ?? null,
    },
    {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.PROPERTY_CREATE,
      result: "success",
      scope,
    },
  );

  let fx = options.fx;
  if (!fx) {
    const wsRes = await tx.client.query<{
      base_currency: string;
      country: string;
      timezone: string;
    }>(
      `SELECT base_currency, country, timezone
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       LIMIT 1`,
    );
    const wsRow = wsRes.rows[0];
    fx = {
      asOf: getTodayInTimeZone(wsRow?.timezone ?? "Europe/Warsaw"),
      baseCurrency: wsRow ? normalizeCurrency(wsRow.base_currency) : "PLN",
      country: wsRow?.country ? wsRow.country.trim().toLowerCase() : "pl",
      quotes: new Map(),
    };
  }
  return loadPropertyDto({ tx, row, fx });
}

export function registerAssetRoutes(
  app: FastifyInstance,
  options: RegisterAssetRoutesOptions = {},
): void {
  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);
  const now = options.now ?? (() => new Date().toISOString());

  registerV1Route<
    unknown,
    GetAssetsOverviewQueryDto,
    unknown,
    AssetsOverviewResponseDto
  >(app, {
    method: "GET",
    path: "/assets/overview",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Fetch visible real estate & vehicles with periodic appraisals, loans with separated actual payment history vs forecast schedule, and debt payoff comparison",
    tags: ["investments"],
    querySchema: GetAssetsOverviewQuerySchema,
    responseSchema: AssetsOverviewResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view = parseViewParam(query.view ?? "all");
      const includeArchived = query.includeArchived === "true";
      const extraMonthlyMinor = query.extraMonthlyMinor
        ? assertPgBigInt(BigInt(query.extraMonthlyMinor), "extraMonthlyMinor")
        : 0n;

      const fx = await resolveAssetsFxContextOutsideLocks({
        runScoped,
        options,
        viewScopesOnly: view,
      });

      const snapshot = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        if (scopeIds.length === 0) {
          return {
            properties: [] as PropertyDbRow[],
            appraisals: [] as AppraisalDbRow[],
            loans: [] as LoanDbRow[],
            installments: [] as InstallmentDbRow[],
          };
        }

        const propsRes = await tx.client.query<PropertyDbRow>(
          `${PROPERTY_SELECT_SQL}
           WHERE scope_id = ANY($1::uuid[])
             AND ($2::boolean OR archived_at IS NULL)
           ORDER BY acquired_on DESC, created_at DESC, id DESC`,
          [scopeIds, includeArchived],
        );

        const appraisalsRes =
          propsRes.rows.length === 0
            ? { rows: [] as AppraisalDbRow[] }
            : await tx.client.query<AppraisalDbRow>(
                `${APPRAISAL_SELECT_SQL}
                 WHERE scope_id = ANY($1::uuid[])
                   AND property_id = ANY($2::uuid[])
                 ORDER BY valued_on DESC, created_at DESC, id DESC`,
                [scopeIds, propsRes.rows.map((p) => p.id)],
              );

        const loansRes = await tx.client.query<LoanDbRow>(
          `${LOAN_SELECT_SQL}
           WHERE scope_id = ANY($1::uuid[])
             AND ($2::boolean OR archived_at IS NULL)
           ORDER BY created_at ASC, id ASC`,
          [scopeIds, includeArchived],
        );

        const instRes =
          loansRes.rows.length === 0
            ? { rows: [] as InstallmentDbRow[] }
            : await tx.client.query<InstallmentDbRow>(
                `${INSTALLMENT_SELECT_SQL}
                 WHERE scope_id = ANY($1::uuid[])
                   AND loan_id = ANY($2::uuid[])
                 ORDER BY paid_on DESC, created_at DESC, id DESC`,
                [scopeIds, loansRes.rows.map((l) => l.id)],
              );

        return {
          properties: propsRes.rows,
          appraisals: appraisalsRes.rows,
          loans: loansRes.rows,
          installments: instRes.rows,
        };
      });

      const appraisalsByProp = new Map<string, AppraisalDbRow[]>();
      for (const a of snapshot.appraisals) {
        const list = appraisalsByProp.get(a.property_id) ?? [];
        list.push(a);
        appraisalsByProp.set(a.property_id, list);
      }

      const instByLoan = new Map<string, InstallmentDbRow[]>();
      for (const inst of snapshot.installments) {
        const list = instByLoan.get(inst.loan_id) ?? [];
        list.push(inst);
        instByLoan.set(inst.loan_id, list);
      }

      const mappedLoans: MappedLoanResult[] = snapshot.loans.map((loanRow) => {
        const ccy = normalizeCurrency(loanRow.currency);
        return mapLoanRow({
          row: loanRow,
          actualRows: instByLoan.get(loanRow.id) ?? [],
          baseCurrency: fx.baseCurrency,
          fxQuote: ccy === fx.baseCurrency ? null : fx.quotes.get(ccy) ?? null,
        });
      });

      const loansByProperty = new Map<string, MappedLoanResult[]>();
      for (const m of mappedLoans) {
        if (m.dto.propertyId) {
          const list = loansByProperty.get(m.dto.propertyId) ?? [];
          list.push(m);
          loansByProperty.set(m.dto.propertyId, list);
        }
      }

      const properties: PropertyDto[] = snapshot.properties.map((propRow) => {
        const ccy = normalizeCurrency(propRow.currency);
        return mapPropertyRow({
          row: propRow,
          appraisalRows: appraisalsByProp.get(propRow.id) ?? [],
          linkedLoans: loansByProperty.get(propRow.id) ?? [],
          baseCurrency: fx.baseCurrency,
          fxQuote: ccy === fx.baseCurrency ? null : fx.quotes.get(ccy) ?? null,
        });
      });

      let totalPropertyValueInBase = 0n;
      let totalDebtInBase = 0n;
      let activePropertiesCount = 0;
      let disposedPropertiesCount = 0;
      let activeLoansCount = 0;
      let closedLoansCount = 0;
      let fxMissingCount = 0;

      for (const p of properties) {
        if (p.archivedAt !== null) {
          continue;
        }
        if (p.fxMissing) {
          fxMissingCount += 1;
        }
        if (p.disposedOn !== null) {
          disposedPropertiesCount += 1;
        } else {
          activePropertiesCount += 1;
          if (p.currentValueInBase !== null) {
            totalPropertyValueInBase = assertPgBigInt(
              totalPropertyValueInBase + BigInt(p.currentValueInBase.minor),
              "totalPropertyValueInBase",
            );
          }
        }
      }

      for (const l of mappedLoans) {
        if (l.dto.archivedAt !== null) {
          continue;
        }
        if (l.fxMissing) {
          fxMissingCount += 1;
        }
        if (l.dto.closedAt !== null || BigInt(l.dto.currentBalance.minor) === 0n) {
          closedLoansCount += 1;
        } else {
          activeLoansCount += 1;
          if (l.currentBalanceInBaseMinor !== null) {
            totalDebtInBase = assertPgBigInt(
              totalDebtInBase + l.currentBalanceInBaseMinor,
              "totalDebtInBase",
            );
          }
        }
      }

      const netPropertyEquityInBase = assertPgBigInt(
        totalPropertyValueInBase - totalDebtInBase,
        "netPropertyEquityInBase",
      );

      const debtPayoff = buildDebtPayoffComparisonDto({
        mappedLoans,
        baseCurrency: fx.baseCurrency,
        asOf: fx.asOf,
        extraMonthlyMinor,
      });

      return {
        statusCode: 200,
        body: {
          summary: {
            baseCurrency: fx.baseCurrency,
            totalPropertyValueInBase: moneyDto(
              totalPropertyValueInBase,
              fx.baseCurrency,
            ),
            totalDebtInBase: moneyDto(totalDebtInBase, fx.baseCurrency),
            netPropertyEquityInBase: moneyDto(
              netPropertyEquityInBase,
              fx.baseCurrency,
            ),
            activePropertiesCount,
            disposedPropertiesCount,
            activeLoansCount,
            closedLoansCount,
            fxMissingCount,
          },
          properties,
          loans: mappedLoans.map((l) => l.dto),
          debtPayoff,
        },
      };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    CreatePropertyBodyDto,
    PropertyResponseDto,
    AssetsFxContext
  >(app, {
    method: "POST",
    path: "/assets/properties",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Create a real estate or vehicle asset with acquisition and optional disposal dates",
    tags: ["investments"],
    bodySchema: CreatePropertyBodySchema,
    responseSchema: PropertyResponseSchema,
    prepare: ({ body, withScope: runScoped }) =>
      resolveAssetsFxContextOutsideLocks({
        runScoped,
        options,
        extraCurrencies: [body.currency],
      }),
    handler: async ({ request, ctx, body, tx, prepared: fx }) => {
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      const dto = await createPropertyAsset(tx!, ctx, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        auditEnabled,
        auditIp,
        auditUserAgent,
        now,
        ...(fx ? { fx } : {}),
      });
      return {
        statusCode: 201,
        body: { property: dto },
      };
    },
  });

  registerV1Route<
    PropertyIdParamsDto,
    unknown,
    UpdatePropertyBodyDto,
    PropertyResponseDto,
    AssetsFxContext
  >(app, {
    method: "PATCH",
    path: "/assets/properties/:id",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Update a real estate or vehicle asset including acquisition/disposal details or archive flag",
    tags: ["investments"],
    paramsSchema: PropertyIdParamsSchema,
    bodySchema: UpdatePropertyBodySchema,
    responseSchema: PropertyResponseSchema,
    prepare: ({ withScope: runScoped }) =>
      resolveAssetsFxContextOutsideLocks({ runScoped, options }),
    handler: async ({ request, ctx, params, body, tx, prepared: fx }) => {
      await assertWriterRole(tx!);
      const existing = await resolvePropertyOrNotFound(tx!, params.id);

      const nextName =
        body.name !== undefined ? body.name.trim() : existing.name;
      assertNoCardSecretsInText(nextName, "name");
      const nextNotes =
        body.notes === undefined
          ? existing.notes
          : (assertCleanOptionalText(body.notes, "notes") ?? null);
      const nextAssetKind = body.assetKind ?? existing.asset_kind;
      const nextAcquiredOn =
        body.acquiredOn !== undefined
          ? assertIsoDay(body.acquiredOn)
          : existing.acquired_on;
      const nextAcquisitionCost =
        body.acquisitionCostMinor !== undefined
          ? assertPgBigInt(
              BigInt(body.acquisitionCostMinor),
              "acquisitionCostMinor",
            )
          : BigInt(existing.acquisition_cost_minor);
      const nextDisposedOn =
        body.disposedOn === undefined
          ? existing.disposed_on
          : body.disposedOn === null
            ? null
            : assertIsoDay(body.disposedOn);
      const nextDisposalProceeds =
        body.disposalProceedsMinor === undefined
          ? nextDisposedOn === null
            ? null
            : existing.disposal_proceeds_minor !== null
              ? BigInt(existing.disposal_proceeds_minor)
              : null
          : body.disposalProceedsMinor === null
            ? null
            : assertPgBigInt(
                BigInt(body.disposalProceedsMinor),
                "disposalProceedsMinor",
              );

      if (nextDisposedOn && nextDisposedOn < nextAcquiredOn) {
        throw new ValidationError(
          "Disposal date cannot precede acquisition date",
          { code: "INVALID_DISPOSAL_DATE" },
        );
      }
      if (nextDisposalProceeds !== null && !nextDisposedOn) {
        throw new ValidationError(
          "Disposal proceeds require a disposal date",
          { code: "INVALID_DISPOSAL_DATE" },
        );
      }

      const nowIso = now();
      const nextArchivedAt =
        body.archived === undefined
          ? existing.archived_at
          : body.archived
            ? existing.archived_at ?? nowIso
            : null;

      const updRes = await tx!.client.query<PropertyDbRow>(
        `UPDATE public.properties
         SET asset_kind = $2::text,
             name = $3::text,
             acquired_on = $4::date,
             acquisition_cost_minor = $5::bigint,
             disposed_on = $6::date,
             disposal_proceeds_minor = $7::bigint,
             notes = $8::text,
             archived_at = $9::timestamptz,
             updated_at = $10::timestamptz,
             revision = revision + 1
         WHERE id = $1::uuid
           AND workspace_id = app_rls.ctx_workspace_id()
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   asset_kind, name, currency,
                   acquired_on::text AS acquired_on,
                   acquisition_cost_minor::text AS acquisition_cost_minor,
                   disposed_on::text AS disposed_on,
                   disposal_proceeds_minor::text AS disposal_proceeds_minor,
                   notes, archived_at, created_at, updated_at,
                   revision::text AS revision`,
        [
          existing.id,
          nextAssetKind,
          nextName,
          nextAcquiredOn,
          nextAcquisitionCost.toString(10),
          nextDisposedOn,
          nextDisposalProceeds !== null ? nextDisposalProceeds.toString(10) : null,
          nextNotes,
          nextArchivedAt,
          nowIso,
        ],
      );
      const updated = updRes.rows[0]!;

      // When a real_estate property is disposed, close any open-ended (to_day IS NULL)
      // property_usage / property_ownership periods that start on or before disposed_on
      // at exclusive day disposed_on + 1 so historical usage stays cleanly bounded.
      if (nextAssetKind === "real_estate" && nextDisposedOn !== null) {
        const closedExclusiveEnd = addCalendarDays(nextDisposedOn, 1);
        await tx!.client.query(
          `UPDATE public.property_usage
           SET to_day = $4::date,
               updated_at = $5::timestamptz,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND asset_id = $3::uuid
             AND to_day IS NULL
             AND from_day <= $6::date`,
          [
            existing.workspace_id,
            existing.scope_id,
            existing.id,
            closedExclusiveEnd,
            nowIso,
            nextDisposedOn,
          ],
        );
        await tx!.client.query(
          `UPDATE public.property_ownership
           SET to_day = $4::date,
               updated_at = $5::timestamptz,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND asset_id = $3::uuid
             AND to_day IS NULL
             AND from_day <= $6::date`,
          [
            existing.workspace_id,
            existing.scope_id,
            existing.id,
            closedExclusiveEnd,
            nowIso,
            nextDisposedOn,
          ],
        );
      }

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.PROPERTY_UPDATE,
          result: "success",
          scope: {
            workspace_id: updated.workspace_id,
            scope_id: updated.scope_id,
            owner_user_id: updated.owner_user_id,
            visibility: updated.visibility,
          },
        },
      );

      const dto = await loadPropertyDto({ tx: tx!, row: updated, fx });
      return {
        statusCode: 200,
        body: { property: dto },
      };
    },
  });

  registerV1Route<
    PropertyIdParamsDto,
    unknown,
    RecordAppraisalBodyDto,
    RecordAppraisalResponseDto,
    AssetsFxContext
  >(app, {
    method: "POST",
    path: "/assets/properties/:id/appraisals",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Record an append-only periodic valuation appraisal for a real estate or vehicle asset",
    tags: ["investments"],
    paramsSchema: PropertyIdParamsSchema,
    bodySchema: RecordAppraisalBodySchema,
    responseSchema: RecordAppraisalResponseSchema,
    prepare: ({ withScope: runScoped }) =>
      resolveAssetsFxContextOutsideLocks({ runScoped, options }),
    handler: async ({ request, ctx, params, body, tx, prepared: fx }) => {
      await assertWriterRole(tx!);
      const prop = await resolvePropertyOrNotFound(tx!, params.id);
      if (prop.archived_at !== null) {
        throw new ConflictError("Cannot appraise an archived property", {
          code: "PROPERTY_ARCHIVED",
        });
      }

      const valuedOn = assertIsoDay(body.valuedOn);
      const valueMinor = assertPgBigInt(BigInt(body.valueMinor), "valueMinor");
      const method: AppraisalMethod = body.method ?? "manual";
      const notes = assertCleanOptionalText(body.notes, "notes") ?? null;
      const nowIso = now();

      const insRes = await tx!.client.query<AppraisalDbRow>(
        `INSERT INTO public.appraisals (
           workspace_id, scope_id, owner_user_id, visibility,
           property_id, valued_on, value_minor, currency, method, notes, created_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::date, $7::bigint, $8::text, $9::text, $10::text, $11::timestamptz
         )
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   property_id, valued_on::text AS valued_on,
                   value_minor::text AS value_minor,
                   currency, method, notes, created_at,
                   revision::text AS revision`,
        [
          prop.workspace_id,
          prop.scope_id,
          prop.owner_user_id,
          prop.visibility,
          prop.id,
          valuedOn,
          valueMinor.toString(10),
          prop.currency,
          method,
          notes,
          nowIso,
        ],
      );
      const appraisalRow = insRes.rows[0]!;

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.APPRAISAL_RECORD,
          result: "success",
          scope: {
            workspace_id: prop.workspace_id,
            scope_id: prop.scope_id,
            owner_user_id: prop.owner_user_id,
            visibility: prop.visibility,
          },
        },
      );

      const propDto = await loadPropertyDto({ tx: tx!, row: prop, fx });
      return {
        statusCode: 201,
        body: {
          appraisal: mapAppraisalRow(appraisalRow),
          property: propDto,
        },
      };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    CreateLoanBodyDto,
    LoanResponseDto,
    AssetsFxContext
  >(app, {
    method: "POST",
    path: "/assets/loans",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Create a loan or debt liability with exact rational rate and shorten/reduce prepayment mode",
    tags: ["investments"],
    bodySchema: CreateLoanBodySchema,
    responseSchema: LoanResponseSchema,
    prepare: ({ body, withScope: runScoped }) =>
      resolveAssetsFxContextOutsideLocks({
        runScoped,
        options,
        extraCurrencies: [body.currency],
      }),
    handler: async ({ request, ctx, body, tx, prepared: fx }) => {
      await assertWriterRole(tx!);
      const name = body.name.trim();
      assertNoCardSecretsInText(name, "name");
      const lender = assertCleanOptionalText(body.lender, "lender") ?? null;
      const notes = assertCleanOptionalText(body.notes, "notes") ?? null;

      const currency = normalizeCurrency(body.currency);
      const principalMinor = assertPgBigInt(
        BigInt(body.principalMinor),
        "principalMinor",
      );
      const currentBalanceMinor =
        body.currentBalanceMinor !== undefined
          ? assertPgBigInt(
              BigInt(body.currentBalanceMinor),
              "currentBalanceMinor",
            )
          : principalMinor;
      const remainingMonths = body.remainingMonths ?? body.termMonths;
      if (remainingMonths > body.termMonths) {
        throw new ValidationError(
          "Remaining months cannot exceed term months",
          { code: "INVALID_LOAN_TERM" },
        );
      }
      if (currentBalanceMinor > 0n && remainingMonths <= 0) {
        throw new ValidationError(
          "Active loan with positive balance requires remainingMonths >= 1",
          { code: "INVALID_LOAN_TERM" },
        );
      }

      const prepaymentMode: LoanScheduleMode = body.prepaymentMode ?? "shorten";
      const monthlyRate = annualBpsToMonthlyRatio(body.annualRateBps);
      let scheduledPaymentMinor: bigint;
      if (body.scheduledPaymentMinor !== undefined) {
        scheduledPaymentMinor = assertPgBigInt(
          BigInt(body.scheduledPaymentMinor),
          "scheduledPaymentMinor",
        );
        if (currentBalanceMinor > 0n) {
          assertAmortizingScheduledPayment(
            currentBalanceMinor,
            monthlyRate,
            scheduledPaymentMinor,
          );
        }
      } else {
        scheduledPaymentMinor =
          currentBalanceMinor === 0n
            ? ensureAmortizingScheduledPayment(
                principalMinor,
                monthlyRate,
                body.termMonths,
              )
            : ensureAmortizingScheduledPayment(
                currentBalanceMinor,
                monthlyRate,
                remainingMonths,
              );
      }

      const visibility: Visibility = body.visibility ?? "private";
      const scope = await resolveTargetScope(tx!, ctx, visibility);
      if (body.propertyId) {
        await verifySameScopePropertyForLoan(tx!, body.propertyId, scope);
      }

      const startedOn = assertIsoDay(body.startedOn);
      const nowIso = now();
      const closedAt = currentBalanceMinor === 0n ? nowIso : null;

      const insRes = await tx!.client.query<LoanDbRow>(
        `INSERT INTO public.loans (
           workspace_id, scope_id, owner_user_id, visibility,
           property_id, name, lender, loan_kind, currency,
           principal_minor, current_balance_minor, annual_rate_bps,
           term_months, remaining_months, prepayment_mode,
           scheduled_payment_minor, started_on, notes, closed_at,
           created_at, updated_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::text, $7::text, $8::text, $9::text,
           $10::bigint, $11::bigint, $12::integer,
           $13::integer, $14::integer, $15::text,
           $16::bigint, $17::date, $18::text, $19::timestamptz,
           $20::timestamptz, $20::timestamptz
         )
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   property_id, name, lender, loan_kind, currency,
                   principal_minor::text AS principal_minor,
                   current_balance_minor::text AS current_balance_minor,
                   annual_rate_bps, term_months, remaining_months,
                   prepayment_mode,
                   scheduled_payment_minor::text AS scheduled_payment_minor,
                   started_on::text AS started_on,
                   notes, closed_at, archived_at, created_at, updated_at,
                   revision::text AS revision`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          body.propertyId ?? null,
          name,
          lender,
          body.loanKind ?? "other",
          currency,
          principalMinor.toString(10),
          currentBalanceMinor.toString(10),
          body.annualRateBps,
          body.termMonths,
          remainingMonths,
          prepaymentMode,
          scheduledPaymentMinor.toString(10),
          startedOn,
          notes,
          closedAt,
          nowIso,
        ],
      );
      const row = insRes.rows[0]!;

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.LOAN_CREATE,
          result: "success",
          scope,
        },
      );

      const mapped = await loadLoanDto({ tx: tx!, row, fx });
      return {
        statusCode: 201,
        body: { loan: mapped.dto },
      };
    },
  });

  registerV1Route<
    LoanIdParamsDto,
    unknown,
    UpdateLoanBodyDto,
    LoanResponseDto,
    AssetsFxContext
  >(app, {
    method: "PATCH",
    path: "/assets/loans/:id",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Update loan settings including mid-term interest rate or prepayment mode",
    tags: ["investments"],
    paramsSchema: LoanIdParamsSchema,
    bodySchema: UpdateLoanBodySchema,
    responseSchema: LoanResponseSchema,
    prepare: ({ withScope: runScoped }) =>
      resolveAssetsFxContextOutsideLocks({ runScoped, options }),
    handler: async ({ request, ctx, params, body, tx, prepared: fx }) => {
      await assertWriterRole(tx!);
      const existing = await resolveLoanOrNotFound(tx!, params.id, {
        forUpdate: true,
      });

      const hasFinancialTermMutation =
        body.loanKind !== undefined ||
        body.annualRateBps !== undefined ||
        body.remainingMonths !== undefined ||
        body.prepaymentMode !== undefined ||
        body.scheduledPaymentMinor !== undefined;
      if (
        hasFinancialTermMutation &&
        (existing.closed_at !== null ||
          BigInt(existing.current_balance_minor) <= 0n)
      ) {
        throw new ConflictError(
          "Cannot modify financial terms of a closed loan",
          { code: "LOAN_ALREADY_CLOSED" },
        );
      }

      const nextName =
        body.name !== undefined ? body.name.trim() : existing.name;
      assertNoCardSecretsInText(nextName, "name");
      const nextLender =
        body.lender === undefined
          ? existing.lender
          : (assertCleanOptionalText(body.lender, "lender") ?? null);
      const nextNotes =
        body.notes === undefined
          ? existing.notes
          : (assertCleanOptionalText(body.notes, "notes") ?? null);

      const nextPropertyId =
        body.propertyId === undefined ? existing.property_id : body.propertyId;
      if (nextPropertyId) {
        await verifySameScopePropertyForLoan(tx!, nextPropertyId, {
          workspace_id: existing.workspace_id,
          scope_id: existing.scope_id,
          owner_user_id: existing.owner_user_id,
          visibility: existing.visibility,
        });
      }
      if (nextPropertyId !== existing.property_id) {
        const conflictRes = await tx!.client.query<{
          installment_id: string;
          linked_transaction_id: string;
          asset_id: string;
        }>(
          `SELECT ins.id AS installment_id, ins.linked_transaction_id, acp.asset_id
           FROM public.installments AS ins
           JOIN public.asset_cost_parts AS acp
             ON acp.workspace_id = ins.workspace_id
            AND acp.scope_id = ins.scope_id
            AND acp.transaction_id = ins.linked_transaction_id
           WHERE ins.workspace_id = $1::uuid
             AND ins.scope_id = $2::uuid
             AND ins.loan_id = $3::uuid
             AND ins.linked_transaction_id IS NOT NULL
             AND acp.asset_id IS DISTINCT FROM $4::uuid
           LIMIT 1`,
          [existing.workspace_id, existing.scope_id, existing.id, nextPropertyId],
        );
        if (conflictRes.rows.length > 0) {
          throw new ConflictError(
            "Cannot reassign loan property while installment-linked transactions carry asset cost allocations on a different asset",
            {
              code: "LOAN_REASSIGNMENT_ASSET_CONFLICT",
              details: {
                loanId: existing.id,
                installmentId: conflictRes.rows[0]!.installment_id,
                transactionId: conflictRes.rows[0]!.linked_transaction_id,
                allocatedAssetId: conflictRes.rows[0]!.asset_id,
                requestedPropertyId: nextPropertyId,
              },
            },
          );
        }
      }

      const nextLoanKind = body.loanKind ?? existing.loan_kind;
      const nextAnnualRateBps = body.annualRateBps ?? existing.annual_rate_bps;
      const nextRemainingMonths =
        body.remainingMonths ?? existing.remaining_months;
      if (nextRemainingMonths > existing.term_months) {
        throw new ValidationError(
          "Remaining months cannot exceed term months",
          { code: "INVALID_LOAN_TERM" },
        );
      }

      const currentBalanceMinor = BigInt(existing.current_balance_minor);
      if (currentBalanceMinor > 0n && nextRemainingMonths <= 0) {
        throw new ValidationError(
          "Active loan with positive balance requires remainingMonths >= 1",
          { code: "INVALID_LOAN_TERM" },
        );
      }

      const nextMode = body.prepaymentMode ?? existing.prepayment_mode;
      const nextMonthlyRate = annualBpsToMonthlyRatio(nextAnnualRateBps);
      let nextScheduledPayment = BigInt(existing.scheduled_payment_minor);
      if (body.scheduledPaymentMinor !== undefined) {
        nextScheduledPayment = assertPgBigInt(
          BigInt(body.scheduledPaymentMinor),
          "scheduledPaymentMinor",
        );
        if (currentBalanceMinor > 0n) {
          assertAmortizingScheduledPayment(
            currentBalanceMinor,
            nextMonthlyRate,
            nextScheduledPayment,
          );
        }
      } else if (
        currentBalanceMinor > 0n &&
        (body.annualRateBps !== undefined ||
          body.remainingMonths !== undefined ||
          body.prepaymentMode !== undefined)
      ) {
        nextScheduledPayment = ensureAmortizingScheduledPayment(
          currentBalanceMinor,
          nextMonthlyRate,
          nextRemainingMonths,
        );
      }

      const nowIso = now();
      const nextArchivedAt =
        body.archived === undefined
          ? existing.archived_at
          : body.archived
            ? existing.archived_at ?? nowIso
            : null;

      const updRes = await tx!.client.query<LoanDbRow>(
        `UPDATE public.loans
         SET property_id = $2::uuid,
             name = $3::text,
             lender = $4::text,
             loan_kind = $5::text,
             annual_rate_bps = $6::integer,
             remaining_months = $7::integer,
             prepayment_mode = $8::text,
             scheduled_payment_minor = $9::bigint,
             notes = $10::text,
             archived_at = $11::timestamptz,
             updated_at = $12::timestamptz,
             revision = revision + 1
         WHERE id = $1::uuid
           AND workspace_id = app_rls.ctx_workspace_id()
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   property_id, name, lender, loan_kind, currency,
                   principal_minor::text AS principal_minor,
                   current_balance_minor::text AS current_balance_minor,
                   annual_rate_bps, term_months, remaining_months,
                   prepayment_mode,
                   scheduled_payment_minor::text AS scheduled_payment_minor,
                   started_on::text AS started_on,
                   notes, closed_at, archived_at, created_at, updated_at,
                   revision::text AS revision`,
        [
          existing.id,
          nextPropertyId,
          nextName,
          nextLender,
          nextLoanKind,
          nextAnnualRateBps,
          nextRemainingMonths,
          nextMode,
          nextScheduledPayment.toString(10),
          nextNotes,
          nextArchivedAt,
          nowIso,
        ],
      );
      const updated = updRes.rows[0]!;

      if (
        updated.archived_at !== null ||
        updated.closed_at !== null ||
        BigInt(updated.current_balance_minor) <= 0n ||
        updated.remaining_months <= 0
      ) {
        await tx!.client.query(
          `UPDATE public.flow_occurrences
           SET state = 'cancelled',
               updated_at = $4::timestamptz,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND loan_id = $3::uuid
             AND scheduled_flow_id IS NULL
             AND subscription_id IS NULL
             AND transaction_id IS NULL
             AND state = 'planned'`,
          [updated.workspace_id, updated.scope_id, updated.id, nowIso],
        );
      }

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.LOAN_UPDATE,
          result: "success",
          scope: {
            workspace_id: updated.workspace_id,
            scope_id: updated.scope_id,
            owner_user_id: updated.owner_user_id,
            visibility: updated.visibility,
          },
        },
      );

      const mapped = await loadLoanDto({ tx: tx!, row: updated, fx });
      return {
        statusCode: 200,
        body: { loan: mapped.dto },
      };
    },
  });

  registerV1Route<
    LoanIdParamsDto,
    unknown,
    RecordLoanInstallmentBodyDto,
    RecordLoanInstallmentResponseDto,
    AssetsFxContext
  >(app, {
    method: "POST",
    path: "/assets/loans/:id/installments",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Record an actual historical loan installment or extra prepayment and update loan balance atomically",
    tags: ["investments"],
    paramsSchema: LoanIdParamsSchema,
    bodySchema: RecordLoanInstallmentBodySchema,
    responseSchema: RecordLoanInstallmentResponseSchema,
    prepare: ({ withScope: runScoped }) =>
      resolveAssetsFxContextOutsideLocks({ runScoped, options }),
    handler: async ({ request, ctx, params, body, tx, prepared: fx }) => {
      await assertWriterRole(tx!);

      // Canonical lock order: when linking a transaction, acquire FOR SHARE on
      // `public.transactions` BEFORE `FOR UPDATE` on `public.loans` to prevent
      // AB/BA deadlocks with concurrent `linkAssetParts`.
      let linkedTxRow:
        | {
            id: string;
            posting_kind: string;
            status: "posted" | "voided";
            voided_at: Date | string | null;
            amount_minor: string;
            currency: string;
            base_amount_minor: string | null;
            base_currency: string | null;
            fx_snapshot_id: string | null;
          }
        | undefined;
      if (body.linkedTransactionId) {
        const loanMeta = await resolveLoanOrNotFound(tx!, params.id, {
          forUpdate: false,
        });
        const txCheck = await tx!.client.query<{
          id: string;
          posting_kind: string;
          status: "posted" | "voided";
          voided_at: Date | string | null;
          amount_minor: string;
          currency: string;
          base_amount_minor: string | null;
          base_currency: string | null;
          fx_snapshot_id: string | null;
        }>(
          `SELECT
             id,
             posting_kind,
             status,
             voided_at,
             amount_minor::text AS amount_minor,
             currency,
             base_amount_minor::text AS base_amount_minor,
             base_currency,
             fx_snapshot_id
           FROM public.transactions
           WHERE id = $1::uuid
             AND workspace_id = $2::uuid
             AND scope_id = $3::uuid
           LIMIT 1
           FOR SHARE`,
          [body.linkedTransactionId, loanMeta.workspace_id, loanMeta.scope_id],
        );
        linkedTxRow = txCheck.rows[0];
        if (!linkedTxRow) {
          throw new NotFoundError(
            "Linked transaction not found in loan scope",
            { code: "NOT_FOUND" },
          );
        }
      }

      const loan = await resolveLoanOrNotFound(tx!, params.id, {
        forUpdate: true,
      });
      if (loan.archived_at !== null) {
        throw new ConflictError("Cannot record payment on an archived loan", {
          code: "LOAN_ARCHIVED",
        });
      }
      const openingBalance = BigInt(loan.current_balance_minor);
      if (loan.closed_at !== null || openingBalance <= 0n) {
        throw new ConflictError("Loan is already closed", {
          code: "LOAN_ALREADY_CLOSED",
        });
      }

      const paidOn = assertIsoDay(body.paidOn);
      const notes = assertCleanOptionalText(body.notes, "notes") ?? null;
      const monthlyRate = annualBpsToMonthlyRatio(loan.annual_rate_bps);
      const scheduledPayment = BigInt(loan.scheduled_payment_minor);
      const step = computeSingleInstallment({
        openingBalance,
        monthlyRate,
        scheduledPayment,
        remainingMonths: loan.remaining_months,
        ...(body.extraMinor !== undefined
          ? { extraRequested: BigInt(body.extraMinor) }
          : {}),
        ...(body.paymentMinor !== undefined
          ? { paymentOverride: BigInt(body.paymentMinor) }
          : {}),
        ...(body.extraOnly !== undefined ? { extraOnly: body.extraOnly } : {}),
      });

      if (step.payment <= 0n) {
        throw new ValidationError(
          "Installment total payment must be strictly positive",
          { code: "INVALID_PAYMENT" },
        );
      }

      if (body.linkedTransactionId && linkedTxRow) {
        if (
          linkedTxRow.status !== "posted" ||
          linkedTxRow.voided_at !== null
        ) {
          throw new ConflictError(
            "Cannot link a voided or non-posted transaction to a loan installment",
            { code: "TRANSACTION_VOIDED" },
          );
        }
        if (linkedTxRow.posting_kind !== "ordinary") {
          throw new ValidationError(
            "Balance adjustment transactions cannot be linked to loan installments",
            { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
          );
        }
        const txAmountMinor = assertPgBigInt(
          BigInt(linkedTxRow.amount_minor),
          "transactions.amount_minor",
        );
        if (txAmountMinor >= 0n) {
          throw new ValidationError(
            "Linked installment transaction must be a negative outflow",
            { code: "INVALID_INSTALLMENT_TRANSACTION" },
          );
        }
        const absTxMinor = -txAmountMinor;
        const txCurrency = normalizeCurrency(linkedTxRow.currency);
        const loanCurrency = normalizeCurrency(loan.currency);
        if (txCurrency === loanCurrency) {
          if (absTxMinor !== step.payment) {
            throw new ValidationError(
              `Linked transaction amount (${absTxMinor.toString(10)}) must match installment total payment (${step.payment.toString(10)})`,
              {
                code: "INSTALLMENT_AMOUNT_MISMATCH",
                details: {
                  transactionMinor: absTxMinor.toString(10),
                  installmentTotalMinor: step.payment.toString(10),
                },
              },
            );
          }
        } else {
          if (!linkedTxRow.fx_snapshot_id) {
            throw new ValidationError(
              `Linked transaction currency (${txCurrency}) does not match loan currency (${loanCurrency}) without a matching frozen FX snapshot`,
              {
                code: "INSTALLMENT_CURRENCY_MISMATCH",
                details: { txCurrency, loanCurrency },
              },
            );
          }
          const snapRes = await tx!.client.query<{
            from_currency: string;
            to_currency: string;
            rate_n: string;
            rate_d: string;
            effective_day: string;
            source: string;
            basis: string;
          }>(
            `SELECT
               from_currency,
               to_currency,
               rate_n::text AS rate_n,
               rate_d::text AS rate_d,
               to_char(effective_day, 'YYYY-MM-DD') AS effective_day,
               source,
               basis
             FROM public.fx_snapshots
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid
             LIMIT 1`,
            [loan.workspace_id, loan.scope_id, linkedTxRow.fx_snapshot_id],
          );
          const snap = snapRes.rows[0];
          if (!snap) {
            throw new ValidationError(
              `Linked transaction currency (${txCurrency}) does not match loan currency (${loanCurrency})`,
              {
                code: "INSTALLMENT_CURRENCY_MISMATCH",
                details: { txCurrency, loanCurrency },
              },
            );
          }
          const snapFrom = normalizeCurrency(snap.from_currency);
          const snapTo = normalizeCurrency(snap.to_currency);
          const basis: Quote["basis"] =
            snap.basis === "raw" ||
            snap.basis === "adjusted" ||
            snap.basis === "fixing"
              ? snap.basis
              : "fixing";
          let convertedTxMinor: bigint | null = null;
          if (snapFrom === txCurrency && snapTo === loanCurrency) {
            if (
              linkedTxRow.base_currency !== null &&
              normalizeCurrency(linkedTxRow.base_currency) === loanCurrency &&
              linkedTxRow.base_amount_minor !== null
            ) {
              const rawBase = BigInt(linkedTxRow.base_amount_minor);
              convertedTxMinor = rawBase < 0n ? -rawBase : rawBase;
            } else {
              convertedTxMinor = convertMoney(
                { minor: absTxMinor, currency: txCurrency },
                {
                  instrument: `${txCurrency}/${loanCurrency}`,
                  currency: loanCurrency,
                  value: reducePositiveRatio(
                    BigInt(snap.rate_n),
                    BigInt(snap.rate_d),
                  ),
                  at: `${snap.effective_day}T00:00:00.000Z`,
                  source: snap.source,
                  basis,
                },
              ).minor;
            }
          } else if (snapFrom === loanCurrency && snapTo === txCurrency) {
            convertedTxMinor = convertMoney(
              { minor: absTxMinor, currency: txCurrency },
              {
                instrument: `${txCurrency}/${loanCurrency}`,
                currency: loanCurrency,
                value: reducePositiveRatio(
                  BigInt(snap.rate_d),
                  BigInt(snap.rate_n),
                ),
                at: `${snap.effective_day}T00:00:00.000Z`,
                source: snap.source,
                basis,
              },
            ).minor;
          } else {
            throw new ValidationError(
              `Linked transaction currency (${txCurrency}) does not match loan currency (${loanCurrency})`,
              {
                code: "INSTALLMENT_CURRENCY_MISMATCH",
                details: { txCurrency, loanCurrency },
              },
            );
          }

          if (convertedTxMinor !== step.payment) {
            throw new ValidationError(
              `Converted linked transaction amount (${convertedTxMinor.toString(10)} ${loanCurrency}) must match installment total payment (${step.payment.toString(10)} ${loanCurrency})`,
              {
                code: "INSTALLMENT_AMOUNT_MISMATCH",
                details: {
                  convertedMinor: convertedTxMinor.toString(10),
                  installmentTotalMinor: step.payment.toString(10),
                },
              },
            );
          }
        }

        const dupRes = await tx!.client.query<{ id: string }>(
          `SELECT id
           FROM public.installments
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND linked_transaction_id = $3::uuid
           LIMIT 1`,
          [loan.workspace_id, loan.scope_id, body.linkedTransactionId],
        );
        if (dupRes.rows.length > 0) {
          throw new ConflictError(
            "Transaction is already linked to a loan installment",
            { code: "INSTALLMENT_DUPLICATE_TRANSACTION" },
          );
        }

        const acpConflictRes = await tx!.client.query<{ asset_id: string }>(
          `SELECT asset_id
           FROM public.asset_cost_parts
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND transaction_id = $3::uuid
             AND asset_id IS DISTINCT FROM $4::uuid
           LIMIT 1`,
          [
            loan.workspace_id,
            loan.scope_id,
            body.linkedTransactionId,
            loan.property_id,
          ],
        );
        if (acpConflictRes.rows.length > 0) {
          throw new ConflictError(
            "Linked transaction carries asset cost allocations for a different asset than this loan",
            {
              code: "INSTALLMENT_ASSET_CONFLICT",
              details: {
                transactionId: body.linkedTransactionId,
                allocatedAssetId: acpConflictRes.rows[0]!.asset_id,
                loanPropertyId: loan.property_id,
              },
            },
          );
        }
      }

      const nowIso = now();
      const nextBalance = step.outstanding;
      const isClosed = nextBalance === 0n;
      const nextRemainingMonths = isClosed
        ? 0
        : body.extraOnly
          ? Math.max(1, loan.remaining_months)
          : Math.max(1, loan.remaining_months - 1);

      let nextScheduledPayment = scheduledPayment;
      if (
        !isClosed &&
        loan.prepayment_mode === "reduce" &&
        (step.extra > 0n || body.paymentMinor !== undefined)
      ) {
        nextScheduledPayment = ensureAmortizingScheduledPayment(
          nextBalance,
          monthlyRate,
          nextRemainingMonths,
        );
      }

      const insRes = await tx!.client.query<InstallmentDbRow>(
        `INSERT INTO public.installments (
           workspace_id, scope_id, owner_user_id, visibility,
           loan_id, paid_on, opening_balance_minor,
           principal_minor, interest_minor, extra_minor, total_minor,
           outstanding_minor, annual_rate_bps, linked_transaction_id,
           notes, created_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::uuid, $6::date, $7::bigint,
           $8::bigint, $9::bigint, $10::bigint, $11::bigint,
           $12::bigint, $13::integer, $14::uuid,
           $15::text, $16::timestamptz
         )
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   loan_id, paid_on::text AS paid_on,
                   opening_balance_minor::text AS opening_balance_minor,
                   principal_minor::text AS principal_minor,
                   interest_minor::text AS interest_minor,
                   extra_minor::text AS extra_minor,
                   total_minor::text AS total_minor,
                   outstanding_minor::text AS outstanding_minor,
                   annual_rate_bps, linked_transaction_id, notes, created_at,
                   revision::text AS revision`,
        [
          loan.workspace_id,
          loan.scope_id,
          loan.owner_user_id,
          loan.visibility,
          loan.id,
          paidOn,
          openingBalance.toString(10),
          step.principal.toString(10),
          step.interest.toString(10),
          step.extra.toString(10),
          step.payment.toString(10),
          nextBalance.toString(10),
          loan.annual_rate_bps,
          body.linkedTransactionId ?? null,
          notes,
          nowIso,
        ],
      );
      const installmentRow = insRes.rows[0]!;

      const updLoanRes = await tx!.client.query<LoanDbRow>(
        `UPDATE public.loans
         SET current_balance_minor = $2::bigint,
             remaining_months = $3::integer,
             scheduled_payment_minor = $4::bigint,
             closed_at = $5::timestamptz,
             updated_at = $6::timestamptz,
             revision = revision + 1
         WHERE id = $1::uuid
           AND workspace_id = app_rls.ctx_workspace_id()
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   property_id, name, lender, loan_kind, currency,
                   principal_minor::text AS principal_minor,
                   current_balance_minor::text AS current_balance_minor,
                   annual_rate_bps, term_months, remaining_months,
                   prepayment_mode,
                   scheduled_payment_minor::text AS scheduled_payment_minor,
                   started_on::text AS started_on,
                   notes, closed_at, archived_at, created_at, updated_at,
                   revision::text AS revision`,
        [
          loan.id,
          nextBalance.toString(10),
          nextRemainingMonths,
          nextScheduledPayment.toString(10),
          isClosed ? nowIso : null,
          nowIso,
        ],
      );
      const updatedLoan = updLoanRes.rows[0]!;

      // Close matching planned loan flow_occurrence when a regular installment is recorded
      // (both linked and unlinked, including a final payment closing the loan).
      // Extra-only prepayments (principal === 0 && interest === 0 && extra > 0) do NOT
      // automatically settle regular scheduled occurrences unless they pay off the loan.
      const paidRegularBefore = Math.max(
        0,
        loan.term_months - loan.remaining_months,
      );
      const nominalDueOn = addMonthsToIsoDay(
        assertIsoDay(String(loan.started_on).slice(0, 10)),
        paidRegularBefore + 1,
      );
      const isExtraOnlyPrepayment =
        Boolean(body.extraOnly) ||
        (step.principal === 0n && step.interest === 0n && step.extra > 0n);

      let settledDueOn: Day | null = null;
      if (!isExtraOnlyPrepayment) {
        const matchOccRes = await tx!.client.query<{
          id: string;
          due_on: string;
        }>(
          `SELECT id, to_char(due_on, 'YYYY-MM-DD') AS due_on
           FROM public.flow_occurrences
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND loan_id = $3::uuid
             AND state = 'planned'
             AND (due_on = $4::date OR due_on = $5::date)
           ORDER BY CASE WHEN due_on = $4::date THEN 0 ELSE 1 END ASC, due_on ASC, id ASC
           LIMIT 1
           FOR UPDATE`,
          [
            updatedLoan.workspace_id,
            updatedLoan.scope_id,
            updatedLoan.id,
            paidOn,
            nominalDueOn,
          ],
        );
        const matchedOcc = matchOccRes.rows[0];
        if (matchedOcc) {
          settledDueOn = assertIsoDay(matchedOcc.due_on);
          await tx!.client.query(
            `UPDATE public.flow_occurrences
             SET state = 'paid',
                 transaction_id = COALESCE($4::uuid, transaction_id),
                 updated_at = $5::timestamptz,
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid`,
            [
              updatedLoan.workspace_id,
              updatedLoan.scope_id,
              matchedOcc.id,
              body.linkedTransactionId ?? null,
              nowIso,
            ],
          );
        }
      }

      if (isClosed) {
        const cancelAfterDueOn: Day = settledDueOn ?? paidOn;
        await tx!.client.query(
          `UPDATE public.flow_occurrences
           SET state = 'cancelled',
               updated_at = $5::timestamptz,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND loan_id = $3::uuid
             AND scheduled_flow_id IS NULL
             AND subscription_id IS NULL
             AND transaction_id IS NULL
             AND state = 'planned'
             AND due_on > $4::date`,
          [
            updatedLoan.workspace_id,
            updatedLoan.scope_id,
            updatedLoan.id,
            cancelAfterDueOn,
            nowIso,
          ],
        );
      }

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.LOAN_INSTALLMENT_RECORD,
          result: "success",
          scope: {
            workspace_id: updatedLoan.workspace_id,
            scope_id: updatedLoan.scope_id,
            owner_user_id: updatedLoan.owner_user_id,
            visibility: updatedLoan.visibility,
          },
        },
      );

      const mapped = await loadLoanDto({ tx: tx!, row: updatedLoan, fx });
      return {
        statusCode: 201,
        body: {
          installment: mapInstallmentRow(
            installmentRow,
            normalizeCurrency(updatedLoan.currency),
          ),
          loan: mapped.dto,
        },
      };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    SimulateDebtPayoffBodyDto,
    SimulateDebtPayoffResponseDto
  >(app, {
    method: "POST",
    path: "/assets/debt-payoff/simulate",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    idempotent: false,
    summary:
      "Run read-only avalanche vs snowball debt payoff simulation across active visible loans",
    tags: ["investments"],
    bodySchema: SimulateDebtPayoffBodySchema,
    responseSchema: SimulateDebtPayoffResponseSchema,
    handler: async ({ body, withScope: runScoped }) => {
      const view = parseViewParam(body.view ?? "all");
      const extraMonthlyMinor = assertPgBigInt(
        BigInt(body.extraMonthlyMinor),
        "extraMonthlyMinor",
      );

      const fx = await resolveAssetsFxContextOutsideLocks({
        runScoped,
        options,
        viewScopesOnly: view,
      });

      const loanRows = await runScoped(async (tx) => {
        const scopeIds = await visibleScopes(tx, view);
        if (scopeIds.length === 0) {
          if (body.loanIds && body.loanIds.length > 0) {
            throw new NotFoundError("Loan not found in active scope", {
              code: "NOT_FOUND",
            });
          }
          return [] as LoanDbRow[];
        }
        const res = await tx.client.query<LoanDbRow>(
          `${LOAN_SELECT_SQL}
           WHERE scope_id = ANY($1::uuid[])
             AND archived_at IS NULL
           ORDER BY created_at ASC, id ASC`,
          [scopeIds],
        );
        if (body.loanIds && body.loanIds.length > 0) {
          const visibleIds = new Set(res.rows.map((r) => r.id));
          for (const requestedId of body.loanIds) {
            if (!visibleIds.has(requestedId)) {
              throw new NotFoundError("Loan not found in active scope", {
                code: "NOT_FOUND",
              });
            }
          }
        }
        return res.rows;
      });

      const mappedLoans: MappedLoanResult[] = loanRows.map((loanRow) => {
        const ccy = normalizeCurrency(loanRow.currency);
        return mapLoanRow({
          row: loanRow,
          actualRows: [],
          baseCurrency: fx.baseCurrency,
          fxQuote: ccy === fx.baseCurrency ? null : fx.quotes.get(ccy) ?? null,
        });
      });

      const comparison = buildDebtPayoffComparisonDto({
        mappedLoans,
        baseCurrency: fx.baseCurrency,
        asOf: fx.asOf,
        extraMonthlyMinor,
        ...(body.loanIds ? { filterLoanIds: new Set(body.loanIds) } : {}),
      });

      return {
        statusCode: 200,
        body: { comparison },
      };
    },
  });
}
