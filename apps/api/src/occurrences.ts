import {
  type CreateFlowOccurrenceBodyDto,
  CreateFlowOccurrenceBodySchema,
  FlowOccurrenceIdParamsSchema,
  type FlowOccurrenceRecordDto,
  FlowOccurrenceResponseSchema,
  type ListFlowOccurrencesQueryDto,
  ListFlowOccurrencesQuerySchema,
  type ListFlowOccurrencesResponseDto,
  ListFlowOccurrencesResponseSchema,
  type MatchFlowOccurrenceBodyDto,
  MatchFlowOccurrenceBodySchema,
  type VehicleDeadlineCategoryDto,
  type VehicleDeadlineItemDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  buildOccurrenceKey,
  ConflictError,
  type ContractDecision,
  type ContractKind,
  type ContractNoticeUnit,
  type Ctx,
  type Day,
  type Due,
  type DueState,
  enabled,
  ForbiddenError,
  type Id,
  isRole,
  isUuid,
  mergeDue,
  NotFoundError,
  normalizeCurrency,
  type Period,
  projectScheduledFlowDates,
  type Role,
  type ScheduledFlowCadence,
  type ScheduledFlowKind,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  validateNoticeWindow,
  type Visibility,
} from "@tresorium/core";
import { assertScope, registerAfterCommit, type Tx } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { loadLoanDue, loadReconstructedScopeLoanActivity } from "./assets.js";
import {
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { registerV1Route } from "./routes.js";
import {
  computeContractPaymentEffectiveEnd,
  loadContractDueWithMeta,
  loadContractObligationEndsByScheduledFlow,
  loadContractObligationEndsBySubscription,
} from "./contractJobs.js";
import { loadSubscriptionDue } from "./subscriptions.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

const FLOW_OCCURRENCE_CREATE_AUDIT_ACTION = "flow_occurrence.create";
const FLOW_OCCURRENCE_MATCH_AUDIT_ACTION = "flow_occurrence.match";

export interface OccurrenceAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface RegisterOccurrenceRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

export interface ResolvedDueOccurrence extends Due {
  readonly scopeId: Id;
  readonly occurrenceId: Id | null;
  readonly label: string;
  readonly scheduledFlowId: Id | null;
  readonly subscriptionId: Id | null;
  readonly loanId: Id | null;
  readonly okiStatementId: Id | null;
  readonly okiTaxYear: number | null;
  readonly contractPaymentId: Id | null;
  readonly rentDueId: Id | null;
  readonly businessReserveId: Id | null;
  readonly transactionId: Id | null;
  readonly revision: string | null;
}

interface FlowOccurrenceDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly occurrence_key: string;
  readonly due_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly state: DueState;
  readonly scheduled_flow_id: string | null;
  readonly subscription_id: string | null;
  readonly loan_id: string | null;
  readonly oki_statement_id: string | null;
  readonly oki_tax_year: number | null;
  readonly contract_payment_id?: string | null;
  readonly rent_due_id?: string | null;
  readonly business_reserve_id?: string | null;
  readonly transaction_id: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface FlowOccurrenceJoinedRow extends FlowOccurrenceDbRow {
  readonly scheduled_flow_label: string | null;
  readonly scheduled_flow_status: string | null;
  readonly subscription_label: string | null;
  readonly subscription_status: string | null;
  readonly loan_name: string | null;
  readonly loan_archived_at: Date | string | null;
  readonly loan_closed_at: Date | string | null;
  readonly loan_current_balance_minor: string | null;
  readonly loan_remaining_months: number | null;
  readonly cancelled_at_loan_close: boolean | null;
  readonly contract_payment_label: string | null;
  readonly contract_payment_active: boolean | null;
  readonly contract_archived_at: Date | string | null;
  readonly cp_subscription_id: string | null;
  readonly cp_scheduled_flow_id: string | null;
  readonly cp_inherit_contract_subscription: boolean | null;
  readonly cp_ends_on: string | null;
  readonly cp_obligation_ends_on: string | null;
  readonly ct_subscription_id: string | null;
  readonly ct_verified: boolean | null;
  readonly ct_ends_on: string | null;
  readonly ct_auto_renew: boolean | null;
  readonly ct_notice_sent_on: string | null;
  readonly ct_notice_confirmed_on: string | null;
  readonly ct_decision: ContractDecision | null;
  readonly rent_due_asset_id: string | null;
  readonly rent_due_property_name: string | null;
  readonly rent_due_property_archived_at: Date | string | null;
  readonly business_reserve_kind?: string | null;
}

interface CallerContext {
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}

const FLOW_OCCURRENCE_SELECT_SQL = `
  SELECT
    fo.id,
    fo.workspace_id,
    fo.scope_id,
    fo.owner_user_id,
    fo.visibility,
    fo.occurrence_key,
    fo.due_on::text AS due_on,
    fo.amount_minor::text AS amount_minor,
    fo.currency,
    fo.state,
    fo.scheduled_flow_id,
    fo.subscription_id,
    fo.loan_id,
    fo.oki_statement_id,
    fo.oki_tax_year,
    fo.contract_payment_id,
    fo.rent_due_id,
    fo.business_reserve_id,
    fo.transaction_id,
    fo.created_at,
    fo.updated_at,
    fo.revision::text AS revision
  FROM public.flow_occurrences AS fo
`;

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  const rawUa = request.headers["user-agent"];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(ua),
  };
}

function scheduleOccurrenceAudit(
  tx: Tx,
  options: OccurrenceAuditOptions,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  registerAfterCommit(tx, async () => {
    try {
      await audit(
        {
          actor: params.actor,
          action: params.action,
          result: params.result,
          ip: sanitizeAuditIp(options.auditIp),
          userAgent: sanitizeAuditUserAgent(options.auditUserAgent),
          at: new Date().toISOString(),
          scope: params.scope ?? null,
        },
        options.auditDb ? { db: options.auditDb } : {},
      );
    } catch {
      // Post-commit audit logging must not break already-committed requests
    }
  });
}

async function readCallerContext(tx: Tx): Promise<CallerContext> {
  const res = await tx.client.query<{
    workspace_id: string | null;
    user_id: string | null;
    role: string | null;
  }>(
    `SELECT
       app_rls.ctx_workspace_id()::text AS workspace_id,
       app_rls.ctx_user_id()::text AS user_id,
       app_rls.ctx_role() AS role`,
  );
  const row = res.rows[0];
  if (
    !row?.workspace_id ||
    !row.user_id ||
    !row.role ||
    !isUuid(row.workspace_id) ||
    !isUuid(row.user_id) ||
    !isRole(row.role)
  ) {
    throw new ForbiddenError("Invalid active workspace scope context", {
      code: "FORBIDDEN_SCOPE_CONTEXT",
    });
  }
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    role: row.role,
  };
}

async function assertWriterRole(tx: Tx): Promise<CallerContext> {
  const caller = await readCallerContext(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    throw new ForbiddenError(
      "Viewers cannot create or match forecast flow occurrences",
      { code: "FORBIDDEN" },
    );
  }
  return caller;
}

export function mapFlowOccurrenceRecordDto(
  row: FlowOccurrenceDbRow,
): FlowOccurrenceRecordDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    occurrenceKey: row.occurrence_key,
    dueOn: assertIsoDay(String(row.due_on).slice(0, 10)),
    amountMinor: assertPgBigInt(
      BigInt(row.amount_minor),
      "flow_occurrences.amount_minor",
    ).toString(10),
    currency: normalizeCurrency(row.currency),
    state: row.state,
    scheduledFlowId: row.scheduled_flow_id,
    subscriptionId: row.subscription_id,
    loanId: row.loan_id,
    okiStatementId: row.oki_statement_id,
    okiTaxYear:
      row.oki_tax_year !== null && row.oki_tax_year !== undefined
        ? Number(row.oki_tax_year)
        : null,
    contractPaymentId: row.contract_payment_id ?? null,
    rentDueId: row.rent_due_id ?? null,
    businessReserveId: row.business_reserve_id ?? null,
    transactionId: row.transaction_id,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function isLinkedScheduledFlowActive(
  row: FlowOccurrenceJoinedRow,
  scheduledFlowObligationEnds: ReadonlyMap<Id, Day>,
): boolean {
  if (
    row.scheduled_flow_id === null ||
    row.scheduled_flow_status !== "active"
  ) {
    return false;
  }
  const cutoff = scheduledFlowObligationEnds.get(row.scheduled_flow_id);
  if (cutoff !== undefined) {
    const due = assertIsoDay(String(row.due_on).slice(0, 10));
    if (due > cutoff) {
      return false;
    }
  }
  return true;
}

function isLinkedSubscriptionActive(
  row: FlowOccurrenceJoinedRow,
  subscriptionObligationEnds: ReadonlyMap<Id, Day>,
): boolean {
  if (row.subscription_id === null || row.subscription_status !== "active") {
    return false;
  }
  const cutoff = subscriptionObligationEnds.get(row.subscription_id);
  if (cutoff !== undefined) {
    const due = assertIsoDay(String(row.due_on).slice(0, 10));
    if (due > cutoff) {
      return false;
    }
  }
  return true;
}

function isLinkedLoanActive(
  row: FlowOccurrenceJoinedRow,
  reconstructedActiveLoanIds: ReadonlySet<Id> | null = null,
): boolean {
  if (row.loan_id === null || row.loan_archived_at !== null) {
    return false;
  }
  if (reconstructedActiveLoanIds !== null) {
    return reconstructedActiveLoanIds.has(row.loan_id);
  }
  return (
    row.loan_closed_at === null &&
    row.loan_current_balance_minor !== null &&
    BigInt(row.loan_current_balance_minor) > 0n &&
    row.loan_remaining_months !== null &&
    Number(row.loan_remaining_months) > 0
  );
}

