import {
  type AcceptOkiForecastBodyDto,
  AcceptOkiForecastBodySchema,
  type AcceptOkiForecastResponseDto,
  AcceptOkiForecastResponseSchema,
  type CreateOkiAccountConfigDto,
  type CreateOkiCashEventBodyDto,
  CreateOkiCashEventBodySchema,
  type CreateOkiCashEventResponseDto,
  CreateOkiCashEventResponseSchema,
  type CreateOkiStatementBodyDto,
  CreateOkiStatementBodySchema,
  type CreateOkiStatementResponseDto,
  CreateOkiStatementResponseSchema,
  type FlowOccurrenceRecordDto,
  type GetOkiAccountQueryDto,
  GetOkiAccountQuerySchema,
  type GetOkiAccountResponseDto,
  GetOkiAccountResponseSchema,
  type GetOkiDaysQueryDto,
  GetOkiDaysQuerySchema,
  type GetOkiDaysResponseDto,
  GetOkiDaysResponseSchema,
  type GetOkiSettlementTransactionsQueryDto,
  GetOkiSettlementTransactionsQuerySchema,
  type GetOkiSettlementTransactionsResponseDto,
  GetOkiSettlementTransactionsResponseSchema,
  type GetOkiStatementResponseDto,
  GetOkiStatementResponseSchema,
  type GetOkiYearSummaryQueryDto,
  GetOkiYearSummaryQuerySchema,
  type GetOkiYearSummaryResponseDto,
  GetOkiYearSummaryResponseSchema,
  type ListOkiAccountsQueryDto,
  ListOkiAccountsQuerySchema,
  type ListOkiAccountsResponseDto,
  ListOkiAccountsResponseSchema,
  type OkiAccountDetailDto,
  type OkiAccountSummaryDto,
  type OkiClassificationDto,
  type OkiClassificationValuationSpecDto,
  type OkiEffectiveTargetClassificationDto,
  type OkiForeignDividendEventDto,
  type OkiGroupAmountsDto,
  type OkiAccountIdParamsDto,
  OkiAccountIdParamsSchema,
  type OkiInstrumentValuationSpecInputDto,
  type OkiResultDto,
  type OkiSettlementTransactionCandidateDto,
  type OkiStatementDto,
  type OkiStatementIdParamsDto,
  OkiStatementIdParamsSchema,
  type OkiSummaryStatusDto,
  type OkiWorkspaceMemberOptionDto,
  type OkiYearAccountBreakdownDto,
  type OkiYearParamsDto,
  OkiYearParamsSchema,
  type PutOkiClassificationBodyDto,
  PutOkiClassificationBodySchema,
  type PutOkiClassificationResponseDto,
  PutOkiClassificationResponseSchema,
  type UpdateOkiAccountBodyDto,
  UpdateOkiAccountBodySchema,
  type UpdateOkiAccountResponseDto,
  UpdateOkiAccountResponseSchema,
} from "@tresorium/contracts";
import {
  addDaysIsoDay,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  type CalculationReport,
  type CalculationReportSource,
  ConflictError,
  type Ctx,
  type Day,
  enabled,
  enumerateCalendarDays,
  ForbiddenError,
  type Id,
  type InstrumentKind,
  type Instant,
  isAllowedOkiCashKindGroup,
  isOkiAccountForm,
  isOkiCashKind,
  isOkiGroup,
  isOkiStatementKind,
  isRole,
  isUuid,
  normalizeCurrency,
  NotFoundError,
  type OkiAccount,
  type OkiAccountForm,
  type OkiAverageResult,
  type OkiCashKind,
  type OkiDay,
  type OkiEvidence,
  type OkiGroup,
  type OkiResult,
  type OkiRules,
  type OkiStatementKind,
  type OkiSummary,
  type OkiTotals,
  type PortfolioRecord,
  type Role,
  roundRatio,
  type Scope,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import {
  evaluateOkiClassification,
  inclusiveDatesToOkiPeriod,
  isArt26LegalBasis,
  okiAverage,
  okiRules,
  okiTax,
} from "@tresorium/country-packs/pl/oki";
import { assertScope, type Tx } from "@tresorium/db";
import type { FixOptions } from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import type { AuditDb } from "./audit.js";
import {
  isValuationRunStaleInTx,
  recalculateScopeWealthFromDay,
  recalculateScopeWealthFromDays,
} from "./backfill.js";
import { readMacroSeriesFromDb } from "./macro.js";
import { mapFlowOccurrenceRecordDto } from "./occurrences.js";
import {
  createOkiCashEventInTx,
  type PrefetchedOkiEventFx,
  readOkiDays,
  readOkiDaysWithDetailsInTx,
  readOkiMovements,
  resolveActiveRunForPortfolio,
  resolveOkiEventTaxFxOutsideTx,
} from "./okiDays.js";
import {
  assertInvestmentsModuleEnabled,
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import { registerV1Route } from "./routes.js";
import {
  parseViewParam,
  readActiveMembershipEpoch,
  visibleScopes,
} from "./visibility.js";

/**
 * Default neutral public product labels pending legal clearance of Art. 20 & 31
 * of the Polish OKI Act (Dz.U. 2026 poz. 1098).
 */
export const PL_ASSET_VALUE_TAX_PUBLIC_LABELS = Object.freeze({
  pl: "Podatek od wartości aktywów",
  en: "Asset value tax",
} as const);

export const OKI_SUMMARY_VERSION = "1.0.0" as const;

const OKI_AUDIT_ACTIONS = {
  ACCOUNT_UPDATE: "oki.account_update",
  CLASSIFICATION_UPSERT: "oki.classification_upsert",
  CASH_EVENT_CREATE: "oki.cash_event_create",
  STATEMENT_CREATE: "oki.statement_create",
  FORECAST_ACCEPT: "oki.forecast_accept",
} as const;

export interface RegisterOkiRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

export interface OkiAccountRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly portfolioId: Id;
  readonly taxpayerUserId: Id;
  readonly taxpayerConfirmed: boolean;
  readonly institutionName: string;
  readonly accountForm: OkiAccountForm;
  readonly openedOn: Day;
  readonly closedOn: Day | null;
  readonly fundException: boolean;
  readonly fundExceptionBasis: string | null;
  readonly fundExceptionSource: string | null;
  readonly notes: string | null;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly revision: bigint;
}

interface OkiAccountDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly portfolio_id: string;
  readonly taxpayer_user_id: string;
  readonly taxpayer_confirmed: boolean;
  readonly institution_name: string;
  readonly account_form: OkiAccountForm;
  readonly opened_on: string;
  readonly closed_on: string | null;
  readonly fund_exception: boolean;
  readonly fund_exception_basis: string | null;
  readonly fund_exception_source: string | null;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface OkiAccountWithPortfolioDbRow extends OkiAccountDbRow {
  readonly portfolio_name: string;
  readonly portfolio_currency: string;
  readonly portfolio_archived_at: Date | string | null;
}

interface OkiClassificationDbRow {
  readonly id: string;
  readonly oki_account_id: string;
  readonly instrument_id: string | null;
  readonly instrument_symbol: string | null;
  readonly instrument_kind: InstrumentKind | null;
  readonly bond_position_id: string | null;
  readonly bond_series: string | null;
  readonly cash_kind: OkiCashKind | null;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly oki_group: OkiGroup;
  readonly legal_article: string | null;
  readonly source: string;
  readonly confirmed: boolean;
  readonly valuation_basis: "issue_price" | "linear_discount" | null;
  readonly issue_price_minor: string | null;
  readonly nominal_minor: string | null;
  readonly issue_on: string | null;
  readonly maturity_on: string | null;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

function toIsoInstant(value: Date | string): Instant {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError("Invalid timestamp", { code: "INVALID_INSTANT" });
  }
  return parsed.toISOString();
}

function mapOkiAccountRow(row: OkiAccountDbRow): OkiAccountRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    portfolioId: row.portfolio_id,
    taxpayerUserId: row.taxpayer_user_id,
    taxpayerConfirmed: Boolean(row.taxpayer_confirmed),
    institutionName: row.institution_name,
    accountForm: row.account_form,
    openedOn: assertIsoDay(String(row.opened_on).slice(0, 10)),
    closedOn: row.closed_on
      ? assertIsoDay(String(row.closed_on).slice(0, 10))
      : null,
    fundException: Boolean(row.fund_exception),
    fundExceptionBasis: row.fund_exception_basis,
    fundExceptionSource: row.fund_exception_source,
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision),
  };
}

export function mapOkiAccountSummaryDto(
  rec: OkiAccountRecord,
): OkiAccountSummaryDto {
  return {
    id: rec.id,
    portfolioId: rec.portfolioId,
    taxpayerId: rec.taxpayerUserId,
    taxpayerConfirmed: rec.taxpayerConfirmed,
    institutionName: rec.institutionName,
    accountForm: rec.accountForm,
    openedOn: rec.openedOn,
    closedOn: rec.closedOn,
    fundException: rec.fundException,
    fundExceptionBasis: rec.fundExceptionBasis,
    fundExceptionSource: rec.fundExceptionSource,
    notes: rec.notes,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    revision: rec.revision.toString(10),
  };
}

export function toOkiAccountDomain(rec: OkiAccountRecord): OkiAccount {
  return {
    portfolioId: rec.portfolioId,
    taxpayerId: rec.taxpayerUserId,
    opened: rec.openedOn,
    closed: rec.closedOn,
    fundException: rec.fundException,
  };
}

function mapValuationSpecDto(
  row: OkiClassificationDbRow,
): OkiClassificationValuationSpecDto | null {
  if (
    row.valuation_basis === "issue_price" &&
    row.issue_price_minor !== null &&
    row.issue_on !== null
  ) {
    return {
      basis: "issue_price",
      issuePriceMinor: BigInt(row.issue_price_minor).toString(10),
      issueOn: assertIsoDay(String(row.issue_on).slice(0, 10)),
    };
  }
  if (
    row.valuation_basis === "linear_discount" &&
    row.issue_price_minor !== null &&
    row.nominal_minor !== null &&
    row.issue_on !== null &&
    row.maturity_on !== null
  ) {
    return {
      basis: "linear_discount",
      issuePriceMinor: BigInt(row.issue_price_minor).toString(10),
      nominalMinor: BigInt(row.nominal_minor).toString(10),
      issueOn: assertIsoDay(String(row.issue_on).slice(0, 10)),
      maturityOn: assertIsoDay(String(row.maturity_on).slice(0, 10)),
    };
  }
  return null;
}

function normalizeValuationSpecInput(
  spec: OkiInstrumentValuationSpecInputDto | null | undefined,
  instrumentId: Id | null,
): {
  readonly valuationBasis: "issue_price" | "linear_discount" | null;
  readonly issuePriceMinor: string | null;
  readonly nominalMinor: string | null;
  readonly issueOn: Day | null;
  readonly maturityOn: Day | null;
} {
  if (spec === undefined || spec === null) {
    return {
      valuationBasis: null,
      issuePriceMinor: null,
      nominalMinor: null,
      issueOn: null,
      maturityOn: null,
    };
  }
  if (instrumentId === null) {
    throw new ValidationError(
      "valuationSpec is only supported for instrument classifications",
      { code: "INVALID_OKI_VALUATION_SPEC" },
    );
  }
  const issuePriceMinor = assertPgBigInt(
    BigInt(spec.issuePriceMinor),
    "valuationSpec.issuePriceMinor",
  );
  if (issuePriceMinor <= 0n) {
    throw new ValidationError(
      "valuationSpec.issuePriceMinor must be strictly positive",
      { code: "INVALID_OKI_VALUATION_SPEC" },
    );
  }
  const issueOn = assertIsoDay(spec.issueOn);
  if (spec.basis === "issue_price") {
    return {
      valuationBasis: "issue_price",
      issuePriceMinor: issuePriceMinor.toString(10),
      nominalMinor: null,
      issueOn,
      maturityOn: null,
    };
  }
  const nominalMinor = assertPgBigInt(
    BigInt(spec.nominalMinor),
    "valuationSpec.nominalMinor",
  );
  if (nominalMinor <= 0n) {
    throw new ValidationError(
      "valuationSpec.nominalMinor must be strictly positive",
      { code: "INVALID_OKI_VALUATION_SPEC" },
    );
  }
  const maturityOn = assertIsoDay(spec.maturityOn);
  if (maturityOn <= issueOn) {
    throw new ValidationError(
      "valuationSpec.maturityOn must strictly follow valuationSpec.issueOn",
      { code: "INVALID_OKI_VALUATION_SPEC" },
    );
  }
  return {
    valuationBasis: "linear_discount",
    issuePriceMinor: issuePriceMinor.toString(10),
    nominalMinor: nominalMinor.toString(10),
    issueOn,
    maturityOn,
  };
}