function isLinkedContractPaymentActive(
  row: FlowOccurrenceJoinedRow,
  contractsModuleEnabled: boolean,
): boolean {
  if (
    !contractsModuleEnabled ||
    row.contract_payment_id == null ||
    row.contract_payment_active !== true ||
    row.contract_archived_at !== null ||
    row.ct_verified !== true
  ) {
    return false;
  }
  const effectiveEnd = computeContractPaymentEffectiveEnd({
    obligationEndsOn:
      row.cp_obligation_ends_on !== null &&
      row.cp_obligation_ends_on !== undefined
        ? assertIsoDay(String(row.cp_obligation_ends_on).slice(0, 10))
        : null,
    paymentEndsOn:
      row.cp_ends_on !== null && row.cp_ends_on !== undefined
        ? assertIsoDay(String(row.cp_ends_on).slice(0, 10))
        : null,
    contractEndsOn:
      row.ct_ends_on !== null && row.ct_ends_on !== undefined
        ? assertIsoDay(String(row.ct_ends_on).slice(0, 10))
        : null,
    autoRenew: Boolean(row.ct_auto_renew),
    noticeSentOn:
      row.ct_notice_sent_on !== null && row.ct_notice_sent_on !== undefined
        ? assertIsoDay(String(row.ct_notice_sent_on).slice(0, 10))
        : null,
    noticeConfirmedOn:
      row.ct_notice_confirmed_on !== null &&
      row.ct_notice_confirmed_on !== undefined
        ? assertIsoDay(String(row.ct_notice_confirmed_on).slice(0, 10))
        : null,
    decision: row.ct_decision ?? "undecided",
  });
  if (effectiveEnd !== null) {
    const due = assertIsoDay(String(row.due_on).slice(0, 10));
    if (due > effectiveEnd) {
      return false;
    }
  }
  return true;
}

function isLinkedRentDueActive(
  row: FlowOccurrenceJoinedRow,
  assetCostsModuleEnabled: boolean,
): boolean {
  return (
    assetCostsModuleEnabled &&
    row.rent_due_id != null &&
    row.rent_due_asset_id != null &&
    row.rent_due_property_archived_at === null
  );
}

function isLinkedBusinessReserveActive(
  row: FlowOccurrenceJoinedRow,
  businessModuleEnabled: boolean,
): boolean {
  return businessModuleEnabled && row.business_reserve_id != null;
}

function hasAnyActiveLinkedSource(
  row: FlowOccurrenceJoinedRow,
  contractsModuleEnabled: boolean,
  assetCostsModuleEnabled: boolean,
  businessModuleEnabled: boolean,
  scheduledFlowObligationEnds: ReadonlyMap<Id, Day>,
  subscriptionObligationEnds: ReadonlyMap<Id, Day>,
  reconstructedActiveLoanIds: ReadonlySet<Id> | null = null,
): boolean {
  if (row.oki_statement_id !== null || row.oki_tax_year !== null) {
    return true;
  }
  const hasKnownSourceLink =
    row.scheduled_flow_id !== null ||
    row.subscription_id !== null ||
    row.loan_id !== null ||
    row.contract_payment_id != null ||
    row.rent_due_id != null ||
    row.business_reserve_id != null;
  // Preserve future extension source columns (e.g. Wave B/C) until they
  // add their own active-source joins.
  if (!hasKnownSourceLink) {
    return true;
  }
  return (
    isLinkedScheduledFlowActive(row, scheduledFlowObligationEnds) ||
    isLinkedSubscriptionActive(row, subscriptionObligationEnds) ||
    isLinkedLoanActive(row, reconstructedActiveLoanIds) ||
    isLinkedContractPaymentActive(row, contractsModuleEnabled) ||
    isLinkedRentDueActive(row, assetCostsModuleEnabled) ||
    isLinkedBusinessReserveActive(row, businessModuleEnabled)
  );
}

function resolvePersistedPrimarySource(
  row: FlowOccurrenceJoinedRow,
  contractsModuleEnabled: boolean,
  assetCostsModuleEnabled: boolean,
  scheduledFlowObligationEnds: ReadonlyMap<Id, Day>,
  subscriptionObligationEnds: ReadonlyMap<Id, Day>,
  reconstructedActiveLoanIds: ReadonlySet<Id> | null = null,
): {
  readonly source: string;
  readonly sourceId: Id;
} {
  if (row.oki_statement_id !== null || row.oki_tax_year !== null) {
    return { source: "oki", sourceId: row.oki_statement_id ?? row.id };
  }
  if (row.state === "planned") {
    if (isLinkedSubscriptionActive(row, subscriptionObligationEnds)) {
      return { source: "subscription", sourceId: row.subscription_id! };
    }
    if (isLinkedContractPaymentActive(row, contractsModuleEnabled)) {
      return { source: "contract", sourceId: row.contract_payment_id! };
    }
    if (isLinkedRentDueActive(row, assetCostsModuleEnabled)) {
      return { source: "rent_due", sourceId: row.rent_due_id! };
    }
    if (row.business_reserve_id != null) {
      return { source: "business_reserve", sourceId: row.business_reserve_id };
    }
    if (isLinkedLoanActive(row, reconstructedActiveLoanIds)) {
      return { source: "loan", sourceId: row.loan_id! };
    }
    if (isLinkedScheduledFlowActive(row, scheduledFlowObligationEnds)) {
      return { source: "scheduled_flow", sourceId: row.scheduled_flow_id! };
    }
  }
  if (row.subscription_id !== null) {
    return { source: "subscription", sourceId: row.subscription_id };
  }
  if (row.contract_payment_id != null) {
    return { source: "contract", sourceId: row.contract_payment_id };
  }
  if (row.rent_due_id != null) {
    return { source: "rent_due", sourceId: row.rent_due_id };
  }
  if (row.business_reserve_id != null) {
    return { source: "business_reserve", sourceId: row.business_reserve_id };
  }
  if (row.loan_id !== null) {
    return { source: "loan", sourceId: row.loan_id };
  }
  if (row.scheduled_flow_id !== null) {
    return { source: "scheduled_flow", sourceId: row.scheduled_flow_id };
  }
  return { source: "flow_occurrence", sourceId: row.id };
}

function resolvePersistedLabel(row: FlowOccurrenceJoinedRow): string {
  if (row.oki_tax_year !== null && row.oki_tax_year !== undefined) {
    return `Asset value tax (${row.oki_tax_year})`;
  }
  if (row.rent_due_id != null && row.rent_due_property_name != null) {
    return `Rent · ${row.rent_due_property_name}`;
  }
  if (row.business_reserve_id != null && row.business_reserve_kind != null) {
    return `Business reserve · ${row.business_reserve_kind.toUpperCase()}`;
  }
  return (
    row.subscription_label ??
    row.contract_payment_label ??
    row.loan_name ??
    row.scheduled_flow_label ??
    row.occurrence_key
  );
}

// =============================================================================
// 1. Unified Scoped Due Loader (`loadDue` & `loadDueWithMeta`)
// =============================================================================

/**
 * Loads all persisted `flow_occurrences` plus projected active `scheduled_flows`
 * (deriving sign from `kind`), active `subscriptions`, and remaining `loans`
 * installments inside a single `scope` and half-open `period` (`[from, to)`),
 * merging strictly by `(key, due)` via `mergeDue` BEFORE FX conversion.
 */
export async function loadDueWithMeta(
  tx: Tx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
  period: Period,
  options: { readonly excludeTransactionIds?: readonly Id[] } = {},
): Promise<ResolvedDueOccurrence[]> {
  if (!isUuid(scope.workspace_id) || !isUuid(scope.scope_id)) {
    throw new ValidationError("Invalid scope identifiers for loadDue", {
      code: "INVALID_SCOPE",
    });
  }
  const excludedTxIds = [
    ...new Set((options.excludeTransactionIds ?? []).filter((id) => isUuid(id))),
  ];
  const excludedTxIdSet = new Set<string>(excludedTxIds);
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError(
      "Period 'from' must strictly precede 'to' ([from, to))",
      { code: "INVALID_DATE_RANGE" },
    );
  }
  const safePeriod: Period = { from, to };
  const contractsModuleEnabled = await enabled(tx, "contracts");
  const assetCostsModuleEnabled = await enabled(tx, "asset_costs");
  const businessModuleEnabled = await enabled(tx, "business");
  const scheduledFlowObligationEnds = contractsModuleEnabled
    ? await loadContractObligationEndsByScheduledFlow(tx, scope)
    : new Map<Id, Day>();
  const subscriptionObligationEnds = contractsModuleEnabled
    ? await loadContractObligationEndsBySubscription(tx, scope)
    : new Map<Id, Day>();
  const loanActivity =
    excludedTxIds.length > 0
      ? await loadReconstructedScopeLoanActivity(tx, [scope.scope_id], excludedTxIds)
      : null;
  // Persisted materialized loan occurrences carry their own explicit due_on and
  // amount_minor, so they remain active whenever the loan is open under allowance
  // reconstruction (even when a closed loan's virtual remainingMonths is unknown).
  const reconstructedActiveLoanIds = loanActivity
    ? loanActivity.openLoanIds
    : null;

  // 1. Persisted flow_occurrences inside [from, to)
  const persistedRes = await tx.client.query<FlowOccurrenceJoinedRow>(
    `SELECT
       fo.id,
       fo.workspace_id,
       fo.scope_id,
       fo.owner_user_id,
       fo.visibility,
       fo.occurrence_key,
       fo.due_on::text AS due_on,
       fo.amount_minor::text AS amount_minor,
       fo.currency,
       fo.state,
       fo.scheduled_flow_id,
       fo.subscription_id,
       fo.loan_id,
       fo.oki_statement_id,
       fo.oki_tax_year,
       fo.contract_payment_id,
       fo.rent_due_id,
       fo.business_reserve_id,
       fo.transaction_id,
       fo.created_at,
       fo.updated_at,
       fo.revision::text AS revision,
       sf.label AS scheduled_flow_label,
       sf.status AS scheduled_flow_status,
       sub.label AS subscription_label,
       sub.status AS subscription_status,
       ln.name AS loan_name,
       ln.archived_at AS loan_archived_at,
       ln.closed_at AS loan_closed_at,
       ln.current_balance_minor::text AS loan_current_balance_minor,
       ln.remaining_months AS loan_remaining_months,
       (
         fo.state = 'cancelled'
         AND fo.revision >= 2
         AND ln.closed_at IS NOT NULL
         AND (
           fo.updated_at = ln.closed_at
           OR (
             fo.xmin::text::bigint >= 3
             AND fo.xmin = ln.xmin
             AND fo.updated_at > fo.created_at
             AND fo.updated_at >= ln.closed_at - interval '5 seconds'
             AND fo.updated_at <= ln.closed_at + interval '5 seconds'
           )
         )
       ) AS cancelled_at_loan_close,
       cp.label AS contract_payment_label,
       cp.active AS contract_payment_active,
       ct.archived_at AS contract_archived_at,
       cp.subscription_id AS cp_subscription_id,
       cp.scheduled_flow_id AS cp_scheduled_flow_id,
       cp.inherit_contract_subscription AS cp_inherit_contract_subscription,
       cp.ends_on::text AS cp_ends_on,
       cp.obligation_ends_on::text AS cp_obligation_ends_on,
       ct.subscription_id AS ct_subscription_id,
       ct.verified AS ct_verified,
       ct.ends_on::text AS ct_ends_on,
       ct.auto_renew AS ct_auto_renew,
       ct.notice_sent_on::text AS ct_notice_sent_on,
       ct.notice_confirmed_on::text AS ct_notice_confirmed_on,
       ct.decision AS ct_decision,
       rd.asset_id AS rent_due_asset_id,
       rp.name AS rent_due_property_name,
       rp.archived_at AS rent_due_property_archived_at,
       br.kind AS business_reserve_kind
     FROM public.flow_occurrences AS fo
     LEFT JOIN public.scheduled_flows AS sf
       ON sf.workspace_id = fo.workspace_id
      AND sf.scope_id = fo.scope_id
      AND sf.id = fo.scheduled_flow_id
     LEFT JOIN public.subscriptions AS sub
       ON sub.workspace_id = fo.workspace_id
      AND sub.scope_id = fo.scope_id
      AND sub.id = fo.subscription_id
     LEFT JOIN public.loans AS ln
       ON ln.workspace_id = fo.workspace_id
      AND ln.scope_id = fo.scope_id
      AND ln.id = fo.loan_id
     LEFT JOIN public.contract_payments AS cp
       ON cp.workspace_id = fo.workspace_id
      AND cp.scope_id = fo.scope_id
      AND cp.id = fo.contract_payment_id
     LEFT JOIN public.contracts AS ct
       ON ct.workspace_id = cp.workspace_id
      AND ct.scope_id = cp.scope_id
      AND ct.id = cp.contract_id
     LEFT JOIN public.rent_dues AS rd
       ON rd.workspace_id = fo.workspace_id
      AND rd.scope_id = fo.scope_id
      AND rd.id = fo.rent_due_id
     LEFT JOIN public.properties AS rp
       ON rp.workspace_id = rd.workspace_id
      AND rp.scope_id = rd.scope_id
      AND rp.id = rd.asset_id
     LEFT JOIN public.business_reserves AS br
       ON br.workspace_id = fo.workspace_id
      AND br.scope_id = fo.scope_id
      AND br.id = fo.business_reserve_id
     WHERE fo.workspace_id = $1::uuid
       AND fo.scope_id = $2::uuid
       AND fo.due_on >= $3::date
       AND fo.due_on < $4::date
     ORDER BY fo.due_on ASC, fo.occurrence_key ASC, fo.id ASC`,
    [scope.workspace_id, scope.scope_id, from, to],
  );

  // Maps from (source FK, due_on) -> canonical persisted occurrence_key so linked
  // sources (and any legacy/crafted duplicate rows sharing a source FK on the same
  // due_on under distinct keys) collapse deterministically under mergeDue!
  const keyByScheduledFlow = new Map<string, string>();
  const keyBySubscription = new Map<string, string>();
  const keyByLoan = new Map<string, string>();
  const keyByContractPayment = new Map<string, string>();
  const persistedByGroup = new Map<string, FlowOccurrenceJoinedRow>();
  const labelByGroup = new Map<string, string>();
  const scheduledFlowIdByGroup = new Map<string, Id>();
  const subscriptionIdByGroup = new Map<string, Id>();
  const contractPaymentIdByGroup = new Map<string, Id>();

  const rawDue: Due[] = [];

  const STATE_RANK: Readonly<Record<DueState, number>> = {
    planned: 1,
    cancelled: 2,
    paid: 3,
  };

  // Reconstruct partial/full rent_due settlements accurately when excluded
  // allowance transactions exist, because rent_receipts mutate flow_occurrences
  // amount_minor to arrearsMinor on partial receipt and reset to dueMinor on full settlement.
  const rentReconstructionByDueId = new Map<
    Id,
    {
      readonly dueMinor: bigint;
      readonly eligibleReceivedMinor: bigint;
      readonly hasExcludedRentReceipt: boolean;
    }
  >();
  if (excludedTxIds.length > 0) {
    const rentDueIds = [
      ...new Set(
        persistedRes.rows
          .map((r) => r.rent_due_id)
          .filter((id): id is Id => id !== null && id !== undefined),
      ),
    ];
    if (rentDueIds.length > 0) {
      const rentRes = await tx.client.query<{
        rent_due_id: string;
        due_minor: string;
        eligible_received_minor: string;
        has_excluded_rent_receipt: boolean;
      }>(
        `SELECT
           rd.id AS rent_due_id,
           rd.minor::text AS due_minor,
           COALESCE(
             SUM(
               CASE
                 WHEN rr.classification = 'rent'
                   AND NOT (rr.transaction_id = ANY($3::uuid[]))
                 THEN rr.minor
                 ELSE 0
               END
             ),
             0
           )::text AS eligible_received_minor,
           COALESCE(
             BOOL_OR(
               rr.classification = 'rent'
               AND rr.transaction_id = ANY($3::uuid[])
             ),
             false
           ) AS has_excluded_rent_receipt
         FROM public.rent_dues AS rd
         LEFT JOIN public.rent_receipts AS rr
           ON rr.workspace_id = rd.workspace_id
          AND rr.scope_id = rd.scope_id
          AND rr.due_id = rd.id
         WHERE rd.workspace_id = $1::uuid
           AND rd.scope_id = $2::uuid
           AND rd.id = ANY($4::uuid[])
         GROUP BY rd.id, rd.minor`,
        [scope.workspace_id, scope.scope_id, excludedTxIds, rentDueIds],
      );
      for (const rr of rentRes.rows) {
        rentReconstructionByDueId.set(rr.rent_due_id, {
          dueMinor: assertPgBigInt(BigInt(rr.due_minor), "rent_dues.minor"),
          eligibleReceivedMinor: assertPgBigInt(
            BigInt(rr.eligible_received_minor),
            "rent_receipts eligible sum",
          ),
          hasExcludedRentReceipt: Boolean(rr.has_excluded_rent_receipt),
        });
      }
    }
  }

  // Group active persisted rows by due_on and unify any connected components that
  // share a non-null (scheduled_flow_id | subscription_id | loan_id) onto one
  // deterministic canonical key (minimum occurrence_key ASC).
  const activePersistedByDue = new Map<Day, FlowOccurrenceJoinedRow[]>();
  for (const row of persistedRes.rows) {
    let effectiveRow: FlowOccurrenceJoinedRow = row;
    const rentInfo =
      row.rent_due_id != null
        ? rentReconstructionByDueId.get(row.rent_due_id) ?? null
        : null;
    if (
      rentInfo !== null &&
      row.state !== "cancelled" &&
      (rentInfo.hasExcludedRentReceipt ||
        (row.transaction_id !== null &&
          excludedTxIdSet.has(row.transaction_id)))
    ) {
      const eligibleArrears =
        rentInfo.dueMinor > rentInfo.eligibleReceivedMinor
          ? rentInfo.dueMinor - rentInfo.eligibleReceivedMinor
          : 0n;
      if (eligibleArrears > 0n) {
        effectiveRow = {
          ...row,
          state: "planned",
          transaction_id: null,
          amount_minor: eligibleArrears.toString(10),
        };
      } else {
        effectiveRow = {
          ...row,
          state: "paid",
          transaction_id:
            row.transaction_id !== null &&
            excludedTxIdSet.has(row.transaction_id)
              ? null
              : row.transaction_id,
          amount_minor: rentInfo.dueMinor.toString(10),
        };
      }
    } else if (
      row.transaction_id !== null &&
      excludedTxIdSet.has(row.transaction_id)
    ) {
      // A persisted occurrence settled exclusively by an allowance-excluded
      // transaction existed as a materialized 'planned' occurrence before that
      // transaction occurred. Restore it to 'planned' with transaction_id = null
      // so custom materialized amounts/overrides are preserved instead of falling
      // back to default virtual schedule projections, while still requiring an
      // active (or reliably reconstructed) linked source below.
      effectiveRow = {
        ...row,
        state: "planned",
        transaction_id: null,
      };
    } else if (
      // When an allowance-excluded early payoff closed a loan, recordInstallment
      // automatically flipped subsequent materialized planned loan occurrences to
      // 'cancelled' (revision >= 2, updated_at = loans.closed_at or legacy same-tx
      // now() with fo.xmin = ln.xmin). Restore those closure-generated cancellations
      // to 'planned' when the loan reopens under allowance reconstruction, while
      // strictly preserving independent cancellations (including those detached by
      // deleting a linked scheduled flow).
      row.state === "cancelled" &&
      row.loan_id !== null &&
      row.scheduled_flow_id === null &&
      row.subscription_id === null &&
      row.transaction_id === null &&
      row.cancelled_at_loan_close === true &&
      loanActivity !== null &&
      loanActivity.reopenedFromExcludedPayoffLoanIds.has(row.loan_id)
    ) {
      if (!loanActivity.openLoanIds.has(row.loan_id)) {
        continue;
      }
      effectiveRow = {
        ...row,
        state: "planned",
      };
    }
    if (
      effectiveRow.state === "planned" &&
      !hasAnyActiveLinkedSource(
        effectiveRow,
        contractsModuleEnabled,
        assetCostsModuleEnabled,
        businessModuleEnabled,
        scheduledFlowObligationEnds,
        subscriptionObligationEnds,
        reconstructedActiveLoanIds,
      )
    ) {
      continue;
    }
    const due = assertIsoDay(String(effectiveRow.due_on).slice(0, 10));
    const bucket = activePersistedByDue.get(due) ?? [];
    bucket.push(effectiveRow);
    activePersistedByDue.set(due, bucket);
  }

  for (const [due, rowsForDue] of activePersistedByDue.entries()) {
    const parent = rowsForDue.map((_, idx) => idx);
    const findRoot = (i: number): number => {
      let cur = i;
      while (parent[cur] !== cur) {
        parent[cur] = parent[parent[cur]!]!;
        cur = parent[cur]!;
      }
      return cur;
    };
    const unite = (a: number, b: number): void => {
      const ra = findRoot(a);
      const rb = findRoot(b);
      if (ra !== rb) {
        if (ra < rb) {
          parent[rb] = ra;
        } else {
          parent[ra] = rb;
        }
      }
    };

    const firstBySf = new Map<string, number>();
    const firstBySub = new Map<string, number>();
    const firstByLoan = new Map<string, number>();
    const firstByOkiYear = new Map<number, number>();
    const firstByContractPayment = new Map<string, number>();

    for (let i = 0; i < rowsForDue.length; i += 1) {
      const row = rowsForDue[i]!;
      const linkedSfId = row.scheduled_flow_id ?? row.cp_scheduled_flow_id;
      const linkedSubId =
        row.subscription_id ??
        row.cp_subscription_id ??
        (linkedSfId === null && row.cp_inherit_contract_subscription === true
          ? row.ct_subscription_id
          : null);
      if (linkedSfId !== null) {
        const prev = firstBySf.get(linkedSfId);
        if (prev !== undefined) unite(prev, i);
        else firstBySf.set(linkedSfId, i);
      }
      if (linkedSubId !== null) {
        const prev = firstBySub.get(linkedSubId);
        if (prev !== undefined) unite(prev, i);
        else firstBySub.set(linkedSubId, i);
      }
      if (row.loan_id !== null) {
        const prev = firstByLoan.get(row.loan_id);
        if (prev !== undefined) unite(prev, i);
        else firstByLoan.set(row.loan_id, i);
      }
      if (row.oki_tax_year !== null && row.oki_tax_year !== undefined) {
        const yr = Number(row.oki_tax_year);
        const prev = firstByOkiYear.get(yr);
        if (prev !== undefined) unite(prev, i);
        else firstByOkiYear.set(yr, i);
      }
      if (row.contract_payment_id != null) {
        const prev = firstByContractPayment.get(row.contract_payment_id);
        if (prev !== undefined) unite(prev, i);
        else firstByContractPayment.set(row.contract_payment_id, i);
      }
    }

    const components = new Map<number, FlowOccurrenceJoinedRow[]>();
    for (let i = 0; i < rowsForDue.length; i += 1) {
      const root = findRoot(i);
      const list = components.get(root) ?? [];
      list.push(rowsForDue[i]!);
      components.set(root, list);
    }

    for (const compRows of components.values()) {
      // Canonical key: deterministic lexicographical min of trimmed occurrence_key
      let canonicalKey = compRows[0]!.occurrence_key.trim();
      for (let i = 1; i < compRows.length; i += 1) {
        const candidateKey = compRows[i]!.occurrence_key.trim();
        if (candidateKey < canonicalKey) {
          canonicalKey = candidateKey;
        }
      }

      // Winning persisted metadata: highest state priority (paid > cancelled > planned),
      // tie-broken by occurrence_key ASC then id ASC
      let winningRow = compRows[0]!;
      for (let i = 1; i < compRows.length; i += 1) {
        const cand = compRows[i]!;
        const wRank = STATE_RANK[winningRow.state];
        const cRank = STATE_RANK[cand.state];
        if (cRank !== wRank) {
          if (cRank > wRank) winningRow = cand;
          continue;
        }
        const wKey = winningRow.occurrence_key.trim();
        const cKey = cand.occurrence_key.trim();
        if (cKey !== wKey) {
          if (cKey < wKey) winningRow = cand;
          continue;
        }
        if (cand.id < winningRow.id) {
          winningRow = cand;
        }
      }

      const groupKey = `${canonicalKey}\0${due}`;
      persistedByGroup.set(groupKey, winningRow);
      labelByGroup.set(groupKey, resolvePersistedLabel(winningRow));

      for (const row of compRows) {
        const linkedSfId = row.scheduled_flow_id ?? row.cp_scheduled_flow_id;
        const linkedSubId =
          row.subscription_id ??
          row.cp_subscription_id ??
          (linkedSfId === null && row.cp_inherit_contract_subscription === true
            ? row.ct_subscription_id
            : null);
        if (linkedSfId !== null) {
          keyByScheduledFlow.set(`${linkedSfId}\0${due}`, canonicalKey);
          if (!scheduledFlowIdByGroup.has(groupKey)) {
            scheduledFlowIdByGroup.set(groupKey, linkedSfId);
          }
        }
        if (linkedSubId !== null) {
          keyBySubscription.set(`${linkedSubId}\0${due}`, canonicalKey);
          if (!subscriptionIdByGroup.has(groupKey)) {
            subscriptionIdByGroup.set(groupKey, linkedSubId);
          }
        }
        if (row.loan_id !== null) {
          keyByLoan.set(`${row.loan_id}\0${due}`, canonicalKey);
        }
        if (row.contract_payment_id != null) {
          keyByContractPayment.set(
            `${row.contract_payment_id}\0${due}`,
            canonicalKey,
          );
          if (!contractPaymentIdByGroup.has(groupKey)) {
            contractPaymentIdByGroup.set(groupKey, row.contract_payment_id);
          }
        }
      }

      // Emit the single winning materialized row for this persisted component so
      // persisted payload (amount, state, source) ALWAYS matches persistedByGroup
      // (occurrenceId, revision) and never gets overwritten by a virtual projection.
      const primary = resolvePersistedPrimarySource(
        winningRow,
        contractsModuleEnabled,
        assetCostsModuleEnabled,
        scheduledFlowObligationEnds,
        subscriptionObligationEnds,
        reconstructedActiveLoanIds,
      );
      rawDue.push({
        source: primary.source,
        sourceId: primary.sourceId,
        key: canonicalKey,
        due,
        amount: {
          minor: assertPgBigInt(
            BigInt(winningRow.amount_minor),
            "flow_occurrences.amount_minor",
          ),
          currency: normalizeCurrency(winningRow.currency),
        },
        state: winningRow.state,
      });
    }
  }

  // 2. Active scheduled_flows (amount_minor is strictly positive in DB -> derive sign from kind;
  //    bounded by contractual obligation end date when linked to a contract payment)
  const scheduledFlowsRes = await tx.client.query<{
    id: string;
    label: string;
    kind: ScheduledFlowKind;
    amount_minor: string;
    currency: string;
    cadence: ScheduledFlowCadence;
    anchor_day: number | null;
    start_on: string;
    end_on: string | null;
  }>(
    `SELECT
       id,
       label,
       kind,
       amount_minor::text AS amount_minor,
       currency,
       cadence,
       anchor_day,
       start_on::text AS start_on,
       end_on::text AS end_on
     FROM public.scheduled_flows
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND status = 'active'
     ORDER BY start_on ASC, id ASC`,
    [scope.workspace_id, scope.scope_id],
  );

  for (const sf of scheduledFlowsRes.rows) {
    const rawAmount = assertPgBigInt(
      BigInt(sf.amount_minor),
      "scheduled_flows.amount_minor",
    );
    if (rawAmount <= 0n) continue;
    const signedMinor =
      sf.kind === "income"
        ? rawAmount
        : assertPgBigInt(-rawAmount, "scheduled_flow expense outflow");
    const currency: SupportedCurrency = normalizeCurrency(sf.currency);
    const dates = projectScheduledFlowDates(safePeriod, {
      cadence: sf.cadence,
      anchorDay:
        sf.anchor_day !== null && sf.anchor_day !== undefined
          ? Number(sf.anchor_day)
          : null,
      startOn: assertIsoDay(String(sf.start_on).slice(0, 10)),
      endOn: sf.end_on ? assertIsoDay(String(sf.end_on).slice(0, 10)) : null,
    });

    for (const due of dates) {
      const sfObligationEnd = scheduledFlowObligationEnds.get(sf.id);
      if (sfObligationEnd !== undefined && due > sfObligationEnd) {
        continue;
      }
      const key =
        keyByScheduledFlow.get(`${sf.id}\0${due}`) ??
        buildOccurrenceKey("scheduled_flow", sf.id, due);
      const groupKey = `${key}\0${due}`;
      // Persisted materialized flow_occurrences ALWAYS take precedence over
      // unmaterialized virtual projections regardless of amount or currency.
      if (persistedByGroup.has(groupKey)) {
        continue;
      }
      if (!labelByGroup.has(groupKey)) {
        labelByGroup.set(groupKey, sf.label);
      }
      rawDue.push({
        source: "scheduled_flow",
        sourceId: sf.id,
        key,
        due,
        amount: { minor: signedMinor, currency },
        state: "planned",
      });
    }
  }

  // 3. Active subscriptions (bounded by contractual obligation end date when linked to a cancelled/notice-sent contract)
  const subscriptionDue = await loadSubscriptionDue(tx, scope, safePeriod);
  for (const item of subscriptionDue) {
    const obligationEnd = subscriptionObligationEnds.get(item.sourceId);
    if (obligationEnd !== undefined && item.due > obligationEnd) {
      continue;
    }
    const key =
      keyBySubscription.get(`${item.sourceId}\0${item.due}`) ?? item.key;
    const groupKey = `${key}\0${item.due}`;
    if (!subscriptionIdByGroup.has(groupKey)) {
      subscriptionIdByGroup.set(groupKey, item.sourceId);
    }
    if (persistedByGroup.has(groupKey)) {
      continue;
    }
    if (!labelByGroup.has(groupKey)) {
      labelByGroup.set(groupKey, item.label);
    }
    rawDue.push({
      source: item.source,
      sourceId: item.sourceId,
      key,
      due: item.due,
      amount: item.amount,
      state: item.state,
    });
  }

  // 4. Active loan remaining schedule installments
  const loanDue = await loadLoanDue(tx, scope, safePeriod, {
    ...(excludedTxIds.length > 0 ? { excludeTransactionIds: excludedTxIds } : {}),
  });
  for (const item of loanDue) {
    const key = keyByLoan.get(`${item.sourceId}\0${item.due}`) ?? item.key;
    const groupKey = `${key}\0${item.due}`;
    if (persistedByGroup.has(groupKey)) {
      continue;
    }
    if (!labelByGroup.has(groupKey)) {
      labelByGroup.set(groupKey, item.label);
    }
    rawDue.push({
      source: item.source,
      sourceId: item.sourceId,
      key,
      due: item.due,
      amount: item.amount,
      state: item.state,
    });
  }

  // 4.5. Active contract payment schedules (only when contracts module is enabled;
  //      shares canonical occurrence key with linked subscription / scheduled_flow
  //      so mergeDue deduplicates shared flows to a single expense)
  const contractDueItems = await loadContractDueWithMeta(tx, scope, safePeriod);
  for (const item of contractDueItems) {
    const key =
      keyByContractPayment.get(`${item.contractPaymentId}\0${item.due}`) ??
      (item.linkedSubscriptionId !== null
        ? keyBySubscription.get(`${item.linkedSubscriptionId}\0${item.due}`)
        : undefined) ??
      (item.linkedScheduledFlowId !== null
        ? keyByScheduledFlow.get(`${item.linkedScheduledFlowId}\0${item.due}`)
        : undefined) ??
      item.key;
    const groupKey = `${key}\0${item.due}`;
    if (!contractPaymentIdByGroup.has(groupKey)) {
      contractPaymentIdByGroup.set(groupKey, item.contractPaymentId);
    }
    if (
      item.linkedSubscriptionId !== null &&
      !subscriptionIdByGroup.has(groupKey)
    ) {
      subscriptionIdByGroup.set(groupKey, item.linkedSubscriptionId);
    }
    if (
      item.linkedScheduledFlowId !== null &&
      !scheduledFlowIdByGroup.has(groupKey)
    ) {
      scheduledFlowIdByGroup.set(groupKey, item.linkedScheduledFlowId);
    }
    if (persistedByGroup.has(groupKey)) {
      continue;
    }
    if (!labelByGroup.has(groupKey)) {
      labelByGroup.set(groupKey, item.label);
    }
    rawDue.push({
      source: item.source,
      sourceId: item.sourceId,
      key,
      due: item.due,
      amount: item.amount,
      state: item.state,
    });
  }

  // 5. Deduplicate strictly by (key, due) via pure mergeDue
  const merged = mergeDue(rawDue);

  return merged.map((due): ResolvedDueOccurrence => {
    const groupKey = `${due.key}\0${due.due}`;
    const persisted = persistedByGroup.get(groupKey);
    return {
      ...due,
      scopeId: scope.scope_id,
      occurrenceId: persisted?.id ?? null,
      label: labelByGroup.get(groupKey) ?? due.key,
      scheduledFlowId:
        persisted?.scheduled_flow_id ??
        scheduledFlowIdByGroup.get(groupKey) ??
        (due.source === "scheduled_flow" ? due.sourceId : null),
      subscriptionId:
        persisted?.subscription_id ??
        subscriptionIdByGroup.get(groupKey) ??
        (due.source === "subscription" ? due.sourceId : null),
      loanId:
        persisted?.loan_id ?? (due.source === "loan" ? due.sourceId : null),
      okiStatementId: persisted?.oki_statement_id ?? null,
      okiTaxYear:
        persisted?.oki_tax_year !== null &&
        persisted?.oki_tax_year !== undefined
          ? Number(persisted.oki_tax_year)
          : null,
      contractPaymentId:
        persisted?.contract_payment_id ??
        contractPaymentIdByGroup.get(groupKey) ??
        (due.source === "contract" ? due.sourceId : null),
      rentDueId:
        persisted?.rent_due_id ??
        (due.source === "rent_due" ? due.sourceId : null),
      businessReserveId:
        persisted?.business_reserve_id ??
        (due.source === "business_reserve" ? due.sourceId : null),
      transactionId: persisted?.transaction_id ?? null,
      revision: persisted ? BigInt(persisted.revision).toString(10) : null,
    };
  });
}