function mapClassificationDto(
  row: OkiClassificationDbRow,
): OkiClassificationDto {
  return {
    id: row.id,
    okiAccountId: row.oki_account_id,
    instrumentId: row.instrument_id,
    instrumentSymbol: row.instrument_symbol,
    bondPositionId: row.bond_position_id,
    bondSeries: row.bond_series,
    cashKind: row.cash_kind,
    validFrom: assertIsoDay(String(row.valid_from).slice(0, 10)),
    validTo: row.valid_to
      ? assertIsoDay(String(row.valid_to).slice(0, 10))
      : null,
    okiGroup: row.oki_group,
    article: row.legal_article,
    source: row.source,
    confirmed: Boolean(row.confirmed),
    valuationSpec: mapValuationSpecDto(row),
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function classificationRowToEvidence(row: OkiClassificationDbRow): OkiEvidence {
  return {
    article: row.legal_article ?? "",
    valid: inclusiveDatesToOkiPeriod(
      assertIsoDay(String(row.valid_from).slice(0, 10)),
      row.valid_to ? assertIsoDay(String(row.valid_to).slice(0, 10)) : null,
    ),
    source: row.source,
    confirmed: Boolean(row.confirmed),
    group: row.oki_group,
  };
}

function scopeFromOkiAccount(rec: OkiAccountRecord): Scope {
  return {
    workspace_id: rec.workspaceId,
    scope_id: rec.scopeId,
    owner_user_id: rec.ownerUserId,
    visibility: rec.visibility,
  };
}

function normalizeOptionalTrimmed(
  value: string | null | undefined,
  field: string,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > maxLength) {
    throw new ValidationError(
      `${field} must be at most ${maxLength} characters`,
      { code: "VALIDATION_ERROR" },
    );
  }
  assertNoCardSecretsInText(trimmed, field);
  return trimmed;
}

/**
 * Verifies OKI runtime requirements inside `tx`:
 * - `investments_net_worth` enabled
 * - `country_packs` enabled
 * - workspace `country = 'PL'`
 */
export async function assertOkiEnabled(
  tx: Tx,
): Promise<{ readonly country: "PL"; readonly timezone: string }> {
  await assertInvestmentsModuleEnabled(tx);
  const packsEnabled = await enabled(tx, "country_packs");
  if (!packsEnabled) {
    throw new ForbiddenError(
      "Module 'country_packs' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
  const wsRes = await tx.client.query<{ country: string; timezone: string }>(
    `SELECT country, timezone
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
  if (country !== "PL") {
    throw new ValidationError(
      `Polish OKI accounts are only supported for country='PL', received '${country}'`,
      { code: "UNSUPPORTED_OKI_COUNTRY" },
    );
  }
  return { country: "PL", timezone: ws.timezone };
}

/**
 * Creates the 1:1 `public.oki_accounts` row inside the EXACT same transaction
 * as `createPortfolio(tx, ctx, ...)`, enforcing active workspace membership,
 * private-scope owner binding, explicit shared-scope taxpayer confirmation,
 * and art. 23 ust. 5 fund exception evidence.
 */
export async function createOkiAccountInTx(
  tx: Tx,
  ctx: Ctx,
  portfolio: PortfolioRecord,
  config: CreateOkiAccountConfigDto,
): Promise<OkiAccountRecord> {
  await assertOkiEnabled(tx);

  if (portfolio.taxWrapper !== "oki") {
    throw new ValidationError(
      "OKI account configuration requires portfolio taxWrapper='oki'",
      { code: "OKI_CONFIG_FORBIDDEN" },
    );
  }
  if (portfolio.settlementAccountId !== null) {
    const sharedSettlementRes = await tx.client.query<{ id: Id }>(
      `SELECT id
       FROM public.portfolios
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND tax_wrapper = 'oki'
         AND settlement_account_id = $3::uuid
         AND id <> $4::uuid
       LIMIT 1`,
      [
        portfolio.workspaceId,
        portfolio.scopeId,
        portfolio.settlementAccountId,
        portfolio.id,
      ],
    );
    if (sharedSettlementRes.rows[0]) {
      throw new ConflictError(
        "This settlement account is already bound to another OKI portfolio in this scope",
        {
          code: "OKI_SETTLEMENT_ACCOUNT_SHARED",
          details: {
            settlementAccountId: portfolio.settlementAccountId,
            existingPortfolioId: sharedSettlementRes.rows[0].id,
          },
        },
      );
    }
  }
  if (!isUuid(config.taxpayerId)) {
    throw new ValidationError("Valid taxpayerId UUID is required for OKI", {
      code: "OKI_TAXPAYER_REQUIRED",
    });
  }

  // Verify taxpayer is an ACTIVE member of this workspace -> foreign/revoked returns 404
  const memberRes = await tx.client.query<{ user_id: string }>(
    `SELECT user_id
     FROM public.memberships
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND user_id = $1::uuid
       AND status = 'active'
     LIMIT 1`,
    [config.taxpayerId],
  );
  if (memberRes.rows.length === 0) {
    throw new NotFoundError(
      "Taxpayer is not an active member of this workspace",
      { code: "TAXPAYER_NOT_FOUND" },
    );
  }

  let taxpayerConfirmed = Boolean(config.taxpayerConfirmed);
  if (portfolio.visibility === "private") {
    if (config.taxpayerId !== portfolio.ownerUserId) {
      throw new ValidationError(
        "Private OKI portfolio taxpayer must match the private scope owner",
        { code: "PRIVATE_OKI_TAXPAYER_MUST_BE_OWNER" },
      );
    }
    taxpayerConfirmed = true;
  } else {
    // Shared scope MUST NEVER fall back to owner_user_id without explicit assignment + confirmation
    if (config.taxpayerConfirmed !== true) {
      throw new ValidationError(
        "Shared OKI portfolio requires explicit taxpayer assignment and confirmation",
        { code: "OKI_TAXPAYER_CONFIRMATION_REQUIRED" },
      );
    }
  }

  const institutionName = config.institutionName.trim();
  if (institutionName.length === 0 || institutionName.length > 160) {
    throw new ValidationError(
      "OKI institutionName must be between 1 and 160 characters",
      { code: "INVALID_OKI_INSTITUTION" },
    );
  }
  assertNoCardSecretsInText(institutionName, "institutionName");

  if (!isOkiAccountForm(config.accountForm)) {
    throw new ValidationError(
      `Invalid OKI accountForm: '${String(config.accountForm)}'`,
      { code: "INVALID_OKI_FORM" },
    );
  }

  const openedOn = assertIsoDay(config.openedOn);
  const closedOn =
    config.closedOn !== undefined && config.closedOn !== null
      ? assertIsoDay(config.closedOn)
      : null;
  if (closedOn !== null && closedOn < openedOn) {
    throw new ValidationError("OKI closedOn cannot precede openedOn", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const fundException = Boolean(config.fundException);
  const fundExceptionBasis = normalizeOptionalTrimmed(
    config.fundExceptionBasis,
    "fundExceptionBasis",
    200,
  );
  const fundExceptionSource = normalizeOptionalTrimmed(
    config.fundExceptionSource,
    "fundExceptionSource",
    200,
  );
  if (fundException && config.accountForm !== "investment_fund") {
    throw new ValidationError(
      "Art. 23 ust. 5 fund exception is only permitted for accountForm='investment_fund'",
      { code: "INVALID_OKI_FUND_EXCEPTION" },
    );
  }
  if (fundException && (!fundExceptionBasis || !fundExceptionSource)) {
    throw new ValidationError(
      "Art. 23 ust. 5 fund exception requires both documented legal basis and source",
      { code: "OKI_FUND_EXCEPTION_EVIDENCE_REQUIRED" },
    );
  }
  const notes = normalizeOptionalTrimmed(config.notes, "notes", 500);

  const ins = await tx.client.query<OkiAccountDbRow>(
    `INSERT INTO public.oki_accounts (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       portfolio_id,
       taxpayer_user_id,
       taxpayer_confirmed,
       institution_name,
       account_form,
       opened_on,
       closed_on,
       fund_exception,
       fund_exception_basis,
       fund_exception_source,
       notes
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::uuid,
       $7::boolean,
       $8::text,
       $9::text,
       $10::date,
       $11::date,
       $12::boolean,
       $13::text,
       $14::text,
       $15::text
     )
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       portfolio_id, taxpayer_user_id, taxpayer_confirmed,
       institution_name, account_form,
       opened_on::text AS opened_on,
       closed_on::text AS closed_on,
       fund_exception, fund_exception_basis, fund_exception_source,
       notes, created_at, updated_at, revision::text AS revision`,
    [
      portfolio.workspaceId,
      portfolio.scopeId,
      portfolio.ownerUserId,
      portfolio.visibility,
      portfolio.id,
      config.taxpayerId,
      taxpayerConfirmed,
      institutionName,
      config.accountForm,
      openedOn,
      closedOn,
      fundException,
      fundExceptionBasis,
      fundExceptionSource,
      notes,
    ],
  );
  const created = mapOkiAccountRow(ins.rows[0]!);
  await recalculateScopeWealthFromDay(
    tx,
    ctx,
    scopeFromOkiAccount(created),
    created.openedOn,
  );
  return created;
}

/**
 * Batch-loads visible `oki_accounts` keyed by `portfolio_id`.
 */
export async function loadOkiAccountsByPortfolioIds(
  tx: Tx,
  portfolioIds: readonly Id[],
): Promise<Map<Id, OkiAccountRecord>> {
  const uniqueIds = [...new Set(portfolioIds)];
  const map = new Map<Id, OkiAccountRecord>();
  if (uniqueIds.length === 0) return map;

  const res = await tx.client.query<OkiAccountDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       portfolio_id, taxpayer_user_id, taxpayer_confirmed,
       institution_name, account_form,
       opened_on::text AS opened_on,
       closed_on::text AS closed_on,
       fund_exception, fund_exception_basis, fund_exception_source,
       notes, created_at, updated_at, revision::text AS revision
     FROM public.oki_accounts
     WHERE portfolio_id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  for (const row of res.rows) {
    const rec = mapOkiAccountRow(row);
    map.set(rec.portfolioId, rec);
  }
  return map;
}

async function loadOkiAccountByIdOrPortfolioId(
  tx: Tx,
  id: Id,
  options: { readonly forUpdate?: boolean } = {},
): Promise<OkiAccountWithPortfolioDbRow> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid OKI account id: expected UUID", {
      code: "INVALID_UUID",
    });
  }
  const lockClause = options.forUpdate ? " FOR UPDATE OF oa" : "";
  const res = await tx.client.query<OkiAccountWithPortfolioDbRow>(
    `SELECT
       oa.id, oa.workspace_id, oa.scope_id, oa.owner_user_id, oa.visibility,
       oa.portfolio_id, oa.taxpayer_user_id, oa.taxpayer_confirmed,
       oa.institution_name, oa.account_form,
       oa.opened_on::text AS opened_on,
       oa.closed_on::text AS closed_on,
       oa.fund_exception, oa.fund_exception_basis, oa.fund_exception_source,
       oa.notes, oa.created_at, oa.updated_at, oa.revision::text AS revision,
       p.name AS portfolio_name,
       p.currency AS portfolio_currency,
       p.archived_at AS portfolio_archived_at
     FROM public.oki_accounts AS oa
     JOIN public.portfolios AS p
       ON p.workspace_id = oa.workspace_id
      AND p.scope_id = oa.scope_id
      AND p.id = oa.portfolio_id
     WHERE oa.id = $1::uuid OR oa.portfolio_id = $1::uuid
     LIMIT 1${lockClause}`,
    [id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("OKI account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return row;
}

async function loadClassificationsForAccounts(
  tx: Tx,
  okiAccountIds: readonly Id[],
): Promise<Map<Id, OkiClassificationDbRow[]>> {
  const map = new Map<Id, OkiClassificationDbRow[]>();
  if (okiAccountIds.length === 0) return map;

  const res = await tx.client.query<OkiClassificationDbRow>(
    `SELECT
       oc.id,
       oc.oki_account_id,
       oc.instrument_id,
       i.symbol AS instrument_symbol,
       i.kind AS instrument_kind,
       oc.bond_position_id,
       bp.series AS bond_series,
       oc.cash_kind,
       oc.valid_from::text AS valid_from,
       oc.valid_to::text AS valid_to,
       oc.oki_group,
       oc.legal_article,
       oc.source,
       oc.confirmed,
       oc.valuation_basis,
       oc.issue_price_minor::text AS issue_price_minor,
       oc.nominal_minor::text AS nominal_minor,
       oc.issue_on::text AS issue_on,
       oc.maturity_on::text AS maturity_on,
       oc.notes,
       oc.created_at,
       oc.updated_at,
       oc.revision::text AS revision
     FROM public.oki_classifications AS oc
     LEFT JOIN public.instruments AS i
       ON i.id = oc.instrument_id
     LEFT JOIN public.bond_positions AS bp
       ON bp.workspace_id = oc.workspace_id
      AND bp.scope_id = oc.scope_id
      AND bp.id = oc.bond_position_id
     WHERE oc.oki_account_id = ANY($1::uuid[])
     ORDER BY oc.valid_from ASC, oc.created_at ASC, oc.id ASC`,
    [[...okiAccountIds]],
  );

  for (const row of res.rows) {
    const list = map.get(row.oki_account_id) ?? [];
    list.push(row);
    map.set(row.oki_account_id, list);
  }
  return map;
}

async function loadActiveTargetsByPortfolio(
  tx: Tx,
  portfolioIds: readonly Id[],
): Promise<{
  readonly instrumentsByPortfolio: Map<
    Id,
    Array<{
      readonly instrumentId: Id;
      readonly symbol: string;
      readonly kind: InstrumentKind;
    }>
  >;
  readonly bondsByPortfolio: Map<
    Id,
    Array<{ readonly bondPositionId: Id; readonly series: string }>
  >;
}> {
  const instrumentsByPortfolio = new Map<
    Id,
    Array<{
      readonly instrumentId: Id;
      readonly symbol: string;
      readonly kind: InstrumentKind;
    }>
  >();
  const bondsByPortfolio = new Map<
    Id,
    Array<{ readonly bondPositionId: Id; readonly series: string }>
  >();

  if (portfolioIds.length === 0) {
    return { instrumentsByPortfolio, bondsByPortfolio };
  }

  const instRes = await tx.client.query<{
    portfolio_id: string;
    instrument_id: string;
    symbol: string;
    kind: InstrumentKind;
  }>(
    `SELECT DISTINCT t.portfolio_id, t.instrument_id, i.symbol, i.kind
     FROM public.trades AS t
     JOIN public.instruments AS i ON i.id = t.instrument_id
     WHERE t.portfolio_id = ANY($1::uuid[])
       AND t.status = 'active'
       AND t.instrument_id IS NOT NULL
     ORDER BY i.symbol ASC, t.instrument_id ASC`,
    [[...portfolioIds]],
  );
  for (const row of instRes.rows) {
    const list = instrumentsByPortfolio.get(row.portfolio_id) ?? [];
    list.push({
      instrumentId: row.instrument_id,
      symbol: row.symbol,
      kind: row.kind,
    });
    instrumentsByPortfolio.set(row.portfolio_id, list);
  }

  const bondRes = await tx.client.query<{
    portfolio_id: string;
    id: string;
    series: string;
  }>(
    `SELECT portfolio_id, id, series
     FROM public.bond_positions
     WHERE portfolio_id = ANY($1::uuid[])
       AND archived_at IS NULL
     ORDER BY series ASC, id ASC`,
    [[...portfolioIds]],
  );
  for (const row of bondRes.rows) {
    const list = bondsByPortfolio.get(row.portfolio_id) ?? [];
    list.push({ bondPositionId: row.id, series: row.series });
    bondsByPortfolio.set(row.portfolio_id, list);
  }

  return { instrumentsByPortfolio, bondsByPortfolio };
}

function buildEffectiveTargets(
  asOf: Day,
  classifications: readonly OkiClassificationDbRow[],
  portfolioInstruments: readonly {
    readonly instrumentId: Id;
    readonly symbol: string;
    readonly kind: InstrumentKind;
  }[],
  portfolioBonds: readonly {
    readonly bondPositionId: Id;
    readonly series: string;
  }[],
): OkiEffectiveTargetClassificationDto[] {
  interface TargetBucket {
    readonly targetKey: string;
    readonly targetKind: "instrument" | "bond_position" | "cash";
    readonly instrumentId: Id | null;
    readonly instrumentSymbol: string | null;
    readonly instrumentKind: InstrumentKind | null;
    readonly bondPositionId: Id | null;
    readonly bondSeries: string | null;
    readonly cashKind: OkiCashKind | null;
    readonly rows: OkiClassificationDbRow[];
  }

  const buckets = new Map<string, TargetBucket>();

  for (const inst of portfolioInstruments) {
    const key = `instrument:${inst.instrumentId}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        targetKey: key,
        targetKind: "instrument",
        instrumentId: inst.instrumentId,
        instrumentSymbol: inst.symbol,
        instrumentKind: inst.kind,
        bondPositionId: null,
        bondSeries: null,
        cashKind: null,
        rows: [],
      });
    }
  }

  for (const bond of portfolioBonds) {
    const key = `bond_position:${bond.bondPositionId}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        targetKey: key,
        targetKind: "bond_position",
        instrumentId: null,
        instrumentSymbol: null,
        instrumentKind: null,
        bondPositionId: bond.bondPositionId,
        bondSeries: bond.series,
        cashKind: null,
        rows: [],
      });
    }
  }

  for (const row of classifications) {
    let key: string;
    let bucket: TargetBucket | undefined;
    if (row.instrument_id !== null) {
      key = `instrument:${row.instrument_id}`;
      bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          targetKey: key,
          targetKind: "instrument",
          instrumentId: row.instrument_id,
          instrumentSymbol: row.instrument_symbol,
          instrumentKind: row.instrument_kind,
          bondPositionId: null,
          bondSeries: null,
          cashKind: null,
          rows: [],
        };
        buckets.set(key, bucket);
      }
    } else if (row.bond_position_id !== null) {
      key = `bond_position:${row.bond_position_id}`;
      bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          targetKey: key,
          targetKind: "bond_position",
          instrumentId: null,
          instrumentSymbol: null,
          instrumentKind: null,
          bondPositionId: row.bond_position_id,
          bondSeries: row.bond_series,
          cashKind: null,
          rows: [],
        };
        buckets.set(key, bucket);
      }
    } else if (row.cash_kind !== null) {
      key = `cash:${row.cash_kind}`;
      bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          targetKey: key,
          targetKind: "cash",
          instrumentId: null,
          instrumentSymbol: null,
          instrumentKind: null,
          bondPositionId: null,
          bondSeries: null,
          cashKind: row.cash_kind,
          rows: [],
        };
        buckets.set(key, bucket);
      }
    } else {
      continue;
    }
    bucket.rows.push(row);
  }

  return [...buckets.values()]
    .sort((a, b) => a.targetKey.localeCompare(b.targetKey))
    .map((bucket) => {
      const evidence = bucket.rows.map(classificationRowToEvidence);
      const evaluation = evaluateOkiClassification(asOf, evidence, {
        cashKind: bucket.cashKind,
      });
      return {
        targetKey: bucket.targetKey,
        targetKind: bucket.targetKind,
        instrumentId: bucket.instrumentId,
        instrumentSymbol: bucket.instrumentSymbol,
        instrumentKind: bucket.instrumentKind,
        bondPositionId: bucket.bondPositionId,
        bondSeries: bucket.bondSeries,
        cashKind: bucket.cashKind,
        effectiveGroup: evaluation.group,
        conflict: evaluation.conflict,
        evidenceCount: bucket.rows.length,
      };
    });
}

function buildOkiAccountDetailDto(
  row: OkiAccountWithPortfolioDbRow,
  asOf: Day,
  classifications: readonly OkiClassificationDbRow[],
  portfolioInstruments: readonly {
    readonly instrumentId: Id;
    readonly symbol: string;
    readonly kind: InstrumentKind;
  }[],
  portfolioBonds: readonly {
    readonly bondPositionId: Id;
    readonly series: string;
  }[],
): OkiAccountDetailDto {
  const rec = mapOkiAccountRow(row);
  return {
    id: rec.id,
    workspaceId: rec.workspaceId,
    scopeId: rec.scopeId,
    ownerUserId: rec.ownerUserId,
    visibility: rec.visibility,
    portfolioId: rec.portfolioId,
    portfolioName: row.portfolio_name,
    portfolioCurrency: normalizeCurrency(row.portfolio_currency),
    portfolioArchivedAt: row.portfolio_archived_at
      ? toIsoInstant(row.portfolio_archived_at)
      : null,
    taxpayerId: rec.taxpayerUserId,
    taxpayerConfirmed: rec.taxpayerConfirmed,
    institutionName: rec.institutionName,
    accountForm: rec.accountForm,
    openedOn: rec.openedOn,
    closedOn: rec.closedOn,
    fundException: rec.fundException,
    fundExceptionBasis: rec.fundExceptionBasis,
    fundExceptionSource: rec.fundExceptionSource,
    notes: rec.notes,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    revision: rec.revision.toString(10),
    classifications: classifications.map(mapClassificationDto),
    effectiveTargets: buildEffectiveTargets(
      asOf,
      classifications,
      portfolioInstruments,
      portfolioBonds,
    ),
  };
}

// =============================================================================
// M3v2-16 · Annual OKI Summary, OKI-IN Reconciliation & May 31 Payment Forecast
// =============================================================================

export interface GetOkiSummaryOptions {
  readonly asOf?: Day;
  /**
   * Optional visibility scope filter for AI/MCP isolation (`mine` narrows to
   * caller private OKI accounts/dividends/statements only; `all` computes the
   * full taxpayer-wide summary; `ours` is strictly forbidden with 403).
   */
  readonly view?: View;
}

interface OkiStatementDbRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: "private";
  readonly institution_ref: string;
  readonly account_ref: string;
  readonly year: number;
  readonly version: number;
  readonly supersedes_id: Id | null;
  readonly statement_kind: OkiStatementKind;
  readonly mean_s: string;
  readonly mean_i: string;
  readonly mean_n: string;
  readonly source: string;
  readonly confirmed_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface OkiStatementRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: "private";
  readonly institutionRef: string;
  readonly accountRef: string;
  readonly year: number;
  readonly version: number;
  readonly supersedesId: Id | null;
  readonly statementKind: OkiStatementKind;
  readonly meanS: bigint;
  readonly meanI: bigint;
  readonly meanN: bigint;
  readonly source: string;
  readonly confirmedAt: Instant | null;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly revision: bigint;
}

interface OkiForeignDividendDbRow {
  readonly id: Id;
  readonly portfolio_id: Id;
  readonly institution_name: string;
  readonly instrument_symbol: string | null;
  readonly country: string;
  readonly pay_day: string;
  readonly gross_pln: string | null;
  readonly withheld_pln: string | null;
  readonly fx_pending: boolean;
}

function normalizeOkiRef(value: string): string {
  return value.trim().toLowerCase();
}

function mapOkiStatementRow(row: OkiStatementDbRow): OkiStatementRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: "private",
    institutionRef: row.institution_ref,
    accountRef: row.account_ref,
    year: Number(row.year),
    version: Number(row.version),
    supersedesId: row.supersedes_id,
    statementKind: row.statement_kind,
    meanS: assertPgBigInt(BigInt(row.mean_s), "oki_statements.mean_s"),
    meanI: assertPgBigInt(BigInt(row.mean_i), "oki_statements.mean_i"),
    meanN: assertPgBigInt(BigInt(row.mean_n), "oki_statements.mean_n"),
    source: row.source,
    confirmedAt: row.confirmed_at ? toIsoInstant(row.confirmed_at) : null,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision),
  };
}

function statementToOkiTotals(stmt: OkiStatementRecord): OkiTotals {
  return {
    savings: { n: stmt.meanS, d: 1n },
    investment: { n: stmt.meanI, d: 1n },
    non_exempt: { n: stmt.meanN, d: 1n },
  };
}

function totalsToGroupAmountsDto(totals: OkiTotals): OkiGroupAmountsDto {
  return {
    savingsMinor: roundRatio(totals.savings.n, totals.savings.d).toString(10),
    investmentMinor: roundRatio(totals.investment.n, totals.investment.d).toString(10),
    nonExemptMinor: roundRatio(totals.non_exempt.n, totals.non_exempt.d).toString(10),
  };
}

function mapOkiResultDto(res: OkiResult): OkiResultDto {
  return {
    usedSavingsMinor: res.usedSavings.toString(10),
    usedInvestmentMinor: res.usedInvestment.toString(10),
    baseMinor: res.base.toString(10),
    taxMinor: res.tax.toString(10),
  };
}

function assertValidOkiYear(year: number): number {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new ValidationError(`Invalid OKI tax year '${String(year)}'`, {
      code: "INVALID_YEAR",
      details: { year },
    });
  }
  return year;
}

async function resolveCallerPrivateScope(tx: Tx, ctx: Ctx): Promise<Scope> {
  const res = await tx.client.query<{
    workspace_id: Id;
    id: Id;
    owner_user_id: Id;
    visibility: "private";
  }>(
    `SELECT workspace_id, id, owner_user_id, visibility
     FROM public.scopes
     WHERE workspace_id = $1::uuid
       AND owner_user_id = $2::uuid
       AND visibility = 'private'
     LIMIT 1`,
    [ctx.workspace_id, ctx.user_id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Private scope not found for active user", {
      code: "NOT_FOUND",
    });
  }
  const scope: Scope = {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: "private",
  };
  await assertScope(tx, scope);
  return scope;
}

interface WorkspaceAccountEval {
  readonly record: OkiAccountRecord;
  readonly portfolioName: string;
  readonly isActiveInYear: boolean;
  readonly activeFrom: Day;
  readonly activeTo: Day;
  readonly partialYearWarning: boolean;
  readonly avgReport: CalculationReport<OkiAverageResult>;
  readonly observedSliceTotals: {
    readonly annual: OkiTotals;
    readonly held: OkiTotals;
  } | null;
  readonly todayValueMinor: bigint | null;
  readonly todayValueDay: Day | null;
  readonly todayGroups: {
    readonly savings: bigint;
    readonly investment: bigint;
    readonly nonExempt: bigint;
    readonly unclassified: bigint;
  } | null;
  readonly forecastTotals: OkiTotals | null;
  readonly forecastCarryFromDay: Day | null;
  readonly forecastPossible: boolean;
}

function buildTodayValuation(
  days: readonly OkiDay[],
  asOf: Day,
): {
  readonly todayValueMinor: bigint | null;
  readonly todayValueDay: Day | null;
  readonly todayGroups: {
    readonly savings: bigint;
    readonly investment: bigint;
    readonly nonExempt: bigint;
    readonly unclassified: bigint;
  } | null;
} {
  let latestDay: Day | null = null;
  for (const row of days) {
    if (row.day > asOf) continue;
    if (latestDay === null || row.day > latestDay) {
      latestDay = row.day;
    }
  }
  if (latestDay === null) {
    return { todayValueMinor: null, todayValueDay: null, todayGroups: null };
  }
  let savings = 0n;
  let investment = 0n;
  let nonExempt = 0n;
  let unclassified = 0n;
  let hasOutage = false;
  for (const row of days) {
    if (row.day !== latestDay) continue;
    if (row.minor === null || row.missing.length > 0) {
      hasOutage = true;
      continue;
    }
    if (row.group === "savings") savings += row.minor;
    else if (row.group === "investment") investment += row.minor;
    else if (row.group === "non_exempt") nonExempt += row.minor;
    else unclassified += row.minor;
  }
  return {
    todayValueMinor: hasOutage
      ? null
      : savings + investment + nonExempt + unclassified,
    todayValueDay: latestDay,
    todayGroups: { savings, investment, nonExempt, unclassified },
  };
}

function buildOngoingYearForwardForecast(params: {
  readonly account: OkiAccount;
  readonly year: number;
  readonly activeFrom: Day;
  readonly activeTo: Day;
  readonly asOf: Day;
  readonly days: readonly OkiDay[];
  readonly movements: readonly {
    readonly day: Day;
    readonly deposit: bigint;
    readonly withdrawal: bigint;
  }[];
  readonly movementMissing: readonly string[];
}): {
  readonly totals: OkiTotals | null;
  readonly carryFromDay: Day | null;
  readonly possible: boolean;
} {
  const {
    account,
    year,
    activeFrom,
    activeTo,
    asOf,
    days,
    movements,
    movementMissing,
  } = params;
  const yyyy = String(year).padStart(4, "0");
  const yearStart = `${yyyy}-01-01` as Day;
  const yearEnd = `${yyyy}-12-31` as Day;

  if (asOf < yearStart || asOf >= yearEnd) {
    return { totals: null, carryFromDay: null, possible: false };
  }
  if (activeFrom > activeTo || activeFrom > asOf || activeTo <= asOf) {
    return { totals: null, carryFromDay: null, possible: false };
  }

  // Historical movement FX gaps within [activeFrom..asOf] invalidate ongoing-year forecast
  if (!account.fundException && movementMissing.length > 0) {
    const hasHistoricalMovementGap = movementMissing.some((code) => {
      const match = /:(\d{4}-\d{2}-\d{2})$/.exec(code);
      if (!match) return true;
      const day = match[1] as Day;
      return day >= activeFrom && day <= asOf;
    });
    if (hasHistoricalMovementGap) {
      return { totals: null, carryFromDay: null, possible: false };
    }
  }

  // Strictly enforce anti-lookahead: ignore any days after `asOf`
  const observedToAsOf = days.filter(
    (d) => d.day >= activeFrom && d.day <= asOf,
  );
  if (observedToAsOf.length === 0) {
    return { totals: null, carryFromDay: null, possible: false };
  }

  let lastObservedDay: Day | null = null;
  const coveredObserved = new Set<Day>();
  for (const row of observedToAsOf) {
    if (row.minor === null || row.missing.length > 0 || row.group === "unclassified") {
      // Historical outage or unclassified asset -> never mask historical gaps
      return { totals: null, carryFromDay: null, possible: false };
    }
    coveredObserved.add(row.day);
    if (lastObservedDay === null || row.day > lastObservedDay) {
      lastObservedDay = row.day;
    }
  }
  if (lastObservedDay === null || lastObservedDay !== asOf) {
    // Missing historical valuations up through asOf -> never backfill historical days
    return { totals: null, carryFromDay: null, possible: false };
  }

  // Verify every historical active day [activeFrom..asOf] is covered (never fill backward/internal/trailing historical gaps!)
  for (const d of enumerateCalendarDays(activeFrom, asOf)) {
    if (!coveredObserved.has(d)) {
      return { totals: null, carryFromDay: null, possible: false };
    }
  }

  const lastDayRows = observedToAsOf.filter((r) => r.day === asOf);
  if (lastDayRows.length === 0) {
    return { totals: null, carryFromDay: null, possible: false };
  }

  // Carry the latest observed valuation forward STRICTLY for future calendar days (asOf + 1 .. activeTo)
  const futureStart = addDaysIsoDay(asOf, 1);
  const futureDays = enumerateCalendarDays(futureStart, activeTo);
  const projectedDays: OkiDay[] = [...observedToAsOf];
  for (const futureDay of futureDays) {
    for (const template of lastDayRows) {
      projectedDays.push({
        portfolioId: template.portfolioId,
        day: futureDay,
        group: template.group,
        minor: template.minor,
        sourceDay: asOf,
        missing: [],
      });
    }
  }

  const observedMovements = movements.filter((m) => m.day <= asOf);
  const projectedReport = okiAverage(
    account,
    year,
    projectedDays,
    observedMovements,
  );
  if (!projectedReport.complete || projectedReport.value === null) {
    return { totals: null, carryFromDay: null, possible: false };
  }
  return {
    totals: projectedReport.value.annual,
    carryFromDay: asOf,
    possible: true,
  };
}

interface StatementChain {
  readonly key: string;
  readonly institutionRef: string;
  readonly accountRef: string;
  readonly versions: readonly OkiStatementRecord[];
  readonly active: OkiStatementRecord;
  readonly previous: OkiStatementRecord | null;
  matchedAccountId: Id | null;
  /**
   * Account IDs that this chain matched (uniquely or ambiguously) BEFORE Pass 3
   * collision clearing, so view === "mine" can drop chains targeting exclusively
   * excluded shared accounts (including colliding statements on the same shared
   * account) while preserving genuine mixed private/shared ambiguity.
   */
  candidateAccountIds: readonly Id[];
  ambiguous: boolean;
}

interface OkiAccountMatchIdentity {
  readonly id: Id;
  readonly portfolioId: Id;
  readonly institutionName: string;
  readonly portfolioName: string;
}

function buildStatementChainsAndMatch(
  statements: readonly OkiStatementRecord[],
  accounts: readonly OkiAccountMatchIdentity[],
): {
  readonly chains: StatementChain[];
  readonly chainByMatchedAccountId: Map<Id, StatementChain>;
} {
  const byKey = new Map<string, OkiStatementRecord[]>();
  for (const stmt of statements) {
    const key = `${normalizeOkiRef(stmt.institutionRef)}\0${normalizeOkiRef(stmt.accountRef)}`;
    const list = byKey.get(key) ?? [];
    list.push(stmt);
    byKey.set(key, list);
  }

  const chains: StatementChain[] = [];
  for (const [key, list] of [...byKey.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const sorted = [...list].sort((a, b) => a.version - b.version);
    const active = sorted[sorted.length - 1]!;
    const previous =
      active.supersedesId !== null
        ? (sorted.find((s) => s.id === active.supersedesId) ?? null)
        : null;
    chains.push({
      key,
      institutionRef: active.institutionRef,
      accountRef: active.accountRef,
      versions: sorted,
      active,
      previous,
      matchedAccountId: null,
      candidateAccountIds: [],
      ambiguous: false,
    });
  }

  const chainByMatchedAccountId = new Map<Id, StatementChain>();

  // Pass 1: explicit identity match against the COMPLETE active account set
  // (direct portfolioId / okiAccountId, or exact (institutionName, portfolioName)).
  // NEVER remove already-matched accounts from the candidate pool!
  // (external_manual NEVER replaces a workspace account)
  for (const chain of chains) {
    if (chain.active.statementKind === "external_manual") continue;
    const normInst = normalizeOkiRef(chain.institutionRef);
    const normAcc = normalizeOkiRef(chain.accountRef);
    const trimmedAcc = chain.accountRef.trim();

    const directMatches = accounts.filter(
      (a) =>
        normAcc === normalizeOkiRef(a.portfolioId) ||
        normAcc === normalizeOkiRef(a.id),
    );
    if (directMatches.length === 1) {
      chain.matchedAccountId = directMatches[0]!.id;
      chain.candidateAccountIds = [directMatches[0]!.id];
      continue;
    }
    if (directMatches.length > 1) {
      chain.candidateAccountIds = directMatches.map((a) => a.id);
      chain.ambiguous = true;
      continue;
    }

    if (!isUuid(trimmedAcc)) {
      const nameMatches = accounts.filter(
        (a) =>
          normInst === normalizeOkiRef(a.institutionName) &&
          normAcc === normalizeOkiRef(a.portfolioName),
      );
      if (nameMatches.length === 1) {
        chain.matchedAccountId = nameMatches[0]!.id;
        chain.candidateAccountIds = [nameMatches[0]!.id];
        continue;
      }
      if (nameMatches.length > 1) {
        chain.candidateAccountIds = nameMatches.map((a) => a.id);
        chain.ambiguous = true;
        continue;
      }
    }
  }

  // Pass 2: institution fallback ONLY when account_ref is NOT a UUID and
  // there is strictly ONE active workspace OKI account at that institution
  // across the COMPLETE active account set!
  for (const chain of chains) {
    if (chain.matchedAccountId !== null || chain.ambiguous) continue;
    if (chain.active.statementKind === "external_manual") continue;
    if (isUuid(chain.accountRef.trim())) continue;
    const normInst = normalizeOkiRef(chain.institutionRef);
    const instAccounts = accounts.filter(
      (a) => normalizeOkiRef(a.institutionName) === normInst,
    );
    if (instAccounts.length === 1) {
      chain.matchedAccountId = instAccounts[0]!.id;
      chain.candidateAccountIds = [instAccounts[0]!.id];
    } else if (instAccounts.length > 1) {
      chain.candidateAccountIds = instAccounts.map((a) => a.id);
    }
  }

  // Pass 3: collision check — if two or more active statement chains resolve
  // to the SAME workspace account (e.g., Alpha UUID + "Alpha" name), mark ALL
  // colliding chains ambiguous and unmatch them!
  const chainsByResolvedAccountId = new Map<Id, StatementChain[]>();
  for (const chain of chains) {
    if (chain.matchedAccountId === null) continue;
    const list = chainsByResolvedAccountId.get(chain.matchedAccountId) ?? [];
    list.push(chain);
    chainsByResolvedAccountId.set(chain.matchedAccountId, list);
  }
  for (const [accountId, collidingChains] of chainsByResolvedAccountId.entries()) {
    if (collidingChains.length > 1) {
      for (const chain of collidingChains) {
        chain.matchedAccountId = null;
        chain.ambiguous = true;
      }
    } else {
      chainByMatchedAccountId.set(accountId, collidingChains[0]!);
    }
  }

  // Pass 4: any unmatched account_reconciliation or oki_in statement is ambiguous
  // and MUST NEVER silently pool as an extra external account!
  for (const chain of chains) {
    if (
      chain.matchedAccountId === null &&
      chain.active.statementKind !== "external_manual"
    ) {
      chain.ambiguous = true;
    }
  }

  return { chains, chainByMatchedAccountId };
}

/**
 * Full annual OKI computation returning both the exact `CalculationReport<OkiSummary>`
 * domain interface and the rich HTTP DTO for `GET /api/v1/oki/:year`.
 */
export async function getOkiYearSummaryDetail(
  tx: Tx,
  ctx: Ctx,
  year: number,
  options: GetOkiSummaryOptions = {},
): Promise<{
  readonly report: CalculationReport<OkiSummary>;
  readonly response: GetOkiYearSummaryResponseDto;
}> {
  assertValidOkiYear(year);
  await readActiveMembershipEpoch(tx);
  const { country, timezone } = await assertOkiEnabled(tx);
  const view: View = parseViewParam(options.view, "all");
  if (view === "ours") {
    throw new ForbiddenError(
      "Polish OKI summary is taxpayer-wide and cannot be evaluated in shared ('ours') view",
      { code: "TOOL_UNAVAILABLE_IN_VIEW" },
    );
  }

  const today = options.asOf
    ? assertIsoDay(options.asOf)
    : getTodayInTimeZone(timezone);
  const yyyy = String(year).padStart(4, "0");
  const nextYyyy = String(year + 1).padStart(4, "0");
  const yearStart = `${yyyy}-01-01` as Day;
  const yearEnd = `${yyyy}-12-31` as Day;
  const nextYearStart = `${nextYyyy}-01-01` as Day;
  const period = { from: yearStart, to: nextYearStart };
  const paymentDeadline = `${nextYyyy}-05-31` as Day;
  const isSimulation = year < 2027;
  const canWrite = ctx.role === "owner" || ctx.role === "member";

  // 1. Resolve annual rules (pre-2027 uses 2027 rules strictly in simulation mode)
  let effectiveRules: OkiRules | null;
  if (isSimulation) {
    effectiveRules = okiRules(2027, []);
  } else if (year === 2027) {
    effectiveRules = okiRules(2027, []);
  } else {
    const macroObs = await readMacroSeriesFromDb(tx.client, {
      country: "PL",
      asOf: today,
    });
    effectiveRules = okiRules(year, macroObs, { asOf: today });
  }

  // 2. Load caller taxpayer's visible workspace OKI accounts (private + shared where taxpayer_user_id = ctx.user_id)
  const allAccRes = await tx.client.query<OkiAccountWithPortfolioDbRow>(
    `SELECT
       oa.id, oa.workspace_id, oa.scope_id, oa.owner_user_id, oa.visibility,
       oa.portfolio_id, oa.taxpayer_user_id, oa.taxpayer_confirmed,
       oa.institution_name, oa.account_form,
       oa.opened_on::text AS opened_on,
       oa.closed_on::text AS closed_on,
       oa.fund_exception, oa.fund_exception_basis, oa.fund_exception_source,
       oa.notes, oa.created_at, oa.updated_at, oa.revision::text AS revision,
       p.name AS portfolio_name,
       p.currency AS portfolio_currency,
       p.archived_at AS portfolio_archived_at
     FROM public.oki_accounts AS oa
     JOIN public.portfolios AS p
       ON p.workspace_id = oa.workspace_id
      AND p.scope_id = oa.scope_id
      AND p.id = oa.portfolio_id
     WHERE oa.taxpayer_user_id = $1::uuid
     ORDER BY oa.opened_on ASC, oa.created_at ASC, oa.id ASC`,
    [ctx.user_id],
  );
  const excludedSharedAccRows =
    view === "mine"
      ? allAccRes.rows.filter((r) => r.visibility !== "private")
      : [];
  const accRows =
    view === "mine"
      ? allAccRes.rows.filter((r) => r.visibility === "private")
      : allAccRes.rows;

  // 3. Load caller's strictly private OKI statements for `year`
  const stmtRes = await tx.client.query<OkiStatementDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       institution_ref, account_ref, year, version, supersedes_id,
       statement_kind,
       mean_s::text AS mean_s,
       mean_i::text AS mean_i,
       mean_n::text AS mean_n,
       source, confirmed_at, created_at, updated_at, revision::text AS revision
     FROM public.oki_statements
     WHERE year = $1::integer
     ORDER BY institution_ref ASC, account_ref ASC, version ASC, id ASC`,
    [year],
  );
  const allStatements = stmtRes.rows.map(mapOkiStatementRow);
  const isRowActiveInYear = (r: OkiAccountWithPortfolioDbRow): boolean => {
    const openedOn = assertIsoDay(String(r.opened_on).slice(0, 10));
    const closedOn =
      r.closed_on !== null
        ? assertIsoDay(String(r.closed_on).slice(0, 10))
        : null;
    const activeFrom = openedOn > yearStart ? openedOn : yearStart;
    const activeTo =
      closedOn !== null && closedOn < yearEnd ? closedOn : yearEnd;
    return activeFrom <= activeTo;
  };
  const activeAllAccountIdentities: readonly OkiAccountMatchIdentity[] =
    allAccRes.rows.filter(isRowActiveInYear).map((r) => ({
      id: r.id,
      portfolioId: r.portfolio_id,
      institutionName: r.institution_name,
      portfolioName: r.portfolio_name,
    }));
  const excludedSharedAccountIds = new Set<Id>(
    excludedSharedAccRows.map((r) => r.id),
  );
  const inactiveExcludedSharedDirectRefs = new Set<string>();
  for (const r of excludedSharedAccRows) {
    if (!isRowActiveInYear(r)) {
      inactiveExcludedSharedDirectRefs.add(normalizeOkiRef(r.id));
      inactiveExcludedSharedDirectRefs.add(normalizeOkiRef(r.portfolio_id));
    }
  }

  // 4. Load caller's foreign dividends on their OKI accounts in `year`
  const foreignDivRes = await tx.client.query<OkiForeignDividendDbRow>(
    `SELECT
       d.id,
       d.portfolio_id,
       oa.institution_name,
       i.symbol AS instrument_symbol,
       d.country,
       d.pay_day::text AS pay_day,
       d.gross_pln::text AS gross_pln,
       d.withheld_pln::text AS withheld_pln,
       d.fx_pending
     FROM public.dividends AS d
     JOIN public.oki_accounts AS oa
       ON oa.workspace_id = d.workspace_id
      AND oa.scope_id = d.scope_id
      AND oa.portfolio_id = d.portfolio_id
     LEFT JOIN public.instruments AS i
       ON i.id = d.instrument_id
     WHERE oa.taxpayer_user_id = $1::uuid
       AND ($4::text <> 'mine' OR oa.visibility = 'private')
       AND d.pay_day >= $2::date
       AND d.pay_day <= $3::date
       AND UPPER(BTRIM(d.country)) <> 'PL'
     ORDER BY d.pay_day ASC, d.id ASC`,
    [ctx.user_id, yearStart, yearEnd, view],
  );

  let foreignWithheld = 0n;
  const missingSet = new Set<string>();
  const foreignDividends: OkiForeignDividendEventDto[] = [];
  for (const divRow of foreignDivRes.rows) {
    const withheldPln =
      divRow.withheld_pln !== null
        ? assertPgBigInt(BigInt(divRow.withheld_pln), "dividends.withheld_pln")
        : null;
    const grossPln =
      divRow.gross_pln !== null
        ? assertPgBigInt(BigInt(divRow.gross_pln), "dividends.gross_pln")
        : null;
    if (divRow.fx_pending || withheldPln === null) {
      missingSet.add(`MISSING_OKI_FOREIGN_DIVIDEND_FX:${divRow.id}`);
    } else {
      foreignWithheld = assertPgBigInt(
        foreignWithheld + withheldPln,
        "okiSummary.foreignWithheld",
      );
    }
    foreignDividends.push({
      dividendId: divRow.id,
      portfolioId: divRow.portfolio_id,
      institutionName: divRow.institution_name,
      instrumentSymbol: divRow.instrument_symbol,
      country: divRow.country.trim().toUpperCase(),
      payDay: assertIsoDay(String(divRow.pay_day).slice(0, 10)),
      grossPlnMinor: grossPln !== null ? grossPln.toString(10) : null,
      withheldPlnMinor: withheldPln !== null ? withheldPln.toString(10) : null,
      fxPending: Boolean(divRow.fx_pending),
    });
  }

  // 5. Load caller's persisted May 31 payment occurrence for `year` (if scheduled)
  const scheduledOccRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    occurrence_key: string;
    due_on: string;
    amount_minor: string;
    currency: string;
    state: "planned" | "paid" | "cancelled";
    scheduled_flow_id: string | null;
    subscription_id: string | null;
    loan_id: string | null;
    oki_statement_id: string | null;
    oki_tax_year: number | null;
    transaction_id: string | null;
    created_at: Date | string;
    updated_at: Date | string;
    revision: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       occurrence_key, due_on::text AS due_on, amount_minor::text AS amount_minor,
       currency, state, scheduled_flow_id, subscription_id, loan_id,
       oki_statement_id, oki_tax_year, transaction_id,
       created_at, updated_at, revision::text AS revision
     FROM public.flow_occurrences
     WHERE visibility = 'private'
       AND owner_user_id = $1::uuid
       AND oki_tax_year = $2::integer
     LIMIT 1`,
    [ctx.user_id, year],
  );
  const scheduledPayment: FlowOccurrenceRecordDto | null = scheduledOccRes.rows[0]
    ? mapFlowOccurrenceRecordDto(scheduledOccRes.rows[0])
    : null;

  // 6. Evaluate each workspace OKI account active in `year`
  //    (accounts opened after `year` or closed before `year` must not interfere with matching or pollute the breakdown)
  const isOngoingYear = today >= yearStart && today < yearEnd;
  const runStaleCache = new Map<Id, boolean>();
  const accountEvals: WorkspaceAccountEval[] = [];
  for (const row of accRows) {
    const rec = mapOkiAccountRow(row);
    const activeFrom = rec.openedOn > yearStart ? rec.openedOn : yearStart;
    const activeTo =
      rec.closedOn !== null && rec.closedOn < yearEnd ? rec.closedOn : yearEnd;
    const isActiveInYear = activeFrom <= activeTo;
    if (!isActiveInYear) {
      continue;
    }
    const domainAccount = toOkiAccountDomain(rec);
    const partialYearWarning = activeFrom > yearStart || activeTo < yearEnd;

    const activeRun = await resolveActiveRunForPortfolio(tx, rec.portfolioId);
    let isRunStale = false;
    if (activeRun) {
      const cached = runStaleCache.get(activeRun.id);
      if (cached !== undefined) {
        isRunStale = cached;
      } else {
        isRunStale = await isValuationRunStaleInTx(tx, activeRun);
        runStaleCache.set(activeRun.id, isRunStale);
      }
    }

    const days = await readOkiDays(tx, rec.portfolioId, year);
    const movementsRes = rec.fundException
      ? { movements: [], missing: [] }
      : await readOkiMovements(tx, rec.portfolioId, year);

    const effectiveDays = isOngoingYear
      ? days.filter((d) => d.day <= today)
      : days;
    const effectiveMovements = isOngoingYear
      ? movementsRes.movements.filter((m) => m.day <= today)
      : movementsRes.movements;
    const effectiveMovementMissing = isOngoingYear
      ? movementsRes.missing.filter((code) => {
          const match = /:(\d{4}-\d{2}-\d{2})$/.exec(code);
          if (!match) return true;
          return (match[1] as Day) <= today;
        })
      : movementsRes.missing;

    let avgReport = okiAverage(
      domainAccount,
      year,
      effectiveDays,
      effectiveMovements,
    );
    if (
      !rec.fundException &&
      isActiveInYear &&
      effectiveMovementMissing.length > 0
    ) {
      const activeMissing = effectiveMovementMissing.filter((code) => {
        const match = /:(\d{4}-\d{2}-\d{2})$/.exec(code);
        if (!match) return true;
        const day = match[1] as Day;
        return day >= activeFrom && day <= activeTo;
      });
      if (activeMissing.length > 0) {
        avgReport = {
          ...avgReport,
          complete: false,
          missing: [...new Set([...avgReport.missing, ...activeMissing])].sort(),
        };
      }
    }

    if (isRunStale) {
      avgReport = {
        ...avgReport,
        complete: false,
        missing: [...new Set([...avgReport.missing, "STALE_OKI_VALUATION"])].sort(),
      };
    }

    const todayVal = buildTodayValuation(effectiveDays, today);
    const forecastEval = isRunStale
      ? { totals: null, carryFromDay: null, possible: false }
      : buildOngoingYearForwardForecast({
          account: domainAccount,
          year,
          activeFrom,
          activeTo,
          asOf: today,
          days: effectiveDays,
          movements: effectiveMovements,
          movementMissing: effectiveMovementMissing,
        });

    let observedSliceTotals: {
      readonly annual: OkiTotals;
      readonly held: OkiTotals;
    } | null = null;
    if (
      isOngoingYear &&
      avgReport.value === null &&
      !isRunStale &&
      forecastEval.possible &&
      forecastEval.totals !== null &&
      activeFrom <= today
    ) {
      const sliceReport = okiAverage(
        { ...domainAccount, closed: today },
        year,
        effectiveDays,
        effectiveMovements,
      );
      if (sliceReport.complete && sliceReport.value !== null) {
        observedSliceTotals = {
          annual: sliceReport.value.annual,
          held: sliceReport.value.held,
        };
      }
    }

    accountEvals.push({
      record: rec,
      portfolioName: row.portfolio_name,
      isActiveInYear,
      activeFrom,
      activeTo,
      partialYearWarning,
      avgReport,
      observedSliceTotals,
      todayValueMinor: todayVal.todayValueMinor,
      todayValueDay: todayVal.todayValueDay,
      todayGroups: todayVal.todayGroups,
      forecastTotals: forecastEval.totals,
      forecastCarryFromDay: forecastEval.carryFromDay,
      forecastPossible: forecastEval.possible,
    });
  }

  // 7. Group private statements into version chains and match against the COMPLETE
  //    active-in-year taxpayer OKI account identity set FIRST (ignoring accounts
  //    opened after `year` or closed before `year`, while preserving institution-only
  //    ambiguity when both private and shared active accounts exist at the same
  //    institution), THEN exclude chains that resolved to shared accounts when
  //    view === "mine".
  const {
    chains: allMatchedChains,
    chainByMatchedAccountId: allChainByMatchedAccountId,
  } = buildStatementChainsAndMatch(allStatements, activeAllAccountIdentities);

  const chains: StatementChain[] =
    view === "mine" && excludedSharedAccountIds.size > 0
      ? allMatchedChains.filter((c) => {
          if (c.matchedAccountId !== null) {
            return !excludedSharedAccountIds.has(c.matchedAccountId);
          }
          if (
            c.candidateAccountIds.length > 0 &&
            c.candidateAccountIds.every((id) => excludedSharedAccountIds.has(id))
          ) {
            return false;
          }
          if (
            c.active.statementKind !== "external_manual" &&
            inactiveExcludedSharedDirectRefs.has(normalizeOkiRef(c.accountRef))
          ) {
            return false;
          }
          return true;
        })
      : allMatchedChains;

  const chainByMatchedAccountId = new Map<Id, StatementChain>();
  for (const [accountId, chain] of allChainByMatchedAccountId.entries()) {
    if (view === "mine" && excludedSharedAccountIds.has(accountId)) {
      continue;
    }
    chainByMatchedAccountId.set(accountId, chain);
  }
  const retainedStatementIds = new Set<Id>();
  for (const chain of chains) {
    for (const ver of chain.versions) {
      retainedStatementIds.add(ver.id);
    }
  }
  const statements =
    view === "mine" && excludedSharedAccountIds.size > 0
      ? allStatements.filter((stmt) => retainedStatementIds.has(stmt.id))
      : allStatements;

  // 8. Build pooled taxpayer rows — active statement REPLACES matched account projection (NEVER sums!)
  interface PooledSlot {
    readonly slotKey: string;
    readonly chainKey: string | null;
    readonly accountId: Id | null;
    readonly annualMeans: OkiTotals;
    readonly heldMeans: OkiTotals;
    readonly forecastMeans: OkiTotals | null;
    readonly projectionMeans: OkiTotals | null;
    readonly projectionComplete: boolean;
  }

  const pooledSlots: PooledSlot[] = [];
  let hasIncomplete = false;
  let hasUncomputable = false;
  let overallWarning = false;
  let forecastPossible = isOngoingYear;
  let hasAnyForwardProjection = false;
  let latestForecastCarryDay: Day | null = null;

  for (const evalAcc of accountEvals) {
    if (evalAcc.partialYearWarning) {
      overallWarning = true;
    }
    const matchedChain = chainByMatchedAccountId.get(evalAcc.record.id) ?? null;
    if (matchedChain) {
      if (evalAcc.avgReport.missing.includes("STALE_OKI_VALUATION")) {
        hasIncomplete = true;
        forecastPossible = false;
        missingSet.add("STALE_OKI_VALUATION");
      }
      const stmtMeans = statementToOkiTotals(matchedChain.active);
      pooledSlots.push({
        slotKey: `account:${evalAcc.record.id}`,
        chainKey: matchedChain.key,
        accountId: evalAcc.record.id,
        annualMeans: stmtMeans,
        heldMeans: stmtMeans,
        forecastMeans: stmtMeans,
        projectionMeans: evalAcc.avgReport.value?.annual ?? null,
        projectionComplete:
          evalAcc.avgReport.complete && evalAcc.avgReport.value !== null,
      });
    } else if (evalAcc.isActiveInYear) {
      if (!evalAcc.avgReport.complete) {
        hasIncomplete = true;
        for (const code of evalAcc.avgReport.missing) {
          missingSet.add(code);
        }
      }
      const effectiveSlotMeans = evalAcc.avgReport.value
        ? {
            annual: evalAcc.avgReport.value.annual,
            held: evalAcc.avgReport.value.held,
          }
        : evalAcc.observedSliceTotals;
      if (effectiveSlotMeans === null) {
        hasUncomputable = true;
        forecastPossible = false;
      } else {
        let slotForecastMeans: OkiTotals | null = null;
        if (isOngoingYear) {
          if (evalAcc.activeTo <= today) {
            // Closed on or before today: already finalized for the year
            if (evalAcc.avgReport.complete && evalAcc.avgReport.value !== null) {
              slotForecastMeans = evalAcc.avgReport.value.annual;
            } else {
              forecastPossible = false;
            }
          } else if (evalAcc.forecastPossible && evalAcc.forecastTotals !== null) {
            slotForecastMeans = evalAcc.forecastTotals;
            hasAnyForwardProjection = true;
            if (
              evalAcc.forecastCarryFromDay !== null &&
              (latestForecastCarryDay === null ||
                evalAcc.forecastCarryFromDay > latestForecastCarryDay)
            ) {
              latestForecastCarryDay = evalAcc.forecastCarryFromDay;
            }
          } else {
            forecastPossible = false;
          }
        }
        pooledSlots.push({
          slotKey: `account:${evalAcc.record.id}`,
          chainKey: null,
          accountId: evalAcc.record.id,
          annualMeans: effectiveSlotMeans.annual,
          heldMeans: effectiveSlotMeans.held,
          forecastMeans: slotForecastMeans,
          projectionMeans: evalAcc.avgReport.value?.annual ?? null,
          projectionComplete:
            evalAcc.avgReport.complete && evalAcc.avgReport.value !== null,
        });
      }
    }
  }

  // Only external_manual statements pool as external accounts; ambiguous account_reconciliation/oki_in block completeness!
  for (const chain of chains) {
    if (chain.matchedAccountId !== null) continue;
    if (chain.ambiguous) {
      hasIncomplete = true;
      hasUncomputable = true;
      forecastPossible = false;
      missingSet.add("AMBIGUOUS_OKI_STATEMENT_MATCH");
      continue;
    }
    const stmtMeans = statementToOkiTotals(chain.active);
    pooledSlots.push({
      slotKey: `statement:${chain.key}`,
      chainKey: chain.key,
      accountId: null,
      annualMeans: stmtMeans,
      heldMeans: stmtMeans,
      forecastMeans: stmtMeans,
      projectionMeans: null,
      projectionComplete: false,
    });
  }

  if (effectiveRules === null) {
    missingSet.add("MISSING_OKI_RULES");
  }

  // 9. Compute taxpayer-level annual, held, forecast OkiResults & reconciliation differences
  let summaryValue: OkiSummary | null = null;
  const versionTaxDiffByStmtId = new Map<Id, bigint | null>();
  const projectionTaxDiffByStmtId = new Map<Id, bigint | null>();

  if (effectiveRules !== null && !hasUncomputable) {
    const annualRows = pooledSlots.map((s) => ({
      taxpayerId: ctx.user_id,
      means: s.annualMeans,
    }));
    const heldRows = pooledSlots.map((s) => ({
      taxpayerId: ctx.user_id,
      means: s.heldMeans,
    }));

    const annualResult = okiTax(ctx.user_id, annualRows, effectiveRules);
    const heldResult = okiTax(ctx.user_id, heldRows, effectiveRules);

    let forecastResult: OkiResult | null = null;
    if (
      isOngoingYear &&
      forecastPossible &&
      hasAnyForwardProjection &&
      pooledSlots.every((s) => s.forecastMeans !== null)
    ) {
      const forecastRows = pooledSlots.map((s) => ({
        taxpayerId: ctx.user_id,
        means: s.forecastMeans!,
      }));
      forecastResult = okiTax(ctx.user_id, forecastRows, effectiveRules);
    }

    const differences: bigint[] = [];
    for (const chain of chains) {
      const slotIndex = pooledSlots.findIndex((s) => s.chainKey === chain.key);
      if (slotIndex < 0) continue;
      const slot = pooledSlots[slotIndex]!;

      let activeVersionDiff: bigint | null = null;
      if (chain.previous !== null) {
        const prevMeans = statementToOkiTotals(chain.previous);
        const prevRows = pooledSlots.map((s, idx) => ({
          taxpayerId: ctx.user_id,
          means: idx === slotIndex ? prevMeans : s.annualMeans,
        }));
        const prevTax = okiTax(ctx.user_id, prevRows, effectiveRules).tax;
        activeVersionDiff = assertPgBigInt(
          annualResult.tax - prevTax,
          "okiSummary.versionTaxDiff",
        );
        versionTaxDiffByStmtId.set(chain.active.id, activeVersionDiff);
      } else {
        versionTaxDiffByStmtId.set(chain.active.id, null);
      }

      let activeProjectionDiff: bigint | null = null;
      if (slot.projectionComplete && slot.projectionMeans !== null) {
        const projRows = pooledSlots.map((s, idx) => ({
          taxpayerId: ctx.user_id,
          means: idx === slotIndex ? slot.projectionMeans! : s.annualMeans,
        }));
        const projTax = okiTax(ctx.user_id, projRows, effectiveRules).tax;
        activeProjectionDiff = assertPgBigInt(
          annualResult.tax - projTax,
          "okiSummary.projectionTaxDiff",
        );
        projectionTaxDiffByStmtId.set(chain.active.id, activeProjectionDiff);
      } else {
        projectionTaxDiffByStmtId.set(chain.active.id, null);
      }

      // Compute historical diffs for superseded versions too (for audit display)
      for (const ver of chain.versions) {
        if (ver.id === chain.active.id) continue;
        if (ver.supersedesId !== null) {
          const parent = chain.versions.find((s) => s.id === ver.supersedesId);
          if (parent) {
            const verMeans = statementToOkiTotals(ver);
            const parMeans = statementToOkiTotals(parent);
            const verRows = pooledSlots.map((s, idx) => ({
              taxpayerId: ctx.user_id,
              means: idx === slotIndex ? verMeans : s.annualMeans,
            }));
            const parRows = pooledSlots.map((s, idx) => ({
              taxpayerId: ctx.user_id,
              means: idx === slotIndex ? parMeans : s.annualMeans,
            }));
            const verTax = okiTax(ctx.user_id, verRows, effectiveRules).tax;
            const parTax = okiTax(ctx.user_id, parRows, effectiveRules).tax;
            versionTaxDiffByStmtId.set(ver.id, verTax - parTax);
          }
        }
      }

      if (activeVersionDiff !== null) {
        if (activeVersionDiff !== 0n) {
          differences.push(activeVersionDiff);
        } else if (
          activeProjectionDiff !== null &&
          activeProjectionDiff !== 0n
        ) {
          differences.push(activeProjectionDiff);
        }
      } else if (activeProjectionDiff !== null && activeProjectionDiff !== 0n) {
        differences.push(activeProjectionDiff);
      }
    }

    summaryValue = {
      annual: annualResult,
      held: heldResult,
      forecast: forecastResult,
      foreignWithheld,
      differences,
      warning: overallWarning,
    };
  }

  const missing = [...missingSet].sort();
  const complete =
    effectiveRules !== null &&
    !hasUncomputable &&
    !hasIncomplete &&
    missing.length === 0;

  const hasAnyActiveAccountOrStmt =
    accountEvals.some((a) => a.isActiveInYear) || chains.length > 0;
  const allAccountsReconciledWithConfirmed =
    hasAnyActiveAccountOrStmt &&
    accountEvals.every(
      (a) =>
        !a.isActiveInYear ||
        (chainByMatchedAccountId.get(a.record.id)?.active.confirmedAt ?? null) !==
          null,
    ) &&
    chains.every((c) => !c.ambiguous && c.active.confirmedAt !== null);

  const isBeforeYearEnd = today < yearEnd;
  let status: OkiSummaryStatusDto;
  let isFinal: boolean;
  if (isSimulation) {
    status = "simulation";
    isFinal = false;
  } else if (!complete || summaryValue === null) {
    status = "incomplete";
    isFinal = false;
  } else if (overallWarning) {
    // Partial-year holding without official MF confirmation NEVER receives final status!
    status = "provisional";
    isFinal = false;
  } else if (allAccountsReconciledWithConfirmed) {
    if (isBeforeYearEnd) {
      // Before calendar year-end (YYYY-12-31), an OKI year MUST NEVER be final!
      status = "provisional";
      isFinal = false;
    } else {
      status = "final";
      isFinal = true;
    }
  } else {
    status = "estimated";
    isFinal = false;
  }

  const sources: CalculationReportSource[] = [
    {
      id: "pl_oki_act:DU/2026/1098#art23-26,32,43-44",
      day: "2026-07-03",
      version: "2026-1098",
    },
    {
      id: "pl_oki_reg:DU/2026/1569#par7pkt8",
      day: "2026-11-23",
      version: "2026-1569",
    },
    ...(effectiveRules
      ? [
          {
            id: `oki_rules:${effectiveRules.year}`,
            day: yearStart,
            version: effectiveRules.version,
          },
        ]
      : []),
    ...chains.map((c) => ({
      id: `oki_statement:${c.active.id}`,
      day: c.active.confirmedAt
        ? (c.active.confirmedAt.slice(0, 10) as Day)
        : (c.active.createdAt.slice(0, 10) as Day),
      version: `v${c.active.version}`,
    })),
  ];

  const assumptions: string[] = [
    "OKI capital gains, losses, and domestic/foreign dividends are excluded from ordinary PIT-38 under Art. 32 (Dz.U. 2026 poz. 1098); foreign taxes withheld remain surfaced separately and never enter PIT-38 credits.",
    "Reconciliation statements replace the matching institution/account projection for the same year and supersede prior versions without summing projection + statement.",
    `Payment deadline for ${year} asset-value tax is ${paymentDeadline} (May 31 of the following year); Forecast scheduling requires explicit user confirmation.`,
  ];
  if (view === "mine") {
    assumptions.push(
      "Scoped to caller private OKI accounts only (view=mine); shared OKI accounts and their reconciliation statements/dividends are excluded from this partial summary.",
    );
  }
  if (isSimulation) {
    assumptions.push(
      `Simulation mode: tax year ${year} precedes the 2027-01-01 effective date of Dz.U. 2026 poz. 1098; calculations use statutory 2027 rules (0.85%, 25 000 / 100 000 PLN) strictly for simulation and are never final.`,
    );
  }
  if (overallWarning) {
    assumptions.push(
      "Partial-year holding warning: statutory full-year denominator (365/366 days) and MF educational held-period denominator diverge; status remains provisional and never final until official MF confirmation.",
    );
  }
  if (summaryValue?.forecast !== null && summaryValue !== null) {
    assumptions.push(
      `Ongoing-year forecast explicitly carries the latest observed valuation (${latestForecastCarryDay ?? today}) forward strictly for future calendar days through ${yearEnd}; historical gaps are never filled.`,
    );
  }

  const report: CalculationReport<OkiSummary> = {
    value: summaryValue,
    period,
    currency: "PLN",
    complete,
    missing,
    sources,
    asOf: today,
    version: OKI_SUMMARY_VERSION,
    assumptions,
  };

  // Build per-account breakdown DTO (workspace OKI accounts + unmatched external statements)
  const accountBreakdowns: OkiYearAccountBreakdownDto[] = [];
  for (const evalAcc of accountEvals) {
    const matchedChain = chainByMatchedAccountId.get(evalAcc.record.id) ?? null;
    const annualMeans = matchedChain
      ? statementToOkiTotals(matchedChain.active)
      : (evalAcc.avgReport.value?.annual ?? null);
    const heldMeans = matchedChain
      ? statementToOkiTotals(matchedChain.active)
      : (evalAcc.avgReport.value?.held ?? null);
    accountBreakdowns.push({
      sourceKind: "workspace",
      okiAccountId: evalAcc.record.id,
      portfolioId: evalAcc.record.portfolioId,
      portfolioName: evalAcc.portfolioName,
      visibility: evalAcc.record.visibility,
      institutionName: evalAcc.record.institutionName,
      accountRef: evalAcc.record.portfolioId,
      accountForm: evalAcc.record.accountForm,
      openedOn: evalAcc.record.openedOn,
      closedOn: evalAcc.record.closedOn,
      todayValueMinor:
        evalAcc.todayValueMinor !== null
          ? evalAcc.todayValueMinor.toString(10)
          : null,
      todayValueDay: evalAcc.todayValueDay,
      todayGroups: evalAcc.todayGroups
        ? {
            savingsMinor: evalAcc.todayGroups.savings.toString(10),
            investmentMinor: evalAcc.todayGroups.investment.toString(10),
            nonExemptMinor: evalAcc.todayGroups.nonExempt.toString(10),
            unclassifiedMinor: evalAcc.todayGroups.unclassified.toString(10),
          }
        : null,
      annualMeansMinor: annualMeans ? totalsToGroupAmountsDto(annualMeans) : null,
      heldMeansMinor: heldMeans ? totalsToGroupAmountsDto(heldMeans) : null,
      projectionMeansMinor: evalAcc.avgReport.value
        ? totalsToGroupAmountsDto(evalAcc.avgReport.value.annual)
        : null,
      reconciledByStatementId: matchedChain ? matchedChain.active.id : null,
      reconciledStatementVersion: matchedChain
        ? matchedChain.active.version
        : null,
      warning: evalAcc.partialYearWarning,
      complete:
        !evalAcc.avgReport.missing.includes("STALE_OKI_VALUATION") &&
        (matchedChain !== null || evalAcc.avgReport.complete),
      missing:
        matchedChain !== null
          ? evalAcc.avgReport.missing.includes("STALE_OKI_VALUATION")
            ? ["STALE_OKI_VALUATION"]
            : []
          : [...evalAcc.avgReport.missing],
    });
  }

  for (const chain of chains) {
    if (chain.matchedAccountId !== null || chain.ambiguous) continue;
    const stmtMeans = statementToOkiTotals(chain.active);
    const meansDto = totalsToGroupAmountsDto(stmtMeans);
    accountBreakdowns.push({
      sourceKind: "external_statement",
      okiAccountId: null,
      portfolioId: null,
      portfolioName: null,
      visibility: "private",
      institutionName: chain.active.institutionRef,
      accountRef: chain.active.accountRef,
      accountForm: null,
      openedOn: null,
      closedOn: null,
      todayValueMinor: null,
      todayValueDay: null,
      todayGroups: null,
      annualMeansMinor: meansDto,
      heldMeansMinor: meansDto,
      projectionMeansMinor: null,
      reconciledByStatementId: chain.active.id,
      reconciledStatementVersion: chain.active.version,
      warning: false,
      complete: true,
      missing: [],
    });
  }

  const activeStmtIdSet = new Set(chains.map((c) => c.active.id));
  const matchedAccByStmtId = new Map<Id, Id | null>();
  for (const chain of chains) {
    for (const ver of chain.versions) {
      matchedAccByStmtId.set(ver.id, chain.matchedAccountId);
    }
  }

  const statementDtos: OkiStatementDto[] = statements.map((stmt) => {
    const vDiff = versionTaxDiffByStmtId.get(stmt.id) ?? null;
    const pDiff = projectionTaxDiffByStmtId.get(stmt.id) ?? null;
    return {
      id: stmt.id,
      workspaceId: stmt.workspaceId,
      scopeId: stmt.scopeId,
      ownerUserId: stmt.ownerUserId,
      visibility: "private",
      institutionRef: stmt.institutionRef,
      accountRef: stmt.accountRef,
      year: stmt.year,
      version: stmt.version,
      supersedesId: stmt.supersedesId,
      statementKind: stmt.statementKind,
      meanSMinor: stmt.meanS.toString(10),
      meanIMinor: stmt.meanI.toString(10),
      meanNMinor: stmt.meanN.toString(10),
      source: stmt.source,
      confirmedAt: stmt.confirmedAt,
      createdAt: stmt.createdAt,
      updatedAt: stmt.updatedAt,
      revision: stmt.revision.toString(10),
      isActive: activeStmtIdSet.has(stmt.id),
      matchedOkiAccountId: matchedAccByStmtId.get(stmt.id) ?? null,
      versionTaxDiffMinor: vDiff !== null ? vDiff.toString(10) : null,
      projectionTaxDiffMinor: pDiff !== null ? pDiff.toString(10) : null,
    };
  });

  const response: GetOkiYearSummaryResponseDto = {
    year,
    taxpayerId: ctx.user_id,
    country,
    status,
    isSimulation,
    isFinal,
    paymentDeadline,
    canWrite,
    rules: effectiveRules
      ? {
          year: effectiveRules.year,
          savingsMinor: effectiveRules.savings.toString(10),
          totalMinor: effectiveRules.total.toString(10),
          rateBps: effectiveRules.rateBps.toString(10),
          version: effectiveRules.version,
          source: effectiveRules.source,
          simulatedWith2027Rules: isSimulation,
        }
      : null,
    forecastCarryFromDay:
      summaryValue !== null && summaryValue.forecast !== null
        ? latestForecastCarryDay
        : null,
    report: {
      value: summaryValue
        ? {
            annual: mapOkiResultDto(summaryValue.annual),
            held: mapOkiResultDto(summaryValue.held),
            forecast: summaryValue.forecast
              ? mapOkiResultDto(summaryValue.forecast)
              : null,
            foreignWithheldMinor: summaryValue.foreignWithheld.toString(10),
            differencesMinor: summaryValue.differences.map((d) =>
              d.toString(10),
            ),
            warning: summaryValue.warning,
          }
        : null,
      period,
      currency: "PLN",
      complete,
      missing,
      sources,
      asOf: today,
      version: OKI_SUMMARY_VERSION,
      assumptions,
    },
    accounts: accountBreakdowns,
    statements: statementDtos,
    foreignDividends,
    scheduledPayment,
  };

  return { report, response };
}

/**
 * Canonical M3v2-16 domain service returning `CalculationReport<OkiSummary>`
 * strictly scoped to caller taxpayer `ctx.user_id` under PostgreSQL FORCE RLS.
 */
export async function getOkiSummary(
  tx: Tx,
  ctx: Ctx,
  year: number,
  options?: GetOkiSummaryOptions,
): Promise<CalculationReport<OkiSummary>> {
  const { report } = await getOkiYearSummaryDetail(tx, ctx, year, options);
  return report;
}

/**
 * Creates a strictly private, versioned OKI-IN / account reconciliation / external manual
 * statement for `(institutionRef, accountRef, year)`.
 */
export async function createOkiStatementInTx(
  tx: Tx,
  ctx: Ctx,
  year: number,
  body: CreateOkiStatementBodyDto,
): Promise<{
  readonly response: CreateOkiStatementResponseDto;
  readonly scope: Scope;
}> {
  assertValidOkiYear(year);
  await assertWriterRole(tx);
  await assertOkiEnabled(tx);
  const privateScope = await resolveCallerPrivateScope(tx, ctx);

  const institutionRef = body.institutionRef.trim();
  const accountRef = body.accountRef.trim();
  const source = body.source.trim();
  if (institutionRef.length === 0 || institutionRef.length > 160) {
    throw new ValidationError(
      "institutionRef must be between 1 and 160 characters",
      { code: "INVALID_OKI_INSTITUTION" },
    );
  }
  if (accountRef.length === 0 || accountRef.length > 160) {
    throw new ValidationError(
      "accountRef must be between 1 and 160 characters",
      { code: "INVALID_OKI_ACCOUNT_REF" },
    );
  }
  if (source.length === 0 || source.length > 200) {
    throw new ValidationError("source must be between 1 and 200 characters", {
      code: "INVALID_OKI_SOURCE",
    });
  }
  assertNoCardSecretsInText(institutionRef, "institutionRef");
  assertNoCardSecretsInText(accountRef, "accountRef");
  assertNoCardSecretsInText(source, "source");

  const statementKind: OkiStatementKind = body.statementKind ?? "oki_in";
  if (!isOkiStatementKind(statementKind)) {
    throw new ValidationError("Invalid OKI statementKind", {
      code: "INVALID_OKI_STATEMENT_KIND",
    });
  }

  const meanS = assertPgBigInt(BigInt(body.meanSMinor), "oki_statements.mean_s");
  const meanI = assertPgBigInt(BigInt(body.meanIMinor), "oki_statements.mean_i");
  const meanN = assertPgBigInt(BigInt(body.meanNMinor), "oki_statements.mean_n");
  if (meanS < 0n || meanI < 0n || meanN < 0n) {
    throw new ValidationError("OKI statement means must be non-negative", {
      code: "INVALID_AMOUNT",
    });
  }

  // Load existing versions for this (institutionRef, accountRef, year) case-insensitively FOR UPDATE
  const existingChainRes = await tx.client.query<OkiStatementDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       institution_ref, account_ref, year, version, supersedes_id,
       statement_kind,
       mean_s::text AS mean_s, mean_i::text AS mean_i, mean_n::text AS mean_n,
       source, confirmed_at, created_at, updated_at, revision::text AS revision
     FROM public.oki_statements
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND lower(btrim(institution_ref)) = lower(btrim($3::text))
       AND lower(btrim(account_ref)) = lower(btrim($4::text))
       AND year = $5::integer
     ORDER BY version ASC
     FOR UPDATE`,
    [
      privateScope.workspace_id,
      privateScope.scope_id,
      institutionRef,
      accountRef,
      year,
    ],
  );
  const existingChain = existingChainRes.rows.map(mapOkiStatementRow);
  const latestExisting =
    existingChain.length > 0 ? existingChain[existingChain.length - 1]! : null;

  let supersedesId: Id | null = null;
  if (body.supersedesId !== undefined && body.supersedesId !== null) {
    if (!isUuid(body.supersedesId)) {
      throw new ValidationError("Invalid supersedesId: expected UUID", {
        code: "INVALID_UUID",
      });
    }
    // Check under caller's private RLS -> foreign user's statement MUST return 404!
    const parentRes = await tx.client.query<OkiStatementDbRow>(
      `SELECT
         id, workspace_id, scope_id, owner_user_id, visibility,
         institution_ref, account_ref, year, version, supersedes_id,
         statement_kind,
         mean_s::text AS mean_s, mean_i::text AS mean_i, mean_n::text AS mean_n,
         source, confirmed_at, created_at, updated_at, revision::text AS revision
       FROM public.oki_statements
       WHERE id = $1::uuid
       LIMIT 1
       FOR UPDATE`,
      [body.supersedesId],
    );
    const parentRow = parentRes.rows[0];
    if (!parentRow) {
      throw new NotFoundError(
        "Superseded OKI statement not found in private scope",
        { code: "NOT_FOUND" },
      );
    }
    if (
      normalizeOkiRef(parentRow.institution_ref) !==
        normalizeOkiRef(institutionRef) ||
      normalizeOkiRef(parentRow.account_ref) !== normalizeOkiRef(accountRef) ||
      Number(parentRow.year) !== year
    ) {
      throw new ValidationError(
        "supersedesId must reference a prior version of the same (institutionRef, accountRef, year)",
        { code: "OKI_SUPERSEDES_MISMATCH" },
      );
    }
    // Verify parent has not already been superseded
    const childCheck = await tx.client.query<{ id: Id }>(
      `SELECT id
       FROM public.oki_statements
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND supersedes_id = $3::uuid
       LIMIT 1`,
      [privateScope.workspace_id, privateScope.scope_id, parentRow.id],
    );
    if (childCheck.rows.length > 0) {
      throw new ConflictError("Referenced OKI statement has already been superseded", {
        code: "STATEMENT_ALREADY_SUPERSEDED",
      });
    }
    supersedesId = parentRow.id;
  } else if (latestExisting !== null) {
    supersedesId = latestExisting.id;
  }

  const nextVersion =
    body.version !== undefined
      ? body.version
      : latestExisting !== null
        ? latestExisting.version + 1
        : 1;

  if (latestExisting !== null && nextVersion <= latestExisting.version) {
    throw new ConflictError(
      `Statement version (${nextVersion}) must exceed existing version (${latestExisting.version})`,
      { code: "DUPLICATE_OKI_STATEMENT_VERSION" },
    );
  }

  const confirmedAt: string | null =
    body.confirmedAt !== undefined
      ? body.confirmedAt
      : body.confirmed === false
        ? null
        : new Date().toISOString();

  const insRes = await tx.client.query<{ id: Id }>(
    `INSERT INTO public.oki_statements (
       workspace_id, scope_id, owner_user_id, visibility,
       institution_ref, account_ref, year, version, supersedes_id,
       statement_kind, mean_s, mean_i, mean_n, source, confirmed_at
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, 'private',
       $4::text, $5::text, $6::integer, $7::integer, $8::uuid,
       $9::text, $10::bigint, $11::bigint, $12::bigint, $13::text, $14::timestamptz
     )
     RETURNING id`,
    [
      privateScope.workspace_id,
      privateScope.scope_id,
      privateScope.owner_user_id,
      institutionRef,
      accountRef,
      year,
      nextVersion,
      supersedesId,
      statementKind,
      meanS.toString(10),
      meanI.toString(10),
      meanN.toString(10),
      source,
      confirmedAt,
    ],
  );
  const createdId = insRes.rows[0]!.id;

  const { response: summary } = await getOkiYearSummaryDetail(
    tx,
    ctx,
    year,
    body.asOf ? { asOf: body.asOf } : {},
  );
  const createdDto = summary.statements.find((s) => s.id === createdId);
  if (!createdDto) {
    throw new NotFoundError("Created OKI statement not found", {
      code: "NOT_FOUND",
    });
  }

  const taxDifferenceMinor =
    createdDto.versionTaxDiffMinor ?? createdDto.projectionTaxDiffMinor;

  return {
    scope: privateScope,
    response: {
      statement: createdDto,
      previousStatementId: supersedesId,
      taxDifferenceMinor,
      summary,
    },
  };
}