/**
 * Public M3v2-11 contract: loads and deduplicates all due cashflow occurrences
 * inside `scope` for half-open `period` (`[from, to)`).
 */
export async function loadDue(
  tx: Tx,
  scope: Scope,
  period: Period,
): Promise<Due[]> {
  const resolved = await loadDueWithMeta(tx, scope, period);
  return resolved.map((item) => ({
    source: item.source,
    sourceId: item.sourceId,
    key: item.key,
    due: item.due,
    amount: item.amount,
    state: item.state,
  }));
}

function classifyVehicleDeadlineCategory(params: {
  readonly source: string;
  readonly label: string;
  readonly contractKind: ContractKind | null;
}): VehicleDeadlineCategoryDto {
  if (params.source === "loan") return "loan";
  if (params.contractKind === "auto_insurance") return "insurance";
  const text = params.label.toLowerCase();
  if (
    /\b(oc|ac|oc\/ac|assistance|polisa|ubezpieczeni\w*|insur\w*)\b/i.test(text)
  ) {
    return "insurance";
  }
  if (
    /\b(przegl[aą]d\w*|badanie techniczne|inspection|mot|t[uü]v)\b/i.test(text)
  ) {
    return "inspection";
  }
  if (
    /\b(serwis\w*|service|olej\w*|oil|opon\w*|tires?|warsztat|napraw\w*|maintenance)\b/i.test(
      text,
    )
  ) {
    return "service";
  }
  if (params.source === "contract" || params.source === "contract_notice") {
    return "contract";
  }
  return "other";
}

/**
 * Loads deduplicated open (`upcoming`) and settled (`closed`) vehicle/asset
 * deadlines from Tasks 11 (`flow_occurrences`, `scheduled_flows`, `loans`,
 * `subscriptions`) and 26 (`contracts`, `contract_payments`) inside `scope`
 * and half-open `period` (`[from, to)`).
 *
 * Realized payments (`state === 'paid'`) are strictly excluded from `upcoming`
 * and surfaced in `closed` so settled items are never duplicated.
 */
export async function loadAssetDeadlines(
  tx: Tx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
  assetId: Id,
  period: Period,
): Promise<{
  readonly upcoming: VehicleDeadlineItemDto[];
  readonly closed: VehicleDeadlineItemDto[];
}> {
  if (!isUuid(assetId)) {
    throw new ValidationError("Invalid assetId: expected UUID", {
      code: "INVALID_ASSET_ID",
    });
  }
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError(
      "Period 'from' must strictly precede 'to' ([from, to))",
      { code: "INVALID_DATE_RANGE" },
    );
  }

  const sfRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.scheduled_flows
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid`,
    [scope.workspace_id, scope.scope_id, assetId],
  );
  const loanRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.loans
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND property_id = $3::uuid
       AND archived_at IS NULL`,
    [scope.workspace_id, scope.scope_id, assetId],
  );

  const contractsEnabled = await enabled(tx, "contracts");
  const contractsRes = contractsEnabled
    ? await tx.client.query<{
        id: string;
        name: string;
        kind: ContractKind;
        starts_on: string;
        ends_on: string | null;
        auto_renew: boolean;
        notice_opens: string | null;
        notice_count: number | null;
        notice_unit: ContractNoticeUnit;
        notice_override: string | null;
        notice_sent_on: string | null;
        notice_confirmed_on: string | null;
        renewal_minor: string | null;
        renewal_currency: string | null;
        decision: ContractDecision;
        verified: boolean;
        subscription_id: string | null;
      }>(
        `SELECT
           id, name, kind,
           starts_on::text AS starts_on,
           ends_on::text AS ends_on,
           auto_renew,
           notice_opens::text AS notice_opens,
           notice_count,
           notice_unit,
           notice_override::text AS notice_override,
           notice_sent_on::text AS notice_sent_on,
           notice_confirmed_on::text AS notice_confirmed_on,
           renewal_minor::text AS renewal_minor,
           renewal_currency,
           decision,
           verified,
           subscription_id
         FROM public.contracts
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND asset_id = $3::uuid
           AND archived_at IS NULL
         ORDER BY ends_on ASC NULLS LAST, id ASC`,
        [scope.workspace_id, scope.scope_id, assetId],
      )
    : { rows: [] };

  const contractIds = contractsRes.rows.map((c) => c.id);
  const cpRes =
    contractsEnabled && contractIds.length > 0
      ? await tx.client.query<{
          id: string;
          contract_id: string;
          scheduled_flow_id: string | null;
          subscription_id: string | null;
        }>(
          `SELECT id, contract_id, scheduled_flow_id, subscription_id
           FROM public.contract_payments
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND contract_id = ANY($3::uuid[])`,
          [scope.workspace_id, scope.scope_id, contractIds],
        )
      : { rows: [] };

  const sfIdSet = new Set<Id>(sfRes.rows.map((r) => r.id));
  const loanIdSet = new Set<Id>(loanRes.rows.map((r) => r.id));
  const cpIdSet = new Set<Id>();
  const subIdSet = new Set<Id>();
  const contractById = new Map(contractsRes.rows.map((c) => [c.id, c]));
  const contractByCpId = new Map<
    Id,
    (typeof contractsRes.rows)[number]
  >();
  const contractBySubId = new Map<
    Id,
    (typeof contractsRes.rows)[number]
  >();

  for (const c of contractsRes.rows) {
    if (c.subscription_id) {
      subIdSet.add(c.subscription_id);
      contractBySubId.set(c.subscription_id, c);
    }
  }
  for (const cp of cpRes.rows) {
    cpIdSet.add(cp.id);
    const parent = contractById.get(cp.contract_id);
    if (parent) {
      contractByCpId.set(cp.id, parent);
    }
    if (cp.scheduled_flow_id) sfIdSet.add(cp.scheduled_flow_id);
    if (cp.subscription_id) {
      subIdSet.add(cp.subscription_id);
      if (parent) contractBySubId.set(cp.subscription_id, parent);
    }
  }

  const upcoming: VehicleDeadlineItemDto[] = [];
  const closed: VehicleDeadlineItemDto[] = [];

  if (
    sfIdSet.size > 0 ||
    loanIdSet.size > 0 ||
    cpIdSet.size > 0 ||
    subIdSet.size > 0
  ) {
    const dueItems = await loadDueWithMeta(tx, scope, { from, to });
    for (const item of dueItems) {
      const matchesSf =
        item.scheduledFlowId !== null && sfIdSet.has(item.scheduledFlowId);
      const matchesLoan =
        item.loanId !== null && loanIdSet.has(item.loanId);
      const matchesCp =
        item.contractPaymentId !== null && cpIdSet.has(item.contractPaymentId);
      const matchesSub =
        item.subscriptionId !== null && subIdSet.has(item.subscriptionId);
      if (!matchesSf && !matchesLoan && !matchesCp && !matchesSub) {
        continue;
      }

      const linkedContract =
        (item.contractPaymentId
          ? contractByCpId.get(item.contractPaymentId)
          : undefined) ??
        (item.subscriptionId
          ? contractBySubId.get(item.subscriptionId)
          : undefined) ??
        null;

      const absMinor =
        item.amount.minor < 0n ? -item.amount.minor : item.amount.minor;
      const dto: VehicleDeadlineItemDto = {
        id: `${item.key}:${item.due}`,
        occurrenceId: item.occurrenceId,
        source: item.source,
        sourceId: item.sourceId,
        category: classifyVehicleDeadlineCategory({
          source: item.source,
          label: item.label,
          contractKind: linkedContract?.kind ?? null,
        }),
        label: item.label,
        dueOn: item.due,
        noticeOpensOn: null,
        noticeLastOn: null,
        amount: {
          minor: absMinor.toString(10),
          currency: normalizeCurrency(item.amount.currency),
        },
        state: item.state,
        transactionId: item.transactionId,
        contractKind: linkedContract?.kind ?? null,
        contractDecision: linkedContract?.decision ?? null,
        verified: linkedContract ? Boolean(linkedContract.verified) : true,
      };

      if (item.state === "planned") {
        upcoming.push(dto);
      } else if (item.state === "paid") {
        closed.push(dto);
      }
    }
  }

  // Add Task 26 contract notice-window & expiry deadlines (e.g. OC/AC policy renewals)
  for (const row of contractsRes.rows) {
    const startsOn = assertIsoDay(String(row.starts_on).slice(0, 10));
    const endsOn = row.ends_on ? assertIsoDay(String(row.ends_on).slice(0, 10)) : null;
    const noticeOpens = row.notice_opens
      ? assertIsoDay(String(row.notice_opens).slice(0, 10))
      : null;
    const noticeOverride = row.notice_override
      ? assertIsoDay(String(row.notice_override).slice(0, 10))
      : null;
    const noticeSentOn = row.notice_sent_on
      ? assertIsoDay(String(row.notice_sent_on).slice(0, 10))
      : null;
    const noticeConfirmedOn = row.notice_confirmed_on
      ? assertIsoDay(String(row.notice_confirmed_on).slice(0, 10))
      : null;
    if (noticeOpens === null && endsOn === null && noticeOverride === null) {
      continue;
    }

    const validated = validateNoticeWindow({
      startsOn,
      endsOn,
      noticeOpens,
      noticeCount:
        row.notice_count !== null && row.notice_count !== undefined
          ? Number(row.notice_count)
          : null,
      noticeUnit: row.notice_unit,
      noticeOverride,
      noticeSentOn,
      noticeConfirmedOn,
    });
    const effectiveOpens: Day =
      noticeOpens ??
      (validated.last !== null && validated.last < startsOn
        ? validated.last
        : startsOn);
    const dueOn: Day = validated.last ?? endsOn ?? effectiveOpens;
    if (dueOn < from || dueOn >= to) {
      continue;
    }

    const isCancelledConfirmed =
      row.decision === "cancel" && noticeConfirmedOn !== null;
    const isRenewed = row.decision === "renewed";
    const dto: VehicleDeadlineItemDto = {
      id: `contract_notice:${row.id}:${dueOn}`,
      occurrenceId: null,
      source: "contract_notice",
      sourceId: row.id,
      category: classifyVehicleDeadlineCategory({
        source: "contract_notice",
        label: row.name,
        contractKind: row.kind,
      }),
      label: row.name,
      dueOn,
      noticeOpensOn: effectiveOpens,
      noticeLastOn: validated.last,
      amount:
        row.renewal_minor !== null && row.renewal_currency !== null
          ? {
              minor: assertPgBigInt(
                BigInt(row.renewal_minor),
                "contracts.renewal_minor",
              ).toString(10),
              currency: normalizeCurrency(row.renewal_currency),
            }
          : null,
      state: isCancelledConfirmed
        ? "cancelled"
        : isRenewed
          ? "paid"
          : "planned",
      transactionId: null,
      contractKind: row.kind,
      contractDecision: row.decision,
      verified: Boolean(row.verified),
    };
    if (!isCancelledConfirmed && !isRenewed) {
      upcoming.push(dto);
    } else if (isRenewed) {
      closed.push(dto);
    }
  }

  const sortDeadlines = (
    a: VehicleDeadlineItemDto,
    b: VehicleDeadlineItemDto,
  ): number => {
    if (a.dueOn !== b.dueOn) return a.dueOn < b.dueOn ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
  upcoming.sort(sortDeadlines);
  closed.sort(sortDeadlines);

  return { upcoming, closed };
}