/**
 * With explicit user consent (`confirm: true` or `accept: true`), creates or updates
 * the single private May 31 OKI payment occurrence (`-tax` PLN) in `public.flow_occurrences`.
 */
export async function acceptOkiForecastInTx(
  tx: Tx,
  ctx: Ctx,
  year: number,
  body: AcceptOkiForecastBodyDto,
): Promise<{
  readonly statusCode: 200 | 201;
  readonly body: AcceptOkiForecastResponseDto;
  readonly scope: Scope;
}> {
  assertValidOkiYear(year);
  await assertWriterRole(tx);
  await assertOkiEnabled(tx);

  if (body.confirm !== true && body.accept !== true) {
    throw new ValidationError(
      "Explicit user consent (confirm: true or accept: true) is required to schedule an OKI payment in Forecast",
      { code: "OKI_FORECAST_CONSENT_REQUIRED" },
    );
  }
  if (year < 2027) {
    throw new ValidationError(
      "Pre-2027 OKI calculations run strictly in simulation mode and cannot schedule a Forecast tax payment",
      { code: "OKI_SIMULATION_FORECAST_FORBIDDEN" },
    );
  }

  const privateScope = await resolveCallerPrivateScope(tx, ctx);

  let linkedStatementId: Id | null = null;
  if (body.statementId !== undefined && body.statementId !== null) {
    if (!isUuid(body.statementId)) {
      throw new ValidationError("Invalid statementId: expected UUID", {
        code: "INVALID_UUID",
      });
    }
    const stmtRes = await tx.client.query<{ id: Id; year: number }>(
      `SELECT id, year
       FROM public.oki_statements
       WHERE id = $1::uuid
       LIMIT 1`,
      [body.statementId],
    );
    const stmt = stmtRes.rows[0];
    if (!stmt || Number(stmt.year) !== year) {
      throw new NotFoundError("OKI statement not found in private scope", {
        code: "NOT_FOUND",
      });
    }
    const supersededRes = await tx.client.query<{ id: Id }>(
      `SELECT id
       FROM public.oki_statements
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND supersedes_id = $3::uuid
       LIMIT 1`,
      [privateScope.workspace_id, privateScope.scope_id, stmt.id],
    );
    if (supersededRes.rows.length > 0) {
      throw new ConflictError(
        "Referenced OKI statement has been superseded by a newer version",
        {
          code: "STATEMENT_SUPERSEDED",
          details: {
            statementId: stmt.id,
            supersededById: supersededRes.rows[0]!.id,
          },
        },
      );
    }
    linkedStatementId = stmt.id;
  }

  const { report, response: summary } = await getOkiYearSummaryDetail(
    tx,
    ctx,
    year,
    body.asOf ? { asOf: body.asOf } : {},
  );
  if (!report.complete) {
    throw new ValidationError(
      "Cannot schedule OKI tax payment while annual calculation is incomplete",
      { code: "OKI_FORECAST_INCOMPLETE" },
    );
  }
  if (report.value === null) {
    throw new ValidationError(
      "Cannot schedule OKI tax payment while annual calculation is unavailable",
      { code: "OKI_SUMMARY_UNAVAILABLE" },
    );
  }

  if (linkedStatementId === null) {
    // Link the most recent active private statement for `year` if any exists
    const activeStmts = summary.statements
      .filter((s) => s.isActive)
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) ||
          b.version - a.version ||
          b.id.localeCompare(a.id),
      );
    linkedStatementId = activeStmts[0]?.id ?? null;
  }

  const paymentDeadline = `${String(year + 1).padStart(4, "0")}-05-31` as Day;
  const occurrenceKey = `oki:${year}:${paymentDeadline}`;
  const taxMinor = report.value.annual.tax;

  const existingRes = await tx.client.query<{
    id: string;
    state: "planned" | "paid" | "cancelled";
  }>(
    `SELECT id, state
     FROM public.flow_occurrences
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND oki_tax_year = $3::integer
     LIMIT 1
     FOR UPDATE`,
    [privateScope.workspace_id, privateScope.scope_id, year],
  );
  const existing = existingRes.rows[0];

  if (existing && existing.state === "paid") {
    throw new ConflictError(
      "OKI tax payment occurrence for this year is already paid and cannot be overwritten",
      { code: "OCCURRENCE_ALREADY_PAID" },
    );
  }

  type OccDbRow = {
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    occurrence_key: string;
    due_on: string;
    amount_minor: string;
    currency: string;
    state: "planned" | "paid" | "cancelled";
    scheduled_flow_id: string | null;
    subscription_id: string | null;
    loan_id: string | null;
    oki_statement_id: string | null;
    oki_tax_year: number | null;
    transaction_id: string | null;
    created_at: Date | string;
    updated_at: Date | string;
    revision: string;
  };

  if (taxMinor <= 0n) {
    if (existing && existing.state === "planned") {
      const cancelRes = await tx.client.query<OccDbRow>(
        `UPDATE public.flow_occurrences
         SET state = 'cancelled',
             oki_statement_id = $4::uuid,
             updated_at = now(),
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid
         RETURNING
           id, workspace_id, scope_id, owner_user_id, visibility,
           occurrence_key, due_on::text AS due_on, amount_minor::text AS amount_minor,
           currency, state, scheduled_flow_id, subscription_id, loan_id,
           oki_statement_id, oki_tax_year, transaction_id,
           created_at, updated_at, revision::text AS revision`,
        [
          privateScope.workspace_id,
          privateScope.scope_id,
          existing.id,
          linkedStatementId,
        ],
      );
      return {
        statusCode: 200,
        scope: privateScope,
        body: {
          action: "cancelled",
          year,
          paymentDeadline,
          taxMinor: "0",
          occurrence: mapFlowOccurrenceRecordDto(cancelRes.rows[0]!),
        },
      };
    }
    throw new ValidationError(
      "No positive OKI asset-value tax is due for this year",
      { code: "OKI_NO_TAX_DUE" },
    );
  }

  const signedAmountMinor = assertPgBigInt(-taxMinor, "oki.forecast.amountMinor");

  let savedRow: OccDbRow;
  let action: "created" | "updated";
  let statusCode: 200 | 201;

  if (existing) {
    const upd = await tx.client.query<OccDbRow>(
      `UPDATE public.flow_occurrences
       SET amount_minor = $4::bigint,
           oki_statement_id = $5::uuid,
           state = 'planned',
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       RETURNING
         id, workspace_id, scope_id, owner_user_id, visibility,
         occurrence_key, due_on::text AS due_on, amount_minor::text AS amount_minor,
         currency, state, scheduled_flow_id, subscription_id, loan_id,
         oki_statement_id, oki_tax_year, transaction_id,
         created_at, updated_at, revision::text AS revision`,
      [
        privateScope.workspace_id,
        privateScope.scope_id,
        existing.id,
        signedAmountMinor.toString(10),
        linkedStatementId,
      ],
    );
    savedRow = upd.rows[0]!;
    action = "updated";
    statusCode = 200;
  } else {
    const ins = await tx.client.query<OccDbRow>(
      `INSERT INTO public.flow_occurrences (
         workspace_id, scope_id, owner_user_id, visibility,
         occurrence_key, due_on, amount_minor, currency, state,
         scheduled_flow_id, subscription_id, loan_id,
         oki_statement_id, oki_tax_year, transaction_id
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, 'private',
         $4::text, $5::date, $6::bigint, 'PLN', 'planned',
         NULL, NULL, NULL,
         $7::uuid, $8::integer, NULL
       )
       RETURNING
         id, workspace_id, scope_id, owner_user_id, visibility,
         occurrence_key, due_on::text AS due_on, amount_minor::text AS amount_minor,
         currency, state, scheduled_flow_id, subscription_id, loan_id,
         oki_statement_id, oki_tax_year, transaction_id,
         created_at, updated_at, revision::text AS revision`,
      [
        privateScope.workspace_id,
        privateScope.scope_id,
        privateScope.owner_user_id,
        occurrenceKey,
        paymentDeadline,
        signedAmountMinor.toString(10),
        linkedStatementId,
        year,
      ],
    );
    savedRow = ins.rows[0]!;
    action = "created";
    statusCode = 201;
  }

  return {
    statusCode,
    scope: privateScope,
    body: {
      action,
      year,
      paymentDeadline,
      taxMinor: taxMinor.toString(10),
      occurrence: mapFlowOccurrenceRecordDto(savedRow),
    },
  };
}