// =============================================================================
// 2. Persisted Flow Occurrences CRUD & Match Payment Service
// =============================================================================

export async function listFlowOccurrences(
  tx: Tx,
  query: ListFlowOccurrencesQueryDto = {},
): Promise<ListFlowOccurrencesResponseDto> {
  const view = parseViewParam(query.view, "all");
  const scopeIds = await visibleScopes(tx, view);
  const moduleEnabled = await enabled(tx, "subscriptions_cards");

  if (scopeIds.length === 0) {
    return {
      view,
      moduleEnabled,
      occurrences: [],
    };
  }

  const fromDay = query.from ? assertIsoDay(query.from) : null;
  const toDay = query.to ? assertIsoDay(query.to) : null;
  if (fromDay !== null && toDay !== null && fromDay >= toDay) {
    throw new ValidationError("Query 'to' must strictly follow 'from'", {
      code: "INVALID_DATE_RANGE",
    });
  }
  const stateFilter = query.state ?? null;

  const res = await tx.client.query<FlowOccurrenceDbRow>(
    `${FLOW_OCCURRENCE_SELECT_SQL}
     WHERE fo.scope_id = ANY($1::uuid[])
       AND ($2::date IS NULL OR fo.due_on >= $2::date)
       AND ($3::date IS NULL OR fo.due_on < $3::date)
       AND ($4::text IS NULL OR fo.state = $4::text)
     ORDER BY fo.due_on ASC, fo.occurrence_key ASC, fo.id ASC`,
    [scopeIds, fromDay, toDay, stateFilter],
  );

  return {
    view,
    moduleEnabled,
    occurrences: res.rows.map(mapFlowOccurrenceRecordDto),
  };
}

interface SourceScopeRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
}

function sameScope(a: Scope, b: Scope): boolean {
  return (
    a.workspace_id === b.workspace_id &&
    a.scope_id === b.scope_id &&
    a.owner_user_id === b.owner_user_id &&
    a.visibility === b.visibility
  );
}