export function registerOkiRoutes(
  app: FastifyInstance,
  options: RegisterOkiRoutesOptions = {},
): void {
  const auditCfg = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route<
    unknown,
    ListOkiAccountsQueryDto,
    unknown,
    ListOkiAccountsResponseDto
  >(app, {
    method: "GET",
    path: "/oki/accounts",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "List visible Polish OKI accounts with bound taxpayer, institution, form, dates, art. 26 classifications, and active workspace members",
    tags: ["investments"],
    querySchema: ListOkiAccountsQuerySchema,
    responseSchema: ListOkiAccountsResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");
      const includeArchived = query.includeArchived === "true";

      const result = await runScoped(async (tx) => {
        await readActiveMembershipEpoch(tx);
        const { country, timezone } = await assertOkiEnabled(tx);
        const asOf: Day = query.asOf
          ? assertIsoDay(query.asOf)
          : getTodayInTimeZone(timezone);
        const canWrite = ctx.role === "owner" || ctx.role === "member";

        const membersRes = await tx.client.query<{
          user_id: string;
          role: string;
        }>(
          `SELECT user_id, role
           FROM public.memberships
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND status = 'active'
           ORDER BY created_at ASC, user_id ASC`,
        );
        const workspaceMembers: OkiWorkspaceMemberOptionDto[] = membersRes.rows
          .filter((r): r is { user_id: string; role: Role } => isRole(r.role))
          .map((r) => ({
            userId: r.user_id,
            role: r.role,
            isSelf: r.user_id === ctx.user_id,
          }));

        const scopeIds = await visibleScopes(tx, view);
        if (scopeIds.length === 0) {
          return {
            view,
            asOf,
            country,
            canWrite,
            workspaceMembers,
            accounts: [],
          } satisfies ListOkiAccountsResponseDto;
        }

        const accRes = await tx.client.query<OkiAccountWithPortfolioDbRow>(
          `SELECT
             oa.id, oa.workspace_id, oa.scope_id, oa.owner_user_id, oa.visibility,
             oa.portfolio_id, oa.taxpayer_user_id, oa.taxpayer_confirmed,
             oa.institution_name, oa.account_form,
             oa.opened_on::text AS opened_on,
             oa.closed_on::text AS closed_on,
             oa.fund_exception, oa.fund_exception_basis, oa.fund_exception_source,
             oa.notes, oa.created_at, oa.updated_at, oa.revision::text AS revision,
             p.name AS portfolio_name,
             p.currency AS portfolio_currency,
             p.archived_at AS portfolio_archived_at
           FROM public.oki_accounts AS oa
           JOIN public.portfolios AS p
             ON p.workspace_id = oa.workspace_id
            AND p.scope_id = oa.scope_id
            AND p.id = oa.portfolio_id
           WHERE oa.scope_id = ANY($1::uuid[])
             AND ($2::boolean OR p.archived_at IS NULL)
           ORDER BY oa.opened_on ASC, oa.created_at ASC, oa.id ASC`,
          [scopeIds, includeArchived],
        );

        const okiIds = accRes.rows.map((r) => r.id);
        const portfolioIds = accRes.rows.map((r) => r.portfolio_id);
        const classByAccount = await loadClassificationsForAccounts(tx, okiIds);
        const { instrumentsByPortfolio, bondsByPortfolio } =
          await loadActiveTargetsByPortfolio(tx, portfolioIds);

        const accounts: OkiAccountDetailDto[] = accRes.rows.map((row) =>
          buildOkiAccountDetailDto(
            row,
            asOf,
            classByAccount.get(row.id) ?? [],
            instrumentsByPortfolio.get(row.portfolio_id) ?? [],
            bondsByPortfolio.get(row.portfolio_id) ?? [],
          ),
        );

        return {
          view,
          asOf,
          country,
          canWrite,
          workspaceMembers,
          accounts,
        } satisfies ListOkiAccountsResponseDto;
      });

      return { statusCode: 200, body: result };
    },
  });

  registerV1Route<
    OkiAccountIdParamsDto,
    GetOkiAccountQueryDto,
    unknown,
    GetOkiAccountResponseDto
  >(app, {
    method: "GET",
    path: "/oki/accounts/:id",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Read a single Polish OKI account with taxpayer attribution and art. 26 classifications (404 on foreign or private scope)",
    tags: ["investments"],
    paramsSchema: OkiAccountIdParamsSchema,
    querySchema: GetOkiAccountQuerySchema,
    responseSchema: GetOkiAccountResponseSchema,
    handler: async ({ ctx, params, query, withScope: runScoped }) => {
      const result = await runScoped(async (tx) => {
        await readActiveMembershipEpoch(tx);
        const { timezone } = await assertOkiEnabled(tx);
        const asOf: Day = query.asOf
          ? assertIsoDay(query.asOf)
          : getTodayInTimeZone(timezone);
        const canWrite = ctx.role === "owner" || ctx.role === "member";
        const row = await loadOkiAccountByIdOrPortfolioId(tx, params.id);
        const classByAccount = await loadClassificationsForAccounts(tx, [
          row.id,
        ]);
        const { instrumentsByPortfolio, bondsByPortfolio } =
          await loadActiveTargetsByPortfolio(tx, [row.portfolio_id]);

        return {
          account: buildOkiAccountDetailDto(
            row,
            asOf,
            classByAccount.get(row.id) ?? [],
            instrumentsByPortfolio.get(row.portfolio_id) ?? [],
            bondsByPortfolio.get(row.portfolio_id) ?? [],
          ),
          asOf,
          canWrite,
        } satisfies GetOkiAccountResponseDto;
      });

      return { statusCode: 200, body: result };
    },
  });

  registerV1Route<
    OkiAccountIdParamsDto,
    unknown,
    UpdateOkiAccountBodyDto,
    UpdateOkiAccountResponseDto
  >(app, {
    method: "PATCH",
    path: "/oki/accounts/:id",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Update mutable OKI account metadata (institution, form, closing date, art. 23 ust. 5 fund exception proof, notes); bound taxpayer is immutable",
    tags: ["investments"],
    paramsSchema: OkiAccountIdParamsSchema,
    bodySchema: UpdateOkiAccountBodySchema,
    responseSchema: UpdateOkiAccountResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertOkiEnabled(tx!);

      const currentRow = await loadOkiAccountByIdOrPortfolioId(tx!, params.id, {
        forUpdate: true,
      });
      const current = mapOkiAccountRow(currentRow);

      if (current.revision !== BigInt(body.revision)) {
        throw new ConflictError("OKI account revision conflict", {
          code: "REVISION_CONFLICT",
        });
      }

      const nextInstitutionName =
        body.institutionName !== undefined
          ? body.institutionName.trim()
          : current.institutionName;
      if (nextInstitutionName.length === 0 || nextInstitutionName.length > 160) {
        throw new ValidationError(
          "OKI institutionName must be between 1 and 160 characters",
          { code: "INVALID_OKI_INSTITUTION" },
        );
      }
      assertNoCardSecretsInText(nextInstitutionName, "institutionName");

      const nextAccountForm = body.accountForm ?? current.accountForm;
      if (!isOkiAccountForm(nextAccountForm)) {
        throw new ValidationError("Invalid OKI accountForm", {
          code: "INVALID_OKI_FORM",
        });
      }

      const nextClosedOn =
        body.closedOn !== undefined
          ? body.closedOn !== null
            ? assertIsoDay(body.closedOn)
            : null
          : current.closedOn;
      if (nextClosedOn !== null && nextClosedOn < current.openedOn) {
        throw new ValidationError("OKI closedOn cannot precede openedOn", {
          code: "INVALID_DATE_RANGE",
        });
      }

      const nextFundException = body.fundException ?? current.fundException;
      const nextFundExceptionBasis =
        body.fundExceptionBasis !== undefined
          ? normalizeOptionalTrimmed(
              body.fundExceptionBasis,
              "fundExceptionBasis",
              200,
            )
          : current.fundExceptionBasis;
      const nextFundExceptionSource =
        body.fundExceptionSource !== undefined
          ? normalizeOptionalTrimmed(
              body.fundExceptionSource,
              "fundExceptionSource",
              200,
            )
          : current.fundExceptionSource;
      if (nextFundException && nextAccountForm !== "investment_fund") {
        throw new ValidationError(
          "Art. 23 ust. 5 fund exception is only permitted for accountForm='investment_fund'",
          { code: "INVALID_OKI_FUND_EXCEPTION" },
        );
      }
      if (
        nextFundException &&
        (!nextFundExceptionBasis || !nextFundExceptionSource)
      ) {
        throw new ValidationError(
          "Art. 23 ust. 5 fund exception requires both documented legal basis and source",
          { code: "OKI_FUND_EXCEPTION_EVIDENCE_REQUIRED" },
        );
      }

      const nextNotes =
        body.notes !== undefined
          ? normalizeOptionalTrimmed(body.notes, "notes", 500)
          : current.notes;

      const updatedRes = await tx!.client.query<OkiAccountDbRow>(
        `UPDATE public.oki_accounts
         SET institution_name = $2::text,
             account_form = $3::text,
             closed_on = $4::date,
             fund_exception = $5::boolean,
             fund_exception_basis = $6::text,
             fund_exception_source = $7::text,
             notes = $8::text,
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid
         RETURNING
           id, workspace_id, scope_id, owner_user_id, visibility,
           portfolio_id, taxpayer_user_id, taxpayer_confirmed,
           institution_name, account_form,
           opened_on::text AS opened_on,
           closed_on::text AS closed_on,
           fund_exception, fund_exception_basis, fund_exception_source,
           notes, created_at, updated_at, revision::text AS revision`,
        [
          current.id,
          nextInstitutionName,
          nextAccountForm,
          nextClosedOn,
          nextFundException,
          nextFundExceptionBasis,
          nextFundExceptionSource,
          nextNotes,
        ],
      );
      const updated = mapOkiAccountRow(updatedRes.rows[0]!);

      if (
        nextClosedOn !== current.closedOn ||
        nextFundException !== current.fundException
      ) {
        let dirtyDay: Day;
        if (nextFundException !== current.fundException) {
          dirtyDay = current.openedOn;
        } else if (current.closedOn !== null && nextClosedOn !== null) {
          dirtyDay =
            current.closedOn < nextClosedOn ? current.closedOn : nextClosedOn;
        } else {
          dirtyDay = (current.closedOn ?? nextClosedOn)!;
        }
        await recalculateScopeWealthFromDay(
          tx!,
          ctx,
          scopeFromOkiAccount(updated),
          dirtyDay,
        );
      }

      schedulePortfolioAudit(
        tx!,
        { ...auditCfg, ...getRequestAuditMeta(request) },
        {
          actor: caller.userId,
          action: OKI_AUDIT_ACTIONS.ACCOUNT_UPDATE,
          result: "success",
          scope: scopeFromOkiAccount(updated),
        },
      );

      return {
        statusCode: 200,
        body: { account: mapOkiAccountSummaryDto(updated) },
      };
    },
  });

  registerV1Route<
    OkiAccountIdParamsDto,
    unknown,
    PutOkiClassificationBodyDto,
    PutOkiClassificationResponseDto
  >(app, {
    method: "PUT",
    path: "/oki/:id/classification",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Record or update art. 26 OKI asset qualification evidence for an instrument, bond position, or cash kind; conflicts or missing confirmation evaluate to unclassified",
    tags: ["investments"],
    paramsSchema: OkiAccountIdParamsSchema,
    bodySchema: PutOkiClassificationBodySchema,
    responseSchema: PutOkiClassificationResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertOkiEnabled(tx!);

      const accountRow = await loadOkiAccountByIdOrPortfolioId(tx!, params.id, {
        forUpdate: true,
      });
      const account = mapOkiAccountRow(accountRow);

      if (!isOkiGroup(body.group)) {
        throw new ValidationError(`Invalid OKI group: '${String(body.group)}'`, {
          code: "INVALID_OKI_GROUP",
        });
      }

      const validFrom = assertIsoDay(body.validFrom);
      const validTo =
        body.validTo !== undefined && body.validTo !== null
          ? assertIsoDay(body.validTo)
          : null;
      if (validTo !== null && validTo < validFrom) {
        throw new ValidationError("validTo cannot precede validFrom", {
          code: "INVALID_DATE_RANGE",
        });
      }

      const confirmed = Boolean(body.confirmed);
      const article = normalizeOptionalTrimmed(body.article, "article", 160);
      const source = body.source.trim();
      if (source.length === 0 || source.length > 200) {
        throw new ValidationError(
          "Classification evidence source must be between 1 and 200 characters",
          { code: "INVALID_OKI_SOURCE" },
        );
      }
      assertNoCardSecretsInText(source, "source");
      const notes = normalizeOptionalTrimmed(body.notes, "notes", 500);

      if (confirmed && body.group !== "unclassified") {
        if (!article || !isArt26LegalBasis(article)) {
          throw new ValidationError(
            "Confirmed OKI asset qualification requires an explicit statutory basis referencing Art. 26 (Dz.U. 2026 poz. 1098)",
            { code: "OKI_LEGAL_BASIS_REQUIRED" },
          );
        }
      }

      let instrumentId: Id | null = null;
      let bondPositionId: Id | null = null;
      let cashKind: OkiCashKind | null = null;

      if (body.target.kind === "instrument") {
        const instRes = await tx!.client.query<{ id: string }>(
          `SELECT id FROM public.instruments WHERE id = $1::uuid LIMIT 1`,
          [body.target.instrumentId],
        );
        if (instRes.rows.length === 0) {
          throw new NotFoundError("Instrument not found", {
            code: "NOT_FOUND",
          });
        }
        instrumentId = body.target.instrumentId;
      } else if (body.target.kind === "bond_position") {
        const bondRes = await tx!.client.query<{
          id: string;
          scope_id: string;
          portfolio_id: string | null;
        }>(
          `SELECT id, scope_id, portfolio_id
           FROM public.bond_positions
           WHERE id = $1::uuid
           LIMIT 1`,
          [body.target.bondPositionId],
        );
        const bond = bondRes.rows[0];
        if (!bond) {
          throw new NotFoundError("Bond position not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        if (bond.scope_id !== account.scopeId) {
          throw new ValidationError(
            "Bond position must belong to the same scope as the OKI account",
            { code: "SCOPE_MISMATCH" },
          );
        }
        if (bond.portfolio_id !== account.portfolioId) {
          throw new ValidationError(
            bond.portfolio_id === null
              ? "Standalone bond position (not attached to this OKI portfolio) cannot be classified under an OKI account"
              : "Bond position belongs to a different portfolio than this OKI account",
            { code: "PORTFOLIO_MISMATCH" },
          );
        }
        bondPositionId = bond.id;
      } else {
        if (!isOkiCashKind(body.target.cashKind)) {
          throw new ValidationError("Invalid OKI cashKind", {
            code: "INVALID_OKI_CASH_KIND",
          });
        }
        cashKind = body.target.cashKind;
        if (!isAllowedOkiCashKindGroup(cashKind, body.group)) {
          throw new ValidationError(
            `Cash kind '${cashKind}' cannot be classified as '${body.group}' under Art. 26 (Dz.U. 2026 poz. 1098)`,
            { code: "INVALID_OKI_CASH_CLASSIFICATION" },
          );
        }
      }

      const valuationSpec = normalizeValuationSpecInput(
        body.valuationSpec,
        instrumentId,
      );

      const targetPredicateSql =
        instrumentId !== null
          ? "instrument_id = $2::uuid"
          : bondPositionId !== null
            ? "bond_position_id = $2::uuid"
            : "cash_kind = $2::text";
      const targetParam = instrumentId ?? bondPositionId ?? cashKind!;

      let prevEarliestValidFrom: Day | null = null;
      if (body.replaceExisting) {
        const minRes = await tx!.client.query<{ min_valid_from: string | null }>(
          `SELECT MIN(valid_from)::text AS min_valid_from
           FROM public.oki_classifications
           WHERE oki_account_id = $1::uuid
             AND ${targetPredicateSql}`,
          [account.id, targetParam],
        );
        if (minRes.rows[0]?.min_valid_from) {
          prevEarliestValidFrom = assertIsoDay(minRes.rows[0].min_valid_from);
        }
        await tx!.client.query(
          `DELETE FROM public.oki_classifications
           WHERE oki_account_id = $1::uuid
             AND ${targetPredicateSql}`,
          [account.id, targetParam],
        );
      }

      let savedId: Id;
      if (body.classificationId && !body.replaceExisting) {
        const existingRes = await tx!.client.query<{
          id: string;
          instrument_id: string | null;
          bond_position_id: string | null;
          cash_kind: string | null;
          valid_from: string;
          revision: string;
        }>(
          `SELECT id, instrument_id, bond_position_id, cash_kind,
                  valid_from::text AS valid_from, revision::text AS revision
           FROM public.oki_classifications
           WHERE id = $1::uuid
             AND oki_account_id = $2::uuid
           FOR UPDATE`,
          [body.classificationId, account.id],
        );
        const existing = existingRes.rows[0];
        if (!existing) {
          throw new NotFoundError(
            "OKI classification record not found on this OKI account",
            { code: "NOT_FOUND" },
          );
        }
        prevEarliestValidFrom = assertIsoDay(existing.valid_from);
        if (
          body.revision !== undefined &&
          BigInt(body.revision) !== BigInt(existing.revision)
        ) {
          throw new ConflictError("OKI classification revision conflict", {
            code: "REVISION_CONFLICT",
          });
        }
        if (
          existing.instrument_id !== instrumentId ||
          existing.bond_position_id !== bondPositionId ||
          existing.cash_kind !== cashKind
        ) {
          throw new ValidationError(
            "Cannot change target asset of an existing OKI classification record",
            { code: "OKI_CLASSIFICATION_TARGET_IMMUTABLE" },
          );
        }
        const upd = await tx!.client.query<{ id: string }>(
          `UPDATE public.oki_classifications
           SET valid_from = $3::date,
               valid_to = $4::date,
               oki_group = $5::text,
               legal_article = $6::text,
               source = $7::text,
               confirmed = $8::boolean,
               valuation_basis = $9::text,
               issue_price_minor = $10::bigint,
               nominal_minor = $11::bigint,
               issue_on = $12::date,
               maturity_on = $13::date,
               notes = $14::text,
               updated_at = now(),
               revision = revision + 1
           WHERE id = $1::uuid
             AND oki_account_id = $2::uuid
           RETURNING id`,
          [
            body.classificationId,
            account.id,
            validFrom,
            validTo,
            body.group,
            article,
            source,
            confirmed,
            valuationSpec.valuationBasis,
            valuationSpec.issuePriceMinor,
            valuationSpec.nominalMinor,
            valuationSpec.issueOn,
            valuationSpec.maturityOn,
            notes,
          ],
        );
        savedId = upd.rows[0]!.id;
      } else {
        const ins = await tx!.client.query<{ id: string }>(
          `INSERT INTO public.oki_classifications (
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             oki_account_id,
             instrument_id,
             bond_position_id,
             cash_kind,
             valid_from,
             valid_to,
             oki_group,
             legal_article,
             source,
             confirmed,
             valuation_basis,
             issue_price_minor,
             nominal_minor,
             issue_on,
             maturity_on,
             notes
           )
           VALUES (
             $1::uuid,
             $2::uuid,
             $3::uuid,
             $4::text,
             $5::uuid,
             $6::uuid,
             $7::uuid,
             $8::text,
             $9::date,
             $10::date,
             $11::text,
             $12::text,
             $13::text,
             $14::boolean,
             $15::text,
             $16::bigint,
             $17::bigint,
             $18::date,
             $19::date,
             $20::text
           )
           RETURNING id`,
          [
            account.workspaceId,
            account.scopeId,
            account.ownerUserId,
            account.visibility,
            account.id,
            instrumentId,
            bondPositionId,
            cashKind,
            validFrom,
            validTo,
            body.group,
            article,
            source,
            confirmed,
            valuationSpec.valuationBasis,
            valuationSpec.issuePriceMinor,
            valuationSpec.nominalMinor,
            valuationSpec.issueOn,
            valuationSpec.maturityOn,
            notes,
          ],
        );
        savedId = ins.rows[0]!.id;
      }

      // Reload ALL evidence rows for this target on this OKI account and evaluate effective group
      const allTargetRes = await tx!.client.query<OkiClassificationDbRow>(
        `SELECT
           oc.id,
           oc.oki_account_id,
           oc.instrument_id,
           i.symbol AS instrument_symbol,
           i.kind AS instrument_kind,
           oc.bond_position_id,
           bp.series AS bond_series,
           oc.cash_kind,
           oc.valid_from::text AS valid_from,
           oc.valid_to::text AS valid_to,
           oc.oki_group,
           oc.legal_article,
           oc.source,
           oc.confirmed,
           oc.valuation_basis,
           oc.issue_price_minor::text AS issue_price_minor,
           oc.nominal_minor::text AS nominal_minor,
           oc.issue_on::text AS issue_on,
           oc.maturity_on::text AS maturity_on,
           oc.notes,
           oc.created_at,
           oc.updated_at,
           oc.revision::text AS revision
         FROM public.oki_classifications AS oc
         LEFT JOIN public.instruments AS i
           ON i.id = oc.instrument_id
         LEFT JOIN public.bond_positions AS bp
           ON bp.workspace_id = oc.workspace_id
          AND bp.scope_id = oc.scope_id
          AND bp.id = oc.bond_position_id
         WHERE oc.oki_account_id = $1::uuid
           AND oc.${targetPredicateSql}
         ORDER BY oc.valid_from ASC, oc.created_at ASC, oc.id ASC`,
        [account.id, targetParam],
      );

      const savedRow = allTargetRes.rows.find((r) => r.id === savedId);
      if (!savedRow) {
        throw new NotFoundError("Saved OKI classification not found", {
          code: "NOT_FOUND",
        });
      }

      const evalDay = body.asOf ? assertIsoDay(body.asOf) : validFrom;
      const evidence = allTargetRes.rows.map(classificationRowToEvidence);
      const evaluation = evaluateOkiClassification(evalDay, evidence, {
        cashKind,
      });

      const dirtyDay =
        prevEarliestValidFrom !== null && prevEarliestValidFrom < validFrom
          ? prevEarliestValidFrom
          : validFrom;
      await recalculateScopeWealthFromDay(
        tx!,
        ctx,
        scopeFromOkiAccount(account),
        dirtyDay,
      );

      schedulePortfolioAudit(
        tx!,
        { ...auditCfg, ...getRequestAuditMeta(request) },
        {
          actor: caller.userId,
          action: OKI_AUDIT_ACTIONS.CLASSIFICATION_UPSERT,
          result: "success",
          scope: scopeFromOkiAccount(account),
        },
      );

      return {
        statusCode: 200,
        body: {
          classification: mapClassificationDto(savedRow),
          effectiveGroup: evaluation.group,
          conflict: evaluation.conflict,
          evidenceCount: allTargetRes.rows.length,
          asOf: evalDay,
        } satisfies PutOkiClassificationResponseDto,
      };
    },
  });

  registerV1Route<
    OkiAccountIdParamsDto,
    unknown,
    CreateOkiCashEventBodyDto,
    CreateOkiCashEventResponseDto,
    PrefetchedOkiEventFx
  >(app, {
    method: "POST",
    path: "/oki/:id/events",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Record a confirmed institution cash, post-sale receivable, or D/D+1 transfer event on an OKI account (converting foreign currencies via NBP D-1 tax fixing, returning 409 DUPLICATE_OKI_EXTERNAL_REF on duplicate externalRef, and blocking rollback on linked transactions)",
    tags: ["investments"],
    paramsSchema: OkiAccountIdParamsSchema,
    bodySchema: CreateOkiCashEventBodySchema,
    responseSchema: CreateOkiCashEventResponseSchema,
    prepare: async ({ body }) =>
      resolveOkiEventTaxFxOutsideTx(
        assertIsoDay(body.eventDay),
        body.currency,
        options.fxOptions,
      ),
    handler: async ({ request, ctx, params, body, tx, prepared }) => {
      const caller = await assertWriterRole(tx!);
      await assertOkiEnabled(tx!);

      const accountRow = await loadOkiAccountByIdOrPortfolioId(tx!, params.id, {
        forUpdate: true,
      });
      const account = mapOkiAccountRow(accountRow);

      const created = await createOkiCashEventInTx({
        tx: tx!,
        account,
        body,
        prefetchedFx: prepared?.fxQuote ?? null,
      });

      const dirtyDays: Day[] = [created.eventDay];
      if (created.lastValuationDay !== null) {
        dirtyDays.push(created.lastValuationDay);
      }
      if (created.transactionId !== null) {
        const txDayRes = await tx!.client.query<{ booked_on: string }>(
          `SELECT booked_on::text AS booked_on
           FROM public.transactions
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           LIMIT 1`,
          [account.workspaceId, account.scopeId, created.transactionId],
        );
        if (txDayRes.rows[0]?.booked_on) {
          dirtyDays.push(assertIsoDay(txDayRes.rows[0].booked_on));
        }
      }
      await recalculateScopeWealthFromDays(
        tx!,
        ctx,
        scopeFromOkiAccount(account),
        dirtyDays,
      );

      schedulePortfolioAudit(
        tx!,
        { ...auditCfg, ...getRequestAuditMeta(request) },
        {
          actor: caller.userId,
          action: OKI_AUDIT_ACTIONS.CASH_EVENT_CREATE,
          result: "success",
          scope: scopeFromOkiAccount(account),
        },
      );

      return {
        statusCode: 201,
        body: { event: created } satisfies CreateOkiCashEventResponseDto,
      };
    },
  });

  registerV1Route<
    OkiAccountIdParamsDto,
    GetOkiDaysQueryDto,
    unknown,
    GetOkiDaysResponseDto
  >(app, {
    method: "GET",
    path: "/oki/:id/days",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    idempotent: false,
    summary:
      "Read published art. 24 OKI daily group valuations, market-closed carry metadata, explicit session outages, optional daily components, and confirmed institution events for a calendar year",
    tags: ["investments"],
    paramsSchema: OkiAccountIdParamsSchema,
    querySchema: GetOkiDaysQuerySchema,
    responseSchema: GetOkiDaysResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const report = await runScoped(async (tx) => {
        await readActiveMembershipEpoch(tx);
        const { timezone } = await assertOkiEnabled(tx);
        const accountRow = await loadOkiAccountByIdOrPortfolioId(tx, params.id);
        const account = mapOkiAccountRow(accountRow);

        const defaultYear = Number.parseInt(
          getTodayInTimeZone(timezone).slice(0, 4),
          10,
        );
        const year = query.year ?? defaultYear;
        const includeComponents = query.includeComponents === "true";

        const activeRun = await resolveActiveRunForPortfolio(
          tx,
          account.portfolioId,
        );
        const isStale = activeRun
          ? await isValuationRunStaleInTx(tx, activeRun)
          : false;

        return readOkiDaysWithDetailsInTx({
          tx,
          okiAccountId: account.id,
          portfolioId: account.portfolioId,
          year,
          includeComponents,
          activeRun,
          isStale,
        });
      });

      return {
        statusCode: 200,
        body: report,
      };
    },
  });

  registerV1Route<
    OkiAccountIdParamsDto,
    GetOkiSettlementTransactionsQueryDto,
    unknown,
    GetOkiSettlementTransactionsResponseDto
  >(app, {
    method: "GET",
    path: "/oki/:id/settlement-transactions",
    scope: "read:transactions",
    moduleKey: "investments_net_worth",
    idempotent: false,
    summary:
      "List recent ordinary posted transactions on this OKI account's dedicated settlement account that are not yet linked to any OKI cash event",
    tags: ["investments"],
    paramsSchema: OkiAccountIdParamsSchema,
    querySchema: GetOkiSettlementTransactionsQuerySchema,
    responseSchema: GetOkiSettlementTransactionsResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const result = await runScoped(async (tx) => {
        await readActiveMembershipEpoch(tx);
        await assertOkiEnabled(tx);
        const accountRow = await loadOkiAccountByIdOrPortfolioId(tx, params.id);
        const account = mapOkiAccountRow(accountRow);

        const settlementRes = await tx.client.query<{
          settlement_account_id: Id | null;
          account_name: string | null;
          account_currency: string | null;
        }>(
          `SELECT p.settlement_account_id,
                  a.name AS account_name,
                  a.currency AS account_currency
           FROM public.portfolios AS p
           LEFT JOIN public.accounts AS a
             ON a.workspace_id = p.workspace_id
            AND a.scope_id = p.scope_id
            AND a.id = p.settlement_account_id
           WHERE p.workspace_id = $1::uuid
             AND p.scope_id = $2::uuid
             AND p.id = $3::uuid
           LIMIT 1`,
          [account.workspaceId, account.scopeId, account.portfolioId],
        );
        const settlement = settlementRes.rows[0];
        const settlementAccountId = settlement?.settlement_account_id ?? null;
        if (settlementAccountId === null) {
          return {
            okiAccountId: account.id,
            portfolioId: account.portfolioId,
            settlementAccountId: null,
            settlementAccountName: null,
            settlementAccountCurrency: null,
            transactions: [],
          } satisfies GetOkiSettlementTransactionsResponseDto;
        }

        const fromDay = query.from ? assertIsoDay(query.from) : null;
        const toDay = query.to ? assertIsoDay(query.to) : null;
        const limit = query.limit ?? 50;

        const txRowsRes = await tx.client.query<{
          id: Id;
          account_id: Id;
          booked_on: string;
          amount_minor: string;
          currency: string;
          payee: string;
          title: string;
        }>(
          `SELECT t.id,
                  t.account_id,
                  t.booked_on::text AS booked_on,
                  t.amount_minor::text AS amount_minor,
                  t.currency,
                  t.payee,
                  t.title
           FROM public.transactions AS t
           WHERE t.workspace_id = $1::uuid
             AND t.scope_id = $2::uuid
             AND t.account_id = $3::uuid
             AND t.status = 'posted'
             AND t.posting_kind = 'ordinary'
             AND ($4::date IS NULL OR t.booked_on >= $4::date)
             AND ($5::date IS NULL OR t.booked_on <= $5::date)
             AND NOT EXISTS (
               SELECT 1
               FROM public.oki_cash_events AS e
               WHERE e.workspace_id = t.workspace_id
                 AND e.scope_id = t.scope_id
                 AND e.transaction_id = t.id
             )
           ORDER BY t.booked_on DESC, t.created_at DESC, t.id DESC
           LIMIT $6::integer`,
          [
            account.workspaceId,
            account.scopeId,
            settlementAccountId,
            fromDay,
            toDay,
            limit,
          ],
        );

        const transactions: OkiSettlementTransactionCandidateDto[] =
          txRowsRes.rows.map((r) => ({
            id: r.id,
            accountId: r.account_id,
            bookedOn: assertIsoDay(r.booked_on),
            amountMinor: BigInt(r.amount_minor).toString(10),
            currency: normalizeCurrency(r.currency),
            payee: r.payee,
            title: r.title,
          }));

        return {
          okiAccountId: account.id,
          portfolioId: account.portfolioId,
          settlementAccountId,
          settlementAccountName: settlement?.account_name ?? null,
          settlementAccountCurrency: settlement?.account_currency
            ? normalizeCurrency(settlement.account_currency)
            : null,
          transactions,
        } satisfies GetOkiSettlementTransactionsResponseDto;
      });

      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route<
    OkiYearParamsDto,
    GetOkiYearSummaryQueryDto,
    unknown,
    GetOkiYearSummaryResponseDto
  >(app, {
    method: "GET",
    path: "/oki/:year",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    idempotent: false,
    summary:
      "Compute annual asset-value tax summary (OKI), dual-denominator warning, ongoing-year future-only forecast, foreign withholding, per-account breakdown, and private OKI-IN statement reconciliations",
    tags: ["investments"],
    paramsSchema: OkiYearParamsSchema,
    querySchema: GetOkiYearSummaryQuerySchema,
    responseSchema: GetOkiYearSummaryResponseSchema,
    handler: async ({ ctx, params, query, withScope: runScoped }) => {
      const { response } = await runScoped((tx) =>
        getOkiYearSummaryDetail(
          tx,
          ctx,
          params.year,
          query.asOf ? { asOf: query.asOf } : {},
        ),
      );
      return { statusCode: 200, body: response };
    },
  });

  registerV1Route<
    OkiYearParamsDto,
    unknown,
    CreateOkiStatementBodyDto,
    CreateOkiStatementResponseDto
  >(app, {
    method: "POST",
    path: "/oki/:year/statements",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Record a private versioned OKI-IN, account reconciliation, or external manual statement replacing the prior version and matching Tresorium projection without double counting",
    tags: ["investments"],
    paramsSchema: OkiYearParamsSchema,
    bodySchema: CreateOkiStatementBodySchema,
    responseSchema: CreateOkiStatementResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const { response, scope } = await createOkiStatementInTx(
        tx!,
        ctx,
        params.year,
        body,
      );
      schedulePortfolioAudit(
        tx!,
        { ...auditCfg, ...getRequestAuditMeta(request) },
        {
          actor: ctx.user_id,
          action: OKI_AUDIT_ACTIONS.STATEMENT_CREATE,
          result: "success",
          scope,
        },
      );
      return { statusCode: 201, body: response };
    },
  });

  registerV1Route<
    OkiStatementIdParamsDto,
    unknown,
    unknown,
    GetOkiStatementResponseDto
  >(app, {
    method: "GET",
    path: "/oki/:year/statements/:id",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    idempotent: false,
    summary:
      "Read a single private OKI-IN or external reconciliation statement (404 for another workspace user or non-matching year)",
    tags: ["investments"],
    paramsSchema: OkiStatementIdParamsSchema,
    responseSchema: GetOkiStatementResponseSchema,
    handler: async ({ ctx, params, withScope: runScoped }) => {
      const statement = await runScoped(async (tx) => {
        const { response } = await getOkiYearSummaryDetail(tx, ctx, params.year);
        const found = response.statements.find((s) => s.id === params.id);
        if (!found) {
          throw new NotFoundError("OKI statement not found in private scope", {
            code: "NOT_FOUND",
          });
        }
        return found;
      });
      return { statusCode: 200, body: { statement } };
    },
  });

  registerV1Route<
    OkiYearParamsDto,
    unknown,
    AcceptOkiForecastBodyDto,
    AcceptOkiForecastResponseDto
  >(app, {
    method: "POST",
    path: "/oki/:year/forecast",
    scope: "write:transactions",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "With explicit user consent, create or update the single private May 31 asset-value tax payment occurrence in Forecast without duplicating rows across statement revisions",
    tags: ["investments"],
    paramsSchema: OkiYearParamsSchema,
    bodySchema: AcceptOkiForecastBodySchema,
    responseSchema: AcceptOkiForecastResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const { statusCode, body: resBody, scope } = await acceptOkiForecastInTx(
        tx!,
        ctx,
        params.year,
        body,
      );
      schedulePortfolioAudit(
        tx!,
        { ...auditCfg, ...getRequestAuditMeta(request) },
        {
          actor: ctx.user_id,
          action: OKI_AUDIT_ACTIONS.FORECAST_ACCEPT,
          result: "success",
          scope,
        },
      );
      return { statusCode, body: resBody };
    },
  });
}