export async function createFlowOccurrence(
  tx: Tx,
  _ctx: Ctx,
  input: CreateFlowOccurrenceBodyDto,
  auditOptions: OccurrenceAuditOptions = {},
): Promise<FlowOccurrenceRecordDto> {
  const occurrenceKey = input.occurrenceKey.trim();
  if (occurrenceKey.length === 0 || occurrenceKey.length > 240) {
    throw new ValidationError(
      "Occurrence key must be between 1 and 240 characters",
      { code: "INVALID_OCCURRENCE_KEY" },
    );
  }
  assertNoCardSecretsInText(occurrenceKey, "occurrenceKey");

  const dueOn = assertIsoDay(input.dueOn);
  const amountMinor = assertPgBigInt(
    BigInt(input.amountMinor),
    "flow occurrence amountMinor",
  );
  if (amountMinor === 0n) {
    throw new ValidationError("Occurrence amountMinor must be non-zero", {
      code: "INVALID_AMOUNT",
    });
  }
  const currency = normalizeCurrency(input.currency);
  const state: "planned" | "cancelled" = input.state ?? "planned";

  const scheduledFlowId = input.scheduledFlowId ?? null;
  const subscriptionId = input.subscriptionId ?? null;
  const loanId = input.loanId ?? null;
  const contractPaymentId = input.contractPaymentId ?? null;
  if (!scheduledFlowId && !subscriptionId && !loanId && !contractPaymentId) {
    throw new ValidationError(
      "At least one source link (scheduledFlowId, subscriptionId, loanId, or contractPaymentId) is required",
      { code: "SOURCE_LINK_REQUIRED" },
    );
  }

  const caller = await assertWriterRole(tx);
  const subsModuleEnabled = await enabled(tx, "subscriptions_cards");
  const contractsModuleEnabled =
    contractPaymentId !== null ? await enabled(tx, "contracts") : false;
  const assetCostsModuleEnabled = await enabled(tx, "asset_costs");
  if (contractPaymentId !== null && !contractsModuleEnabled) {
    throw new ForbiddenError(
      "Module 'contracts' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
  const hasNonContractSource =
    scheduledFlowId !== null || subscriptionId !== null || loanId !== null;
  if (hasNonContractSource && !subsModuleEnabled) {
    // Allow standalone asset_costs occurrences strictly for asset-linked scheduled flows or loans
    let allowedViaAssetCosts = false;
    if (assetCostsModuleEnabled && subscriptionId === null) {
      let sfAssetLinked = scheduledFlowId === null;
      if (scheduledFlowId !== null && isUuid(scheduledFlowId)) {
        const sfAssetRes = await tx.client.query<{ asset_id: string | null }>(
          `SELECT asset_id FROM public.scheduled_flows WHERE id = $1::uuid LIMIT 1`,
          [scheduledFlowId],
        );
        sfAssetLinked = sfAssetRes.rows[0]?.asset_id != null;
      }
      let loanAssetLinked = loanId === null;
      if (loanId !== null && isUuid(loanId)) {
        const loanAssetRes = await tx.client.query<{ property_id: string | null }>(
          `SELECT property_id FROM public.loans WHERE id = $1::uuid LIMIT 1`,
          [loanId],
        );
        loanAssetLinked = loanAssetRes.rows[0]?.property_id != null;
      }
      allowedViaAssetCosts = sfAssetLinked && loanAssetLinked;
    }
    if (!allowedViaAssetCosts) {
      throw new ForbiddenError(
        "Module 'subscriptions_cards' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
  }

  const resolvedScopes: Scope[] = [];

  if (scheduledFlowId !== null) {
    if (!isUuid(scheduledFlowId)) {
      throw new ValidationError("Invalid scheduledFlowId: expected UUID", {
        code: "INVALID_SCHEDULED_FLOW_ID",
      });
    }
    const sfRes = await tx.client.query<SourceScopeRow>(
      `SELECT id, workspace_id, scope_id, owner_user_id, visibility
       FROM public.scheduled_flows
       WHERE id = $1::uuid
       LIMIT 1
       FOR UPDATE`,
      [scheduledFlowId],
    );
    const sf = sfRes.rows[0];
    if (!sf) {
      throw new NotFoundError("Scheduled flow not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    resolvedScopes.push({
      workspace_id: sf.workspace_id,
      scope_id: sf.scope_id,
      owner_user_id: sf.owner_user_id,
      visibility: sf.visibility,
    });
  }

  if (subscriptionId !== null) {
    if (!isUuid(subscriptionId)) {
      throw new ValidationError("Invalid subscriptionId: expected UUID", {
        code: "INVALID_SUBSCRIPTION_ID",
      });
    }
    const subRes = await tx.client.query<SourceScopeRow>(
      `SELECT id, workspace_id, scope_id, owner_user_id, visibility
       FROM public.subscriptions
       WHERE id = $1::uuid
       LIMIT 1
       FOR UPDATE`,
      [subscriptionId],
    );
    const sub = subRes.rows[0];
    if (!sub) {
      throw new NotFoundError("Subscription not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    resolvedScopes.push({
      workspace_id: sub.workspace_id,
      scope_id: sub.scope_id,
      owner_user_id: sub.owner_user_id,
      visibility: sub.visibility,
    });
  }

  if (loanId !== null) {
    if (!isUuid(loanId)) {
      throw new ValidationError("Invalid loanId: expected UUID", {
        code: "INVALID_LOAN_ID",
      });
    }
    const loanRes = await tx.client.query<SourceScopeRow>(
      `SELECT id, workspace_id, scope_id, owner_user_id, visibility
       FROM public.loans
       WHERE id = $1::uuid
       LIMIT 1
       FOR UPDATE`,
      [loanId],
    );
    const loan = loanRes.rows[0];
    if (!loan) {
      throw new NotFoundError("Loan not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    resolvedScopes.push({
      workspace_id: loan.workspace_id,
      scope_id: loan.scope_id,
      owner_user_id: loan.owner_user_id,
      visibility: loan.visibility,
    });
  }

  if (contractPaymentId !== null) {
    if (!isUuid(contractPaymentId)) {
      throw new ValidationError("Invalid contractPaymentId: expected UUID", {
        code: "INVALID_CONTRACT_PAYMENT_ID",
      });
    }
    const cpRes = await tx.client.query<SourceScopeRow>(
      `SELECT id, workspace_id, scope_id, owner_user_id, visibility
       FROM public.contract_payments
       WHERE id = $1::uuid
       LIMIT 1
       FOR UPDATE`,
      [contractPaymentId],
    );
    const cp = cpRes.rows[0];
    if (!cp) {
      throw new NotFoundError("Contract payment not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    resolvedScopes.push({
      workspace_id: cp.workspace_id,
      scope_id: cp.scope_id,
      owner_user_id: cp.owner_user_id,
      visibility: cp.visibility,
    });
  }

  const targetScope = resolvedScopes[0]!;
  for (let i = 1; i < resolvedScopes.length; i += 1) {
    if (!sameScope(targetScope, resolvedScopes[i]!)) {
      throw new ValidationError(
        "All linked sources of a flow occurrence must belong to the exact same scope",
        { code: "SCOPE_MISMATCH" },
      );
    }
  }

  await assertScope(tx, targetScope);

  // Under parent source FOR UPDATE locks, forbid creating a second persisted
  // flow_occurrence for the same (source_fk, due_on) even under a different occurrence_key.
  const existingSourceOccRes = await tx.client.query<{
    id: string;
    occurrence_key: string;
  }>(
    `SELECT id, occurrence_key
     FROM public.flow_occurrences
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND due_on = $3::date
       AND (
         ($4::uuid IS NOT NULL AND scheduled_flow_id = $4::uuid)
         OR ($5::uuid IS NOT NULL AND subscription_id = $5::uuid)
         OR ($6::uuid IS NOT NULL AND loan_id = $6::uuid)
         OR ($7::uuid IS NOT NULL AND contract_payment_id = $7::uuid)
       )
     LIMIT 1`,
    [
      targetScope.workspace_id,
      targetScope.scope_id,
      dueOn,
      scheduledFlowId,
      subscriptionId,
      loanId,
      contractPaymentId,
    ],
  );
  if (existingSourceOccRes.rows[0]) {
    throw new ConflictError(
      "A flow occurrence for this source and due date already exists in scope",
      {
        code: "DUPLICATE_OCCURRENCE",
        details: {
          existingOccurrenceId: existingSourceOccRes.rows[0].id,
          existingOccurrenceKey: existingSourceOccRes.rows[0].occurrence_key,
        },
      },
    );
  }

  let insertedRow: FlowOccurrenceDbRow;
  try {
    const res = await tx.client.query<FlowOccurrenceDbRow>(
      `INSERT INTO public.flow_occurrences (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         occurrence_key,
         due_on,
         amount_minor,
         currency,
         state,
         scheduled_flow_id,
         subscription_id,
         loan_id,
         oki_statement_id,
         oki_tax_year,
         contract_payment_id,
         transaction_id
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::text,
         $6::date,
         $7::bigint,
         $8::text,
         $9::text,
         $10::uuid,
         $11::uuid,
         $12::uuid,
         NULL,
         NULL,
         $13::uuid,
         NULL
       )
       RETURNING
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         occurrence_key,
         due_on::text AS due_on,
         amount_minor::text AS amount_minor,
         currency,
         state,
         scheduled_flow_id,
         subscription_id,
         loan_id,
         oki_statement_id,
         oki_tax_year,
         contract_payment_id,
         rent_due_id,
         business_reserve_id,
         transaction_id,
         created_at,
         updated_at,
         revision::text AS revision`,
      [
        targetScope.workspace_id,
        targetScope.scope_id,
        targetScope.owner_user_id,
        targetScope.visibility,
        occurrenceKey,
        dueOn,
        amountMinor.toString(10),
        currency,
        state,
        scheduledFlowId,
        subscriptionId,
        loanId,
        contractPaymentId,
      ],
    );
    insertedRow = res.rows[0]!;
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "23505"
    ) {
      throw new ConflictError(
        "A flow occurrence with this key and due date already exists in scope",
        { code: "DUPLICATE_OCCURRENCE" },
      );
    }
    throw err;
  }

  scheduleOccurrenceAudit(tx, auditOptions, {
    actor: caller.userId,
    action: FLOW_OCCURRENCE_CREATE_AUDIT_ACTION,
    result: "success",
    scope: targetScope,
  });

  return mapFlowOccurrenceRecordDto(insertedRow);
}

/**
 * Matches a persisted `flow_occurrences` row to a posted ordinary transaction
 * in the exact same scope, marking it `'paid'`, bumping `revision`, and
 * protecting the linked transaction from import rollback (M3v2-08 `blockers`).
 */
export async function matchFlowOccurrence(
  tx: Tx,
  occurrenceId: Id,
  input: MatchFlowOccurrenceBodyDto,
  auditOptions: OccurrenceAuditOptions = {},
): Promise<FlowOccurrenceRecordDto> {
  if (!isUuid(occurrenceId)) {
    throw new ValidationError("Invalid occurrence id: expected UUID", {
      code: "INVALID_OCCURRENCE_ID",
    });
  }
  if (!isUuid(input.transactionId)) {
    throw new ValidationError("Invalid transactionId: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }

  const caller = await assertWriterRole(tx);
  const subsEnabled = await enabled(tx, "subscriptions_cards");
  const contractsEnabled = await enabled(tx, "contracts");
  const assetCostsEnabled = await enabled(tx, "asset_costs");
  if (!subsEnabled && !contractsEnabled && !assetCostsEnabled) {
    throw new ForbiddenError(
      "Module 'subscriptions_cards' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }

  // Lock occurrence FOR UPDATE first
  const occRes = await tx.client.query<FlowOccurrenceDbRow>(
    `${FLOW_OCCURRENCE_SELECT_SQL}
     WHERE fo.id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [occurrenceId],
  );
  const existing = occRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Flow occurrence not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (existing.rent_due_id != null) {
    throw new ConflictError(
      "Rent due occurrences must be settled via POST /assets/:id/rent/receipts so rent receipts and arrears remain synchronized",
      {
        code: "RENT_DUE_USE_RECEIPT_ENDPOINT",
        details: {
          occurrenceId: existing.id,
          rentDueId: existing.rent_due_id,
        },
      },
    );
  }
  if (existing.business_reserve_id != null) {
    throw new ConflictError(
      "Business reserve occurrences must be settled via POST /business/reserves/:id/payments so reserve allocations stay synchronized",
      {
        code: "BUSINESS_RESERVE_USE_PAYMENT_ENDPOINT",
        details: {
          occurrenceId: existing.id,
          businessReserveId: existing.business_reserve_id,
        },
      },
    );
  }

  const isContractOnlyOccurrence =
    existing.contract_payment_id != null &&
    existing.scheduled_flow_id === null &&
    existing.subscription_id === null &&
    existing.loan_id === null &&
    existing.oki_statement_id === null &&
    existing.oki_tax_year === null;

  if (isContractOnlyOccurrence && !contractsEnabled) {
    throw new ForbiddenError(
      "Module 'contracts' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
  if (!isContractOnlyOccurrence && !subsEnabled) {
    let allowedViaAssetCosts = false;
    if (
      assetCostsEnabled &&
      existing.subscription_id === null &&
      existing.oki_statement_id === null &&
      existing.oki_tax_year === null &&
      (existing.scheduled_flow_id !== null || existing.loan_id !== null)
    ) {
      let sfAssetLinked = existing.scheduled_flow_id === null;
      if (existing.scheduled_flow_id !== null) {
        const sfAssetRes = await tx.client.query<{ asset_id: string | null }>(
          `SELECT asset_id FROM public.scheduled_flows WHERE id = $1::uuid LIMIT 1`,
          [existing.scheduled_flow_id],
        );
        sfAssetLinked = sfAssetRes.rows[0]?.asset_id != null;
      }
      let loanAssetLinked = existing.loan_id === null;
      if (existing.loan_id !== null) {
        const loanAssetRes = await tx.client.query<{ property_id: string | null }>(
          `SELECT property_id FROM public.loans WHERE id = $1::uuid LIMIT 1`,
          [existing.loan_id],
        );
        loanAssetLinked = loanAssetRes.rows[0]?.property_id != null;
      }
      allowedViaAssetCosts = sfAssetLinked && loanAssetLinked;
    }
    if (!allowedViaAssetCosts) {
      throw new ForbiddenError(
        "Module 'subscriptions_cards' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
  }

  if (input.revision !== undefined) {
    const expectedRev = assertPgBigInt(
      BigInt(input.revision),
      "flow occurrence expected revision",
    );
    if (BigInt(existing.revision) !== expectedRev) {
      throw new ConflictError(
        "Flow occurrence revision mismatch; reload and retry",
        { code: "REVISION_CONFLICT" },
      );
    }
  }

  if (existing.state === "cancelled") {
    throw new ConflictError(
      "Cannot match a payment to a cancelled flow occurrence",
      { code: "OCCURRENCE_CANCELLED" },
    );
  }
  if (existing.state === "paid") {
    if (existing.transaction_id === input.transactionId) {
      return mapFlowOccurrenceRecordDto(existing);
    }
    throw new ConflictError(
      "Flow occurrence is already paid and matched to another transaction",
      { code: "OCCURRENCE_ALREADY_PAID" },
    );
  }

  // Lock target transaction FOR SHARE so concurrent voiding serializes cleanly
  const txRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    amount_minor: string;
    status: "posted" | "voided";
    voided_at: Date | string | null;
    posting_kind: "ordinary" | "balance_adjustment";
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       amount_minor::text AS amount_minor,
       status,
       voided_at,
       posting_kind
     FROM public.transactions
     WHERE id = $1::uuid
     LIMIT 1
     FOR SHARE`,
    [input.transactionId],
  );
  const txRow = txRes.rows[0];
  if (!txRow) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (
    txRow.workspace_id !== existing.workspace_id ||
    txRow.scope_id !== existing.scope_id ||
    txRow.owner_user_id !== existing.owner_user_id ||
    txRow.visibility !== existing.visibility
  ) {
    throw new ValidationError(
      "Matched transaction must belong to the exact same scope as the flow occurrence",
      { code: "SCOPE_MISMATCH" },
    );
  }

  if (txRow.status !== "posted" || txRow.voided_at !== null) {
    throw new ValidationError(
      "Cannot match a non-posted or voided transaction to a flow occurrence",
      { code: "TRANSACTION_NOT_POSTED" },
    );
  }

  if (txRow.posting_kind !== "ordinary") {
    throw new ValidationError(
      "Balance adjustment transactions cannot be matched to forecast occurrences",
      { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
    );
  }

  const occAmt = assertPgBigInt(
    BigInt(existing.amount_minor),
    "flow_occurrences.amount_minor",
  );
  const txAmt = assertPgBigInt(
    BigInt(txRow.amount_minor),
    "transactions.amount_minor",
  );
  if (txAmt === 0n || (occAmt < 0n) !== (txAmt < 0n)) {
    throw new ValidationError(
      "Matched transaction direction (inflow vs outflow) must be non-zero and match the occurrence direction",
      { code: "SIGN_MISMATCH" },
    );
  }

  const updatedRes = await tx.client.query<FlowOccurrenceDbRow>(
    `UPDATE public.flow_occurrences
     SET state = 'paid',
         transaction_id = $2::uuid,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $3::uuid
       AND scope_id = $4::uuid
       AND id = $1::uuid
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       occurrence_key,
       due_on::text AS due_on,
       amount_minor::text AS amount_minor,
       currency,
       state,
       scheduled_flow_id,
       subscription_id,
       loan_id,
       oki_statement_id,
       oki_tax_year,
       contract_payment_id,
       rent_due_id,
       business_reserve_id,
       transaction_id,
       created_at,
       updated_at,
       revision::text AS revision`,
    [existing.id, txRow.id, existing.workspace_id, existing.scope_id],
  );
  const updated = updatedRes.rows[0]!;

  scheduleOccurrenceAudit(tx, auditOptions, {
    actor: caller.userId,
    action: FLOW_OCCURRENCE_MATCH_AUDIT_ACTION,
    result: "success",
    scope: {
      workspace_id: existing.workspace_id,
      scope_id: existing.scope_id,
      owner_user_id: existing.owner_user_id,
      visibility: existing.visibility,
    },
  });

  return mapFlowOccurrenceRecordDto(updated);
}

// =============================================================================
// 3. HTTP v1 Route Registration
// =============================================================================

export function registerOccurrenceRoutes(
  app: FastifyInstance,
  options: RegisterOccurrenceRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "GET",
    path: "/forecast/occurrences",
    scope: "read:reports",
    idempotent: false,
    summary:
      "List persisted forecast flow occurrences in the active scope view (remains readable even when subscriptions_cards is disabled)",
    tags: ["forecast"],
    querySchema: ListFlowOccurrencesQuerySchema,
    responseSchema: ListFlowOccurrencesResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped((tx) => listFlowOccurrences(tx, query));
      return { statusCode: 200, body };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/forecast/occurrences",
    scope: "write:transactions",
    summary:
      "Create or materialize a persisted forecast flow occurrence linking one or more same-scope payment sources under a shared occurrence key (requires subscriptions_cards, or standalone contracts for contract-payment-only occurrences)",
    tags: ["forecast"],
    bodySchema: CreateFlowOccurrenceBodySchema,
    responseSchema: FlowOccurrenceResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const occurrence = await createFlowOccurrence(tx!, ctx, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return { statusCode: 201, body: { occurrence } };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/forecast/occurrences/:id/match",
    scope: "write:transactions",
    summary:
      "Match a persisted forecast flow occurrence to a posted ordinary transaction, marking it paid and protecting the linked transaction from import rollback (requires subscriptions_cards, or standalone contracts for contract-payment-only occurrences)",
    tags: ["forecast"],
    paramsSchema: FlowOccurrenceIdParamsSchema,
    bodySchema: MatchFlowOccurrenceBodySchema,
    responseSchema: FlowOccurrenceResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const occurrence = await matchFlowOccurrence(tx!, params.id, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return { statusCode: 200, body: { occurrence } };
    },
  });
}
