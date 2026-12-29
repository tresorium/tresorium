import {
  type ContractDeadlineDto,
  type ContractDeadlineItemDto,
  ContractDeadlinesQuerySchema,
  type ContractDeadlinesResponseDto,
  ContractDeadlinesResponseSchema,
  type ContractDto,
  ContractIdParamsSchema,
  type ContractPaymentDto,
  ContractPaymentIdParamsSchema,
  ContractPaymentResponseSchema,
  type ContractReminderDto,
  ContractReminderIdParamsSchema,
  ContractResponseSchema,
  type CreateContractBodyDto,
  CreateContractBodySchema,
  type CreateContractPaymentBodyDto,
  CreateContractPaymentBodySchema,
  type ListContractsQueryDto,
  ListContractsQuerySchema,
  type ListContractsResponseDto,
  ListContractsResponseSchema,
  NoContentResponseSchema,
  type UpdateContractBodyDto,
  UpdateContractBodySchema,
  type UpdateContractRemindersBodyDto,
  UpdateContractRemindersBodySchema,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  type CalculationReport,
  type CalculationReportSource,
  ConflictError,
  CONTRACT_DEADLINES_CALC_VERSION,
  type ContractDecision,
  type ContractKind,
  type ContractNoticeUnit,
  type ContractPaymentCadence,
  type ContractReminderKind,
  type ContractReminderStatus,
  type ContractSuggestionSource,
  type Ctx,
  type Day,
  type Deadline,
  DEFAULT_CONTRACT_REMINDER_LAST_OFFSETS,
  DEFAULT_CONTRACT_REMINDER_OPEN_OFFSETS,
  ForbiddenError,
  type Id,
  isRole,
  isUuid,
  NotFoundError,
  normalizeCurrency,
  type Period,
  type PropertyAssetKind,
  type Role,
  type Scope,
  type SubscriptionStatus,
  type SupportedCurrency,
  ValidationError,
  validateNoticeWindow,
  type View,
  type Visibility,
} from "@tresorium/core";
import { assertScope, registerAfterCommit, type Tx } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone, resolveTargetScope } from "./accounts.js";
import {
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  ensureContractRemindJobHandlerRegistered,
  normalizeReminderOffsets,
  syncScheduledRemindersForContract,
} from "./contractJobs.js";
import {
  cancelPendingJobsForResources,
  syncContractRemindSchedule,
} from "./jobs.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

const CONTRACT_CREATE_AUDIT_ACTION = "contract.create";
const CONTRACT_UPDATE_AUDIT_ACTION = "contract.update";
const CONTRACT_PAYMENT_CREATE_AUDIT_ACTION = "contract.payment_create";
const CONTRACT_PAYMENT_DELETE_AUDIT_ACTION = "contract.payment_delete";
const CONTRACT_REMINDERS_UPDATE_AUDIT_ACTION = "contract.reminders.update";
const CONTRACT_REMINDER_DISMISS_AUDIT_ACTION = "contract.reminder.dismiss";

export interface ContractAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface RegisterContractRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

interface CallerContext {
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}

interface WorkspaceMeta {
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
}

interface ContractJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly provider: string | null;
  readonly policy_number: string | null;
  readonly kind: ContractKind;
  readonly starts_on: string;
  readonly ends_on: string | null;
  readonly auto_renew: boolean;
  readonly renewal_minor: string | null;
  readonly renewal_currency: string | null;
  readonly notice_opens: string | null;
  readonly notice_count: number | null;
  readonly notice_unit: ContractNoticeUnit;
  readonly notice_override: string | null;
  readonly notice_sent_on: string | null;
  readonly notice_confirmed_on: string | null;
  readonly decision: ContractDecision;
  readonly verified: boolean;
  readonly suggestion_source: ContractSuggestionSource | null;
  readonly reminder_open_offsets: number[] | null;
  readonly reminder_last_offsets: number[] | null;
  readonly document_id: string | null;
  readonly asset_id: string | null;
  readonly account_id: string | null;
  readonly subscription_id: string | null;
  readonly notes: string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
  readonly doc_id: string | null;
  readonly doc_type: "receipt" | "invoice" | "bill" | null;
  readonly doc_vendor_name: string | null;
  readonly doc_original_filename: string | null;
  readonly prop_id: string | null;
  readonly prop_name: string | null;
  readonly prop_asset_kind: PropertyAssetKind | null;
  readonly acc_id: string | null;
  readonly acc_name: string | null;
  readonly acc_currency: string | null;
  readonly sub_id: string | null;
  readonly sub_label: string | null;
  readonly sub_payee: string | null;
  readonly sub_status: SubscriptionStatus | null;
}

interface ContractPaymentDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly contract_id: string;
  readonly scheduled_flow_id: string | null;
  readonly subscription_id: string | null;
  readonly label: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly cadence: ContractPaymentCadence;
  readonly starts_on: string;
  readonly ends_on: string | null;
  readonly next_due_on: string;
  readonly obligation_ends_on: string | null;
  readonly active: boolean;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface ContractReminderDbRow {
  readonly id: string;
  readonly contract_id: string;
  readonly contract_revision: string;
  readonly window_key: string;
  readonly kind: ContractReminderKind;
  readonly offset_days: number;
  readonly target_day: string;
  readonly remind_on: string;
  readonly status: ContractReminderStatus;
  readonly sent_at: Date | string | null;
  readonly cancelled_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

const CONTRACT_JOINED_SELECT_SQL = `
  SELECT
    c.id,
    c.workspace_id,
    c.scope_id,
    c.owner_user_id,
    c.visibility,
    c.name,
    c.provider,
    c.policy_number,
    c.kind,
    c.starts_on::text AS starts_on,
    c.ends_on::text AS ends_on,
    c.auto_renew,
    c.renewal_minor::text AS renewal_minor,
    c.renewal_currency,
    c.notice_opens::text AS notice_opens,
    c.notice_count,
    c.notice_unit,
    c.notice_override::text AS notice_override,
    c.notice_sent_on::text AS notice_sent_on,
    c.notice_confirmed_on::text AS notice_confirmed_on,
    c.decision,
    c.verified,
    c.suggestion_source,
    c.reminder_open_offsets,
    c.reminder_last_offsets,
    c.document_id,
    c.asset_id,
    c.account_id,
    c.subscription_id,
    c.notes,
    c.archived_at,
    c.created_at,
    c.updated_at,
    c.revision::text AS revision,
    d.id AS doc_id,
    d.doc_type,
    d.vendor_name AS doc_vendor_name,
    d.original_filename AS doc_original_filename,
    p.id AS prop_id,
    p.name AS prop_name,
    p.asset_kind AS prop_asset_kind,
    a.id AS acc_id,
    a.name AS acc_name,
    a.currency AS acc_currency,
    s.id AS sub_id,
    s.label AS sub_label,
    s.payee AS sub_payee,
    s.status AS sub_status
  FROM public.contracts AS c
  LEFT JOIN public.documents AS d
    ON d.workspace_id = c.workspace_id
   AND d.scope_id = c.scope_id
   AND d.id = c.document_id
   AND d.status = 'ready'
   AND d.deleted_at IS NULL
  LEFT JOIN public.properties AS p
    ON p.workspace_id = c.workspace_id
   AND p.scope_id = c.scope_id
   AND p.id = c.asset_id
  LEFT JOIN public.accounts AS a
    ON a.workspace_id = c.workspace_id
   AND a.scope_id = c.scope_id
   AND a.id = c.account_id
  LEFT JOIN public.subscriptions AS s
    ON s.workspace_id = c.workspace_id
   AND s.scope_id = c.scope_id
   AND s.id = c.subscription_id
`;

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function toIsoInstantOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toIsoInstant(value);
}

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return assertIsoDay(value.toISOString().slice(0, 10));
  return assertIsoDay(String(value).slice(0, 10));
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

function scheduleContractAudit(
  tx: Tx,
  options: ContractAuditOptions,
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
      // Post-commit audit logging must not break committed mutations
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
    throw new ForbiddenError("Viewers cannot create or modify contracts", {
      code: "FORBIDDEN",
    });
  }
  return caller;
}

async function getWorkspaceMeta(tx: Tx): Promise<WorkspaceMeta> {
  const res = await tx.client.query<{
    base_currency: string;
    timezone: string;
  }>(
    `SELECT base_currency, timezone
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return {
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: row.timezone?.trim() || "UTC",
  };
}

async function assertSameScopeLinksExist(
  tx: Tx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  links: {
    readonly documentId?: Id | null;
    readonly assetId?: Id | null;
    readonly accountId?: Id | null;
    readonly subscriptionId?: Id | null;
    readonly scheduledFlowId?: Id | null;
  },
): Promise<void> {
  if (links.documentId) {
    const res = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.documents
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
         AND status = 'ready'
         AND deleted_at IS NULL
       LIMIT 1`,
      [scope.workspaceId, scope.scopeId, links.documentId],
    );
    if (res.rows.length === 0) {
      throw new NotFoundError("Linked document not found in contract scope", {
        code: "DOCUMENT_NOT_FOUND",
      });
    }
  }

  if (links.assetId) {
    const res = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.properties
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [scope.workspaceId, scope.scopeId, links.assetId],
    );
    if (res.rows.length === 0) {
      throw new NotFoundError("Linked asset property not found in contract scope", {
        code: "ASSET_NOT_FOUND",
      });
    }
  }

  if (links.accountId) {
    const res = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.accounts
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [scope.workspaceId, scope.scopeId, links.accountId],
    );
    if (res.rows.length === 0) {
      throw new NotFoundError("Linked account not found in contract scope", {
        code: "ACCOUNT_NOT_FOUND",
      });
    }
  }

  if (links.subscriptionId) {
    const res = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.subscriptions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [scope.workspaceId, scope.scopeId, links.subscriptionId],
    );
    if (res.rows.length === 0) {
      throw new NotFoundError("Linked subscription not found in contract scope", {
        code: "SUBSCRIPTION_NOT_FOUND",
      });
    }
  }

  if (links.scheduledFlowId) {
    const res = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.scheduled_flows
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [scope.workspaceId, scope.scopeId, links.scheduledFlowId],
    );
    if (res.rows.length === 0) {
      throw new NotFoundError("Linked scheduled flow not found in contract scope", {
        code: "SCHEDULED_FLOW_NOT_FOUND",
      });
    }
  }
}

function mapContractPaymentDto(row: ContractPaymentDbRow): ContractPaymentDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    contractId: row.contract_id,
    scheduledFlowId: row.scheduled_flow_id,
    subscriptionId: row.subscription_id,
    label: row.label,
    amountMinor: assertPgBigInt(
      BigInt(row.amount_minor),
      "contract_payments.amount_minor",
    ).toString(10),
    currency: normalizeCurrency(row.currency),
    cadence: row.cadence,
    startsOn: assertIsoDay(String(row.starts_on).slice(0, 10)),
    endsOn: toIsoDayOrNull(row.ends_on),
    nextDueOn: assertIsoDay(String(row.next_due_on).slice(0, 10)),
    obligationEndsOn: toIsoDayOrNull(row.obligation_ends_on),
    active: Boolean(row.active),
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapContractReminderDto(row: ContractReminderDbRow): ContractReminderDto {
  return {
    id: row.id,
    contractId: row.contract_id,
    contractRevision: BigInt(row.contract_revision).toString(10),
    windowKey: row.window_key,
    kind: row.kind,
    offsetDays: Number(row.offset_days),
    targetDay: assertIsoDay(String(row.target_day).slice(0, 10)),
    remindOn: assertIsoDay(String(row.remind_on).slice(0, 10)),
    status: row.status,
    sentAt: toIsoInstantOrNull(row.sent_at),
    cancelledAt: toIsoInstantOrNull(row.cancelled_at),
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapContractDto(
  row: ContractJoinedRow,
  payments: readonly ContractPaymentDto[],
  reminders: readonly ContractReminderDto[],
): ContractDto {
  const startsOn = assertIsoDay(String(row.starts_on).slice(0, 10));
  const endsOn = toIsoDayOrNull(row.ends_on);
  const noticeOpens = toIsoDayOrNull(row.notice_opens);
  const noticeOverride = toIsoDayOrNull(row.notice_override);
  const noticeSentOn = toIsoDayOrNull(row.notice_sent_on);
  const noticeConfirmedOn = toIsoDayOrNull(row.notice_confirmed_on);
  const noticeCount =
    row.notice_count !== null && row.notice_count !== undefined
      ? Number(row.notice_count)
      : null;

  const validated = validateNoticeWindow({
    startsOn,
    endsOn,
    noticeOpens,
    noticeCount,
    noticeUnit: row.notice_unit,
    noticeOverride,
    noticeSentOn,
    noticeConfirmedOn,
  });

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    provider: row.provider,
    policyNumber: row.policy_number,
    kind: row.kind,
    startsOn,
    endsOn,
    autoRenew: Boolean(row.auto_renew),
    renewalMinor:
      row.renewal_minor !== null
        ? assertPgBigInt(
            BigInt(row.renewal_minor),
            "contracts.renewal_minor",
          ).toString(10)
        : null,
    renewalCurrency:
      row.renewal_currency !== null
        ? normalizeCurrency(row.renewal_currency)
        : null,
    noticeOpens,
    noticeCount: validated.noticeCount,
    noticeUnit: row.notice_unit,
    noticeOverride,
    noticeDeadline: validated.last,
    calculationMethod: validated.calculationMethod,
    noticeSentOn,
    noticeConfirmedOn,
    decision: row.decision,
    verified: Boolean(row.verified),
    suggestionSource: row.suggestion_source,
    reminderOpenOffsets: Array.isArray(row.reminder_open_offsets)
      ? row.reminder_open_offsets.map((n) => Number(n))
      : [...DEFAULT_CONTRACT_REMINDER_OPEN_OFFSETS],
    reminderLastOffsets: Array.isArray(row.reminder_last_offsets)
      ? row.reminder_last_offsets.map((n) => Number(n))
      : [...DEFAULT_CONTRACT_REMINDER_LAST_OFFSETS],
    documentId: row.doc_id ? row.document_id : null,
    assetId: row.asset_id,
    accountId: row.account_id,
    subscriptionId: row.subscription_id,
    document:
      row.doc_id && row.doc_type
        ? {
            id: row.doc_id,
            docType: row.doc_type,
            vendorName: row.doc_vendor_name,
            originalFilename: row.doc_original_filename,
          }
        : null,
    asset:
      row.prop_id && row.prop_name && row.prop_asset_kind
        ? {
            id: row.prop_id,
            name: row.prop_name,
            assetKind: row.prop_asset_kind,
          }
        : null,
    account:
      row.acc_id && row.acc_name && row.acc_currency
        ? {
            id: row.acc_id,
            name: row.acc_name,
            currency: normalizeCurrency(row.acc_currency),
          }
        : null,
    subscription:
      row.sub_id && row.sub_label && row.sub_payee && row.sub_status
        ? {
            id: row.sub_id,
            label: row.sub_label,
            payee: row.sub_payee,
            status: row.sub_status,
          }
        : null,
    notes: row.notes,
    payments: [...payments],
    reminders: [...reminders],
    archivedAt: toIsoInstantOrNull(row.archived_at),
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

async function loadChildrenByContractIds(
  tx: Tx,
  contractIds: readonly Id[],
): Promise<{
  readonly paymentsByContract: Map<Id, ContractPaymentDto[]>;
  readonly remindersByContract: Map<Id, ContractReminderDto[]>;
}> {
  const paymentsByContract = new Map<Id, ContractPaymentDto[]>();
  const remindersByContract = new Map<Id, ContractReminderDto[]>();
  if (contractIds.length === 0) {
    return { paymentsByContract, remindersByContract };
  }

  const payRes = await tx.client.query<ContractPaymentDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       contract_id, scheduled_flow_id, subscription_id,
       label, amount_minor::text AS amount_minor, currency, cadence,
       starts_on::text AS starts_on, ends_on::text AS ends_on,
       next_due_on::text AS next_due_on,
       obligation_ends_on::text AS obligation_ends_on,
       active, created_at, updated_at, revision::text AS revision
     FROM public.contract_payments
     WHERE contract_id = ANY($1::uuid[])
     ORDER BY next_due_on ASC, id ASC`,
    [contractIds],
  );
  const remRes = await tx.client.query<ContractReminderDbRow>(
    `SELECT
       id, contract_id, contract_revision::text AS contract_revision,
       window_key, kind, offset_days,
       target_day::text AS target_day, remind_on::text AS remind_on,
       status, sent_at, cancelled_at, created_at, updated_at,
       revision::text AS revision
     FROM public.contract_reminders
     WHERE contract_id = ANY($1::uuid[])
     ORDER BY remind_on ASC, id ASC`,
    [contractIds],
  );

  for (const p of payRes.rows) {
    const list = paymentsByContract.get(p.contract_id) ?? [];
    list.push(mapContractPaymentDto(p));
    paymentsByContract.set(p.contract_id, list);
  }
  for (const r of remRes.rows) {
    const list = remindersByContract.get(r.contract_id) ?? [];
    list.push(mapContractReminderDto(r));
    remindersByContract.set(r.contract_id, list);
  }

  return { paymentsByContract, remindersByContract };
}

async function loadContractDtoById(tx: Tx, id: Id): Promise<ContractDto> {
  const res = await tx.client.query<ContractJoinedRow>(
    `${CONTRACT_JOINED_SELECT_SQL}
     WHERE c.id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Contract not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const { paymentsByContract, remindersByContract } =
    await loadChildrenByContractIds(tx, [row.id]);
  return mapContractDto(
    row,
    paymentsByContract.get(row.id) ?? [],
    remindersByContract.get(row.id) ?? [],
  );
}

// =============================================================================
// 1. Public M3v2-25 Service: `getContractDeadlines`
// =============================================================================

interface EvaluatedDeadlinesResult {
  readonly report: CalculationReport<Deadline[]>;
  readonly items: ContractDeadlineItemDto[];
}

async function evaluateContractDeadlines(
  tx: Tx,
  view: View,
  period: Period,
): Promise<EvaluatedDeadlinesResult> {
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError(
      "Period 'from' must strictly precede 'to' ([from, to))",
      { code: "INVALID_DATE_RANGE" },
    );
  }

  const scopeIds = await visibleScopes(tx, view);
  const meta = await getWorkspaceMeta(tx);
  const asOf = getTodayInTimeZone(meta.timezone);

  const assumptions: string[] = [
    "Half-open report period [from, to)",
    "Calendar-month subtraction clamps to the last valid calendar day of the target month (never 30-day approximation)",
    "Manual notice override takes precedence over computed calendar deadlines",
    "Unverified OCR or AI suggested dates require explicit human confirmation",
  ];

  if (scopeIds.length === 0) {
    return {
      report: {
        value: [],
        period: { from, to },
        currency: meta.baseCurrency,
        complete: true,
        missing: [],
        sources: [],
        asOf,
        version: CONTRACT_DEADLINES_CALC_VERSION,
        assumptions,
      },
      items: [],
    };
  }

  const res = await tx.client.query<ContractJoinedRow>(
    `${CONTRACT_JOINED_SELECT_SQL}
     WHERE c.scope_id = ANY($1::uuid[])
       AND c.archived_at IS NULL
     ORDER BY c.ends_on ASC NULLS LAST, c.notice_opens ASC NULLS LAST, c.id ASC`,
    [scopeIds],
  );

  interface EntryWithSort {
    readonly sortLast: string;
    readonly sortOpens: string;
    readonly id: Id;
    readonly deadline: Deadline;
    readonly item: ContractDeadlineItemDto;
    readonly source: CalculationReportSource;
  }

  const matched: EntryWithSort[] = [];
  const missing: string[] = [];

  for (const row of res.rows) {
    const startsOn = assertIsoDay(String(row.starts_on).slice(0, 10));
    const endsOn = toIsoDayOrNull(row.ends_on);
    const noticeOpens = toIsoDayOrNull(row.notice_opens);
    const noticeOverride = toIsoDayOrNull(row.notice_override);
    const noticeSentOn = toIsoDayOrNull(row.notice_sent_on);
    const noticeConfirmedOn = toIsoDayOrNull(row.notice_confirmed_on);
    const noticeCount =
      row.notice_count !== null && row.notice_count !== undefined
        ? Number(row.notice_count)
        : null;

    // Skip open-ended contracts with no configured notice window dates at all
    if (noticeOpens === null && endsOn === null && noticeOverride === null) {
      continue;
    }

    const validated = validateNoticeWindow({
      startsOn,
      endsOn,
      noticeOpens,
      noticeCount,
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
    const windowEnd: Day = validated.last ?? endsOn ?? effectiveOpens;

    // Half-open [from, to) overlap with closed notice window [effectiveOpens, windowEnd]
    if (!(effectiveOpens < to && windowEnd >= from)) {
      continue;
    }

    const renewal =
      row.renewal_minor !== null && row.renewal_currency !== null
        ? {
            minor: assertPgBigInt(
              BigInt(row.renewal_minor),
              "contracts.renewal_minor",
            ),
            currency: normalizeCurrency(row.renewal_currency),
          }
        : null;

    if (validated.last === null) {
      missing.push(`contract:${row.id}:manual_deadline_missing`);
    }
    if (!row.verified) {
      missing.push(`contract:${row.id}:unverified_suggestion`);
    }

    const dl: Deadline = {
      id: row.id,
      opens: effectiveOpens,
      last: validated.last,
      renewal,
    };

    const item: ContractDeadlineItemDto = {
      contractId: row.id,
      visibility: row.visibility,
      name: row.name,
      provider: row.provider,
      policyNumber: row.policy_number,
      kind: row.kind,
      startsOn,
      endsOn,
      autoRenew: Boolean(row.auto_renew),
      opens: effectiveOpens,
      last: validated.last,
      calculationMethod: validated.calculationMethod,
      noticeUnit: row.notice_unit,
      noticeCount: validated.noticeCount,
      noticeOverride,
      renewal: renewal
        ? {
            minor: renewal.minor.toString(10),
            currency: renewal.currency,
          }
        : null,
      decision: row.decision,
      noticeSentOn,
      noticeConfirmedOn,
      verified: Boolean(row.verified),
      suggestionSource: row.suggestion_source,
      document:
        row.doc_id && row.doc_type
          ? {
              id: row.doc_id,
              docType: row.doc_type,
              vendorName: row.doc_vendor_name,
              originalFilename: row.doc_original_filename,
            }
          : null,
      asset:
        row.prop_id && row.prop_name && row.prop_asset_kind
          ? {
              id: row.prop_id,
              name: row.prop_name,
              assetKind: row.prop_asset_kind,
            }
          : null,
      account:
        row.acc_id && row.acc_name && row.acc_currency
          ? {
              id: row.acc_id,
              name: row.acc_name,
              currency: normalizeCurrency(row.acc_currency),
            }
          : null,
      subscription:
        row.sub_id && row.sub_label && row.sub_payee && row.sub_status
          ? {
              id: row.sub_id,
              label: row.sub_label,
              payee: row.sub_payee,
              status: row.sub_status,
            }
          : null,
      revision: BigInt(row.revision).toString(10),
    };

    matched.push({
      sortLast: validated.last ?? endsOn ?? "9999-12-31",
      sortOpens: effectiveOpens,
      id: row.id,
      deadline: dl,
      item,
      source: {
        id: row.id,
        day: validated.last ?? endsOn ?? effectiveOpens,
        version: BigInt(row.revision).toString(10),
      },
    });
  }

  matched.sort((a, b) => {
    if (a.sortLast !== b.sortLast) return a.sortLast < b.sortLast ? -1 : 1;
    if (a.sortOpens !== b.sortOpens) return a.sortOpens < b.sortOpens ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    report: {
      value: matched.map((m) => m.deadline),
      period: { from, to },
      currency: meta.baseCurrency,
      complete: missing.length === 0,
      missing,
      sources: matched.map((m) => m.source),
      asOf,
      version: CONTRACT_DEADLINES_CALC_VERSION,
      assumptions,
    },
    items: matched.map((m) => m.item),
  };
}

/**
 * Public M3v2-25 service contract: returns upcoming notice deadlines for
 * contracts visible in `view` overlapping half-open `period` (`[from, to)`).
 */
export async function getContractDeadlines(
  tx: Tx,
  view: View,
  period: Period,
): Promise<CalculationReport<Deadline[]>> {
  const evaluated = await evaluateContractDeadlines(tx, view, period);
  return evaluated.report;
}

// =============================================================================
// 2. CRUD & Payment Services
// =============================================================================

export async function listContracts(
  tx: Tx,
  query: ListContractsQueryDto = {},
): Promise<ListContractsResponseDto> {
  const view = parseViewParam(query.view, "all");
  const caller = await readCallerContext(tx);
  const scopeIds = await visibleScopes(tx, view);
  const meta = await getWorkspaceMeta(tx);
  const canWrite = caller.role === "owner" || caller.role === "member";
  const includeArchived = query.includeArchived === "true";

  if (scopeIds.length === 0) {
    return {
      view,
      baseCurrency: meta.baseCurrency,
      canWrite,
      contracts: [],
    };
  }

  const res = await tx.client.query<ContractJoinedRow>(
    `${CONTRACT_JOINED_SELECT_SQL}
     WHERE c.scope_id = ANY($1::uuid[])
       AND ($2::text IS NULL OR c.kind = $2::text)
       AND ($3::boolean = true OR c.archived_at IS NULL)
       AND ($4::uuid IS NULL OR c.asset_id = $4::uuid)
     ORDER BY c.archived_at NULLS FIRST, c.ends_on ASC NULLS LAST, c.created_at DESC, c.id ASC`,
    [scopeIds, query.kind ?? null, includeArchived, query.assetId ?? null],
  );

  const ids = res.rows.map((r) => r.id);
  const { paymentsByContract, remindersByContract } =
    await loadChildrenByContractIds(tx, ids);

  return {
    view,
    baseCurrency: meta.baseCurrency,
    canWrite,
    contracts: res.rows.map((row) =>
      mapContractDto(
        row,
        paymentsByContract.get(row.id) ?? [],
        remindersByContract.get(row.id) ?? [],
      ),
    ),
  };
}

export async function createContract(
  tx: Tx,
  ctx: Ctx,
  input: CreateContractBodyDto,
  auditOptions: ContractAuditOptions = {},
): Promise<ContractDto> {
  const caller = await assertWriterRole(tx);
  const visibility: Visibility = input.visibility ?? "private";
  const targetScope = await resolveTargetScope(tx, ctx, visibility);
  await assertScope(tx, targetScope);

  const name = input.name.trim();
  const provider =
    input.provider && input.provider.trim().length > 0
      ? input.provider.trim()
      : null;
  const policyNumber =
    input.policyNumber && input.policyNumber.trim().length > 0
      ? input.policyNumber.trim()
      : null;
  const notes =
    input.notes && input.notes.trim().length > 0 ? input.notes.trim() : null;

  assertNoCardSecretsInText(name, "name");
  if (provider) assertNoCardSecretsInText(provider, "provider");
  if (policyNumber) assertNoCardSecretsInText(policyNumber, "policyNumber");
  if (notes) assertNoCardSecretsInText(notes, "notes");

  const renewalMinor =
    input.renewalMinor !== undefined && input.renewalMinor !== null
      ? assertPgBigInt(BigInt(input.renewalMinor), "contracts.renewalMinor")
      : null;
  const renewalCurrency =
    input.renewalCurrency !== undefined && input.renewalCurrency !== null
      ? normalizeCurrency(input.renewalCurrency)
      : null;
  if ((renewalMinor === null) !== (renewalCurrency === null)) {
    throw new ValidationError(
      "renewalMinor and renewalCurrency must both be set or both null",
      { code: "INVALID_RENEWAL_MONEY" },
    );
  }
  if (renewalMinor !== null && renewalMinor <= 0n) {
    throw new ValidationError("renewalMinor must be strictly positive", {
      code: "INVALID_RENEWAL_MONEY",
    });
  }

  const noticeUnit: ContractNoticeUnit = input.noticeUnit ?? "manual";
  const noticeSentOn =
    input.noticeSentOn !== undefined && input.noticeSentOn !== null
      ? assertIsoDay(input.noticeSentOn)
      : null;
  const noticeConfirmedOn =
    input.noticeConfirmedOn !== undefined && input.noticeConfirmedOn !== null
      ? assertIsoDay(input.noticeConfirmedOn)
      : null;

  const validated = validateNoticeWindow({
    startsOn: input.startsOn,
    endsOn: input.endsOn ?? null,
    noticeOpens: input.noticeOpens ?? null,
    noticeCount: input.noticeCount ?? null,
    noticeUnit,
    noticeOverride: input.noticeOverride ?? null,
    noticeSentOn,
    noticeConfirmedOn,
  });

  // OCR/AI suggestions ALWAYS start unverified and require explicit human confirmation
  const suggestionSource: ContractSuggestionSource | null =
    input.suggestionSource ?? null;
  const verified: boolean =
    suggestionSource !== null ? false : (input.verified ?? true);

  const decision: ContractDecision =
    input.decision ?? (noticeSentOn !== null ? "cancel" : "undecided");

  await assertSameScopeLinksExist(
    tx,
    { workspaceId: targetScope.workspace_id, scopeId: targetScope.scope_id },
    {
      documentId: input.documentId ?? null,
      assetId: input.assetId ?? null,
      accountId: input.accountId ?? null,
      subscriptionId: input.subscriptionId ?? null,
    },
  );

  const insRes = await tx.client.query<{ id: string }>(
    `INSERT INTO public.contracts (
       workspace_id, scope_id, owner_user_id, visibility,
       name, provider, policy_number, kind,
       starts_on, ends_on, auto_renew,
       renewal_minor, renewal_currency,
       notice_opens, notice_count, notice_unit, notice_override,
       notice_sent_on, notice_confirmed_on, decision,
       verified, suggestion_source,
       document_id, asset_id, account_id, subscription_id, notes
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::text, $6::text, $7::text, $8::text,
       $9::date, $10::date, $11::boolean,
       $12::bigint, $13::text,
       $14::date, $15::integer, $16::text, $17::date,
       $18::date, $19::date, $20::text,
       $21::boolean, $22::text,
       $23::uuid, $24::uuid, $25::uuid, $26::uuid, $27::text
     )
     RETURNING id`,
    [
      targetScope.workspace_id,
      targetScope.scope_id,
      targetScope.owner_user_id,
      targetScope.visibility,
      name,
      provider,
      policyNumber,
      input.kind,
      validated.startsOn,
      validated.endsOn,
      input.autoRenew ?? false,
      renewalMinor !== null ? renewalMinor.toString(10) : null,
      renewalCurrency,
      validated.noticeOpens,
      validated.noticeCount,
      validated.noticeUnit,
      validated.noticeOverride,
      noticeSentOn,
      noticeConfirmedOn,
      decision,
      verified,
      suggestionSource,
      input.documentId ?? null,
      input.assetId ?? null,
      input.accountId ?? null,
      input.subscriptionId ?? null,
      notes,
    ],
  );
  const contractId = insRes.rows[0]!.id;

  // Optional inline payment schedules
  if (input.payments && input.payments.length > 0) {
    for (const pay of input.payments) {
      await insertContractPaymentInScope(tx, targetScope, contractId, pay);
    }
  }

  // Ensure periodic contracts.remind schedule is active for this workspace
  await syncContractRemindSchedule(tx, { enabled: true });

  scheduleContractAudit(tx, auditOptions, {
    actor: caller.userId,
    action: CONTRACT_CREATE_AUDIT_ACTION,
    result: "success",
    scope: targetScope,
  });

  return loadContractDtoById(tx, contractId);
}

export async function updateContract(
  tx: Tx,
  contractId: Id,
  input: UpdateContractBodyDto,
  auditOptions: ContractAuditOptions = {},
): Promise<ContractDto> {
  if (!isUuid(contractId)) {
    throw new ValidationError("Invalid contract id: expected UUID", {
      code: "INVALID_CONTRACT_ID",
    });
  }
  const caller = await assertWriterRole(tx);

  const lockRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    name: string;
    provider: string | null;
    policy_number: string | null;
    kind: ContractKind;
    starts_on: string;
    ends_on: string | null;
    auto_renew: boolean;
    renewal_minor: string | null;
    renewal_currency: string | null;
    notice_opens: string | null;
    notice_count: number | null;
    notice_unit: ContractNoticeUnit;
    notice_override: string | null;
    notice_sent_on: string | null;
    notice_confirmed_on: string | null;
    decision: ContractDecision;
    verified: boolean;
    suggestion_source: ContractSuggestionSource | null;
    document_id: string | null;
    asset_id: string | null;
    account_id: string | null;
    subscription_id: string | null;
    notes: string | null;
    archived_at: Date | string | null;
    revision: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, provider, policy_number, kind,
       starts_on::text AS starts_on, ends_on::text AS ends_on, auto_renew,
       renewal_minor::text AS renewal_minor, renewal_currency,
       notice_opens::text AS notice_opens, notice_count, notice_unit,
       notice_override::text AS notice_override,
       notice_sent_on::text AS notice_sent_on,
       notice_confirmed_on::text AS notice_confirmed_on,
       decision, verified, suggestion_source,
       document_id, asset_id, account_id, subscription_id,
       notes, archived_at, revision::text AS revision
     FROM public.contracts
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [contractId],
  );
  const existing = lockRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Contract not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (input.expectedRevision !== undefined) {
    const expectedRev = assertPgBigInt(
      BigInt(input.expectedRevision),
      "contracts.expectedRevision",
    );
    if (BigInt(existing.revision) !== expectedRev) {
      throw new ConflictError(
        "Contract revision mismatch; reload and retry",
        {
          code: "REVISION_CONFLICT",
          details: {
            expectedRevision: expectedRev.toString(10),
            currentRevision: BigInt(existing.revision).toString(10),
          },
        },
      );
    }
  }

  const nextName =
    input.name !== undefined ? input.name.trim() : existing.name;
  const nextProvider =
    input.provider !== undefined
      ? input.provider && input.provider.trim().length > 0
        ? input.provider.trim()
        : null
      : existing.provider;
  const nextPolicyNumber =
    input.policyNumber !== undefined
      ? input.policyNumber && input.policyNumber.trim().length > 0
        ? input.policyNumber.trim()
        : null
      : existing.policy_number;
  const nextNotes =
    input.notes !== undefined
      ? input.notes && input.notes.trim().length > 0
        ? input.notes.trim()
        : null
      : existing.notes;

  assertNoCardSecretsInText(nextName, "name");
  if (nextProvider) assertNoCardSecretsInText(nextProvider, "provider");
  if (nextPolicyNumber) assertNoCardSecretsInText(nextPolicyNumber, "policyNumber");
  if (nextNotes) assertNoCardSecretsInText(nextNotes, "notes");

  const nextKind: ContractKind = input.kind ?? existing.kind;
  const nextStartsOn =
    input.startsOn !== undefined
      ? assertIsoDay(input.startsOn)
      : assertIsoDay(String(existing.starts_on).slice(0, 10));
  const nextEndsOn =
    input.endsOn !== undefined
      ? input.endsOn !== null
        ? assertIsoDay(input.endsOn)
        : null
      : toIsoDayOrNull(existing.ends_on);
  const nextAutoRenew =
    input.autoRenew !== undefined ? input.autoRenew : Boolean(existing.auto_renew);

  const nextRenewalMinor =
    input.renewalMinor !== undefined
      ? input.renewalMinor !== null
        ? assertPgBigInt(BigInt(input.renewalMinor), "contracts.renewalMinor")
        : null
      : existing.renewal_minor !== null
        ? BigInt(existing.renewal_minor)
        : null;
  const nextRenewalCurrency =
    input.renewalCurrency !== undefined
      ? input.renewalCurrency !== null
        ? normalizeCurrency(input.renewalCurrency)
        : null
      : existing.renewal_currency !== null
        ? normalizeCurrency(existing.renewal_currency)
        : null;
  if ((nextRenewalMinor === null) !== (nextRenewalCurrency === null)) {
    throw new ValidationError(
      "renewalMinor and renewalCurrency must both be set or both null",
      { code: "INVALID_RENEWAL_MONEY" },
    );
  }
  if (nextRenewalMinor !== null && nextRenewalMinor <= 0n) {
    throw new ValidationError("renewalMinor must be strictly positive", {
      code: "INVALID_RENEWAL_MONEY",
    });
  }

  const nextNoticeUnit: ContractNoticeUnit =
    input.noticeUnit ?? existing.notice_unit;
  const nextNoticeOpens =
    input.noticeOpens !== undefined
      ? input.noticeOpens !== null
        ? assertIsoDay(input.noticeOpens)
        : null
      : toIsoDayOrNull(existing.notice_opens);
  const nextNoticeCount =
    input.noticeCount !== undefined
      ? input.noticeCount
      : nextNoticeUnit === "manual"
        ? null
        : existing.notice_count !== null && existing.notice_count !== undefined
          ? Number(existing.notice_count)
          : null;
  const nextNoticeOverride =
    input.noticeOverride !== undefined
      ? input.noticeOverride !== null
        ? assertIsoDay(input.noticeOverride)
        : null
      : toIsoDayOrNull(existing.notice_override);
  const nextNoticeSentOn =
    input.noticeSentOn !== undefined
      ? input.noticeSentOn !== null
        ? assertIsoDay(input.noticeSentOn)
        : null
      : toIsoDayOrNull(existing.notice_sent_on);
  const nextNoticeConfirmedOn =
    input.noticeConfirmedOn !== undefined
      ? input.noticeConfirmedOn !== null
        ? assertIsoDay(input.noticeConfirmedOn)
        : null
      : toIsoDayOrNull(existing.notice_confirmed_on);

  const validated = validateNoticeWindow({
    startsOn: nextStartsOn,
    endsOn: nextEndsOn,
    noticeOpens: nextNoticeOpens,
    noticeCount: nextNoticeCount,
    noticeUnit: nextNoticeUnit,
    noticeOverride: nextNoticeOverride,
    noticeSentOn: nextNoticeSentOn,
    noticeConfirmedOn: nextNoticeConfirmedOn,
  });

  const nextSuggestionSource: ContractSuggestionSource | null =
    input.suggestionSource !== undefined
      ? input.suggestionSource
      : existing.suggestion_source;

  let nextVerified = Boolean(existing.verified);
  if (
    input.suggestionSource !== undefined &&
    input.suggestionSource !== null
  ) {
    // Any explicit OCR/AI suggestion payload unconditionally forces verified = false
    // until a human confirms separately without suggestionSource (or with null).
    nextVerified = false;
  } else if (input.verified !== undefined) {
    nextVerified = input.verified;
  }

  let nextDecision: ContractDecision =
    input.decision !== undefined ? input.decision : existing.decision;
  if (
    input.decision === undefined &&
    nextNoticeSentOn !== null &&
    existing.notice_sent_on === null &&
    existing.decision === "undecided"
  ) {
    nextDecision = "cancel";
  }

  const nextDocumentId =
    input.documentId !== undefined ? input.documentId : existing.document_id;
  const nextAssetId =
    input.assetId !== undefined ? input.assetId : existing.asset_id;
  const nextAccountId =
    input.accountId !== undefined ? input.accountId : existing.account_id;
  const nextSubscriptionId =
    input.subscriptionId !== undefined
      ? input.subscriptionId
      : existing.subscription_id;

  await assertSameScopeLinksExist(
    tx,
    { workspaceId: existing.workspace_id, scopeId: existing.scope_id },
    {
      documentId:
        input.documentId !== undefined ? nextDocumentId : undefined,
      assetId: input.assetId !== undefined ? nextAssetId : undefined,
      accountId: input.accountId !== undefined ? nextAccountId : undefined,
      subscriptionId:
        input.subscriptionId !== undefined ? nextSubscriptionId : undefined,
    },
  );

  // Reject reassigning a contract to a different property while rent_dues reference it on another property
  if (nextAssetId !== null && nextAssetId !== existing.asset_id) {
    const conflictingDueRes = await tx.client.query<{
      id: string;
      asset_id: string;
    }>(
      `SELECT id, asset_id
       FROM public.rent_dues
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND contract_id = $3::uuid
         AND asset_id <> $4::uuid
       LIMIT 1`,
      [existing.workspace_id, existing.scope_id, existing.id, nextAssetId],
    );
    if (conflictingDueRes.rows.length > 0) {
      throw new ConflictError(
        "Cannot reassign contract to a different property while rent_dues reference this contract on another property",
        {
          code: "CONTRACT_ASSET_MISMATCH",
          details: {
            contractId: existing.id,
            existingDueAssetId: conflictingDueRes.rows[0]!.asset_id,
            requestedAssetId: nextAssetId,
          },
        },
      );
    }
  }

  const archivedSql =
    input.archived === true
      ? "COALESCE(archived_at, now())"
      : input.archived === false
        ? "NULL"
        : "archived_at";

  const nextArchived =
    input.archived !== undefined
      ? input.archived
      : existing.archived_at !== null;
  const noticeDatesChanged =
    validated.startsOn !== assertIsoDay(String(existing.starts_on).slice(0, 10)) ||
    validated.endsOn !== toIsoDayOrNull(existing.ends_on) ||
    validated.noticeOpens !== toIsoDayOrNull(existing.notice_opens) ||
    validated.noticeCount !==
      (existing.notice_count !== null && existing.notice_count !== undefined
        ? Number(existing.notice_count)
        : null) ||
    validated.noticeUnit !== existing.notice_unit ||
    validated.noticeOverride !== toIsoDayOrNull(existing.notice_override) ||
    nextArchived !== (existing.archived_at !== null) ||
    nextVerified !== Boolean(existing.verified) ||
    !nextVerified ||
    nextDecision !== existing.decision ||
    nextDecision === "renewed" ||
    (nextDecision === "cancel" && nextNoticeConfirmedOn !== null);

  await tx.client.query(
    `UPDATE public.contracts
     SET name = $4::text,
         provider = $5::text,
         policy_number = $6::text,
         kind = $7::text,
         starts_on = $8::date,
         ends_on = $9::date,
         auto_renew = $10::boolean,
         renewal_minor = $11::bigint,
         renewal_currency = $12::text,
         notice_opens = $13::date,
         notice_count = $14::integer,
         notice_unit = $15::text,
         notice_override = $16::date,
         notice_sent_on = $17::date,
         notice_confirmed_on = $18::date,
         decision = $19::text,
         verified = $20::boolean,
         suggestion_source = $21::text,
         document_id = $22::uuid,
         asset_id = $23::uuid,
         account_id = $24::uuid,
         subscription_id = $25::uuid,
         notes = $26::text,
         archived_at = ${archivedSql},
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [
      existing.workspace_id,
      existing.scope_id,
      existing.id,
      nextName,
      nextProvider,
      nextPolicyNumber,
      nextKind,
      validated.startsOn,
      validated.endsOn,
      nextAutoRenew,
      nextRenewalMinor !== null ? nextRenewalMinor.toString(10) : null,
      nextRenewalCurrency,
      validated.noticeOpens,
      validated.noticeCount,
      validated.noticeUnit,
      validated.noticeOverride,
      nextNoticeSentOn,
      nextNoticeConfirmedOn,
      nextDecision,
      nextVerified,
      nextSuggestionSource,
      nextDocumentId,
      nextAssetId,
      nextAccountId,
      nextSubscriptionId,
      nextNotes,
    ],
  );

  // Revision invalidation: cancel any stale scheduled reminders & pending outbox jobs
  // when notice terms, verification, decision completion, or archive state change,
  // and immediately re-materialize scheduled reminders when the updated contract is eligible.
  if (noticeDatesChanged) {
    await tx.client.query(
      `UPDATE public.contract_reminders
       SET status = 'cancelled',
           cancelled_at = now(),
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND contract_id = $3::uuid
         AND status = 'scheduled'`,
      [existing.workspace_id, existing.scope_id, existing.id],
    );
    await cancelPendingJobsForResources(
      tx,
      { workspace_id: existing.workspace_id, scope_id: existing.scope_id },
      [existing.id],
      "contract_revision_changed",
    );

    const eligibleForReminders =
      !nextArchived &&
      nextVerified &&
      nextDecision !== "renewed" &&
      !(nextDecision === "cancel" && nextNoticeConfirmedOn !== null);
    if (eligibleForReminders) {
      await syncScheduledRemindersForContract(tx, existing.id);
      await syncContractRemindSchedule(tx, { enabled: true });
    }
  }

  scheduleContractAudit(tx, auditOptions, {
    actor: caller.userId,
    action: CONTRACT_UPDATE_AUDIT_ACTION,
    result: "success",
    scope: {
      workspace_id: existing.workspace_id,
      scope_id: existing.scope_id,
      owner_user_id: existing.owner_user_id,
      visibility: existing.visibility,
    },
  });

  return loadContractDtoById(tx, existing.id);
}

async function insertContractPaymentInScope(
  tx: Tx,
  targetScope: Scope,
  contractId: Id,
  input: CreateContractPaymentBodyDto,
): Promise<ContractPaymentDto> {
  const label = input.label.trim();
  assertNoCardSecretsInText(label, "label");

  const amountMinor = assertPgBigInt(
    BigInt(input.amountMinor),
    "contract_payments.amountMinor",
  );
  if (amountMinor <= 0n) {
    throw new ValidationError("Contract payment amountMinor must be strictly positive", {
      code: "INVALID_AMOUNT",
    });
  }
  const currency = normalizeCurrency(input.currency);
  const startsOn = assertIsoDay(input.startsOn);
  const endsOn =
    input.endsOn !== undefined && input.endsOn !== null
      ? assertIsoDay(input.endsOn)
      : null;
  const nextDueOn = assertIsoDay(input.nextDueOn);
  const obligationEndsOn =
    input.obligationEndsOn !== undefined && input.obligationEndsOn !== null
      ? assertIsoDay(input.obligationEndsOn)
      : null;

  if (endsOn !== null && endsOn < startsOn) {
    throw new ValidationError("endsOn cannot precede startsOn", {
      code: "INVALID_DATE_RANGE",
    });
  }
  if (nextDueOn < startsOn) {
    throw new ValidationError("nextDueOn cannot precede startsOn", {
      code: "INVALID_DATE_RANGE",
    });
  }
  if (obligationEndsOn !== null && obligationEndsOn < startsOn) {
    throw new ValidationError("obligationEndsOn cannot precede startsOn", {
      code: "INVALID_DATE_RANGE",
    });
  }
  if (input.scheduledFlowId && input.subscriptionId) {
    throw new ValidationError(
      "Cannot link both scheduledFlowId and subscriptionId on the same contract payment",
      { code: "INVALID_PAYMENT_SOURCE" },
    );
  }

  const scheduledFlowId = input.scheduledFlowId ?? null;
  const subscriptionId = input.subscriptionId ?? null;
  const inheritContractSubscription =
    scheduledFlowId === null && subscriptionId === null;

  await assertSameScopeLinksExist(
    tx,
    { workspaceId: targetScope.workspace_id, scopeId: targetScope.scope_id },
    {
      scheduledFlowId,
      subscriptionId,
    },
  );

  const res = await tx.client.query<ContractPaymentDbRow>(
    `INSERT INTO public.contract_payments (
       workspace_id, scope_id, owner_user_id, visibility,
       contract_id, scheduled_flow_id, subscription_id,
       inherit_contract_subscription,
       label, amount_minor, currency, cadence,
       starts_on, ends_on, next_due_on, obligation_ends_on, active
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::uuid, $6::uuid, $7::uuid,
       $8::boolean,
       $9::text, $10::bigint, $11::text, $12::text,
       $13::date, $14::date, $15::date, $16::date, $17::boolean
     )
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       contract_id, scheduled_flow_id, subscription_id,
       label, amount_minor::text AS amount_minor, currency, cadence,
       starts_on::text AS starts_on, ends_on::text AS ends_on,
       next_due_on::text AS next_due_on,
       obligation_ends_on::text AS obligation_ends_on,
       active, created_at, updated_at, revision::text AS revision`,
    [
      targetScope.workspace_id,
      targetScope.scope_id,
      targetScope.owner_user_id,
      targetScope.visibility,
      contractId,
      scheduledFlowId,
      subscriptionId,
      inheritContractSubscription,
      label,
      amountMinor.toString(10),
      currency,
      input.cadence,
      startsOn,
      endsOn,
      nextDueOn,
      obligationEndsOn,
      input.active ?? true,
    ],
  );
  return mapContractPaymentDto(res.rows[0]!);
}

export async function createContractPayment(
  tx: Tx,
  contractId: Id,
  input: CreateContractPaymentBodyDto,
  auditOptions: ContractAuditOptions = {},
): Promise<ContractPaymentDto> {
  if (!isUuid(contractId)) {
    throw new ValidationError("Invalid contract id: expected UUID", {
      code: "INVALID_CONTRACT_ID",
    });
  }
  const caller = await assertWriterRole(tx);

  const parentRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility
     FROM public.contracts
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [contractId],
  );
  const parent = parentRes.rows[0];
  if (!parent) {
    throw new NotFoundError("Contract not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const targetScope: Scope = {
    workspace_id: parent.workspace_id,
    scope_id: parent.scope_id,
    owner_user_id: parent.owner_user_id,
    visibility: parent.visibility,
  };
  await assertScope(tx, targetScope);

  const payment = await insertContractPaymentInScope(
    tx,
    targetScope,
    parent.id,
    input,
  );

  scheduleContractAudit(tx, auditOptions, {
    actor: caller.userId,
    action: CONTRACT_PAYMENT_CREATE_AUDIT_ACTION,
    result: "success",
    scope: targetScope,
  });

  return payment;
}

export async function deleteContractPayment(
  tx: Tx,
  contractId: Id,
  paymentId: Id,
  auditOptions: ContractAuditOptions = {},
): Promise<void> {
  if (!isUuid(contractId) || !isUuid(paymentId)) {
    throw new ValidationError("Invalid contract or payment id: expected UUID", {
      code: "INVALID_UUID",
    });
  }
  const caller = await assertWriterRole(tx);

  const parentRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility
     FROM public.contracts
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [contractId],
  );
  const parent = parentRes.rows[0];
  if (!parent) {
    throw new NotFoundError("Contract not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  let deletedCount = 0;
  try {
    const delRes = await tx.client.query<{ id: string }>(
      `DELETE FROM public.contract_payments
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND contract_id = $3::uuid
         AND id = $4::uuid
       RETURNING id`,
      [parent.workspace_id, parent.scope_id, parent.id, paymentId],
    );
    deletedCount = delRes.rows.length;
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      (err as { code?: unknown }).code === "23503"
    ) {
      throw new ConflictError(
        "Cannot delete a contract payment referenced by forecast flow occurrences",
        { code: "LINKED_FLOW_OCCURRENCE" },
      );
    }
    throw err;
  }

  if (deletedCount === 0) {
    throw new NotFoundError("Contract payment not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  scheduleContractAudit(tx, auditOptions, {
    actor: caller.userId,
    action: CONTRACT_PAYMENT_DELETE_AUDIT_ACTION,
    result: "success",
    scope: {
      workspace_id: parent.workspace_id,
      scope_id: parent.scope_id,
      owner_user_id: parent.owner_user_id,
      visibility: parent.visibility,
    },
  });
}

export async function updateContractReminders(
  tx: Tx,
  contractId: Id,
  input: UpdateContractRemindersBodyDto,
  auditOptions: ContractAuditOptions = {},
): Promise<ContractDto> {
  if (!isUuid(contractId)) {
    throw new ValidationError("Invalid contract id: expected UUID", {
      code: "INVALID_CONTRACT_ID",
    });
  }
  const caller = await assertWriterRole(tx);

  const openOffsets = normalizeReminderOffsets(
    input.openOffsets,
    "openOffsets",
  );
  const lastOffsets = normalizeReminderOffsets(
    input.lastOffsets,
    "lastOffsets",
  );

  const lockRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    revision: string;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, revision::text AS revision
     FROM public.contracts
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [contractId],
  );
  const existing = lockRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Contract not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (input.expectedRevision !== undefined) {
    const expectedRev = assertPgBigInt(
      BigInt(input.expectedRevision),
      "contracts.expectedRevision",
    );
    if (BigInt(existing.revision) !== expectedRev) {
      throw new ConflictError(
        "Contract revision mismatch; reload and retry",
        {
          code: "REVISION_CONFLICT",
          details: {
            expectedRevision: expectedRev.toString(10),
            currentRevision: BigInt(existing.revision).toString(10),
          },
        },
      );
    }
  }

  await tx.client.query(
    `UPDATE public.contracts
     SET reminder_open_offsets = $4::integer[],
         reminder_last_offsets = $5::integer[],
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [
      existing.workspace_id,
      existing.scope_id,
      existing.id,
      openOffsets,
      lastOffsets,
    ],
  );

  // Cancel all stale-revision scheduled reminders and pending remind jobs for this contract
  await tx.client.query(
    `UPDATE public.contract_reminders
     SET status = 'cancelled',
         cancelled_at = now(),
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND contract_id = $3::uuid
       AND status = 'scheduled'`,
    [existing.workspace_id, existing.scope_id, existing.id],
  );

  await cancelPendingJobsForResources(
    tx,
    { workspace_id: existing.workspace_id, scope_id: existing.scope_id },
    [existing.id],
    "contract_reminders_updated",
  );

  // Materialize scheduled reminders for the new contract revision & custom offsets
  await syncScheduledRemindersForContract(tx, existing.id);
  await syncContractRemindSchedule(tx, { enabled: true });

  scheduleContractAudit(tx, auditOptions, {
    actor: caller.userId,
    action: CONTRACT_REMINDERS_UPDATE_AUDIT_ACTION,
    result: "success",
    scope: {
      workspace_id: existing.workspace_id,
      scope_id: existing.scope_id,
      owner_user_id: existing.owner_user_id,
      visibility: existing.visibility,
    },
  });

  return loadContractDtoById(tx, existing.id);
}

export async function dismissContractReminder(
  tx: Tx,
  contractId: Id,
  reminderId: Id,
  auditOptions: ContractAuditOptions = {},
): Promise<ContractDto> {
  if (!isUuid(contractId) || !isUuid(reminderId)) {
    throw new ValidationError("Invalid contract or reminder id: expected UUID", {
      code: "INVALID_UUID",
    });
  }
  const caller = await assertWriterRole(tx);

  const parentRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility
     FROM public.contracts
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [contractId],
  );
  const parent = parentRes.rows[0];
  if (!parent) {
    throw new NotFoundError("Contract not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const remRes = await tx.client.query<{
    id: string;
    status: ContractReminderStatus;
  }>(
    `SELECT id, status
     FROM public.contract_reminders
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND contract_id = $3::uuid
       AND id = $4::uuid
     LIMIT 1
     FOR UPDATE`,
    [parent.workspace_id, parent.scope_id, parent.id, reminderId],
  );
  const reminder = remRes.rows[0];
  if (!reminder) {
    throw new NotFoundError("Contract reminder not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (reminder.status === "dismissed") {
    return loadContractDtoById(tx, parent.id);
  }
  if (reminder.status !== "sent") {
    throw new ConflictError(
      `Only sent contract reminders can be dismissed (current status: ${reminder.status})`,
      { code: "REMINDER_NOT_SENT" },
    );
  }

  await tx.client.query(
    `UPDATE public.contract_reminders
     SET status = 'dismissed',
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND contract_id = $3::uuid
       AND id = $4::uuid`,
    [parent.workspace_id, parent.scope_id, parent.id, reminder.id],
  );

  scheduleContractAudit(tx, auditOptions, {
    actor: caller.userId,
    action: CONTRACT_REMINDER_DISMISS_AUDIT_ACTION,
    result: "success",
    scope: {
      workspace_id: parent.workspace_id,
      scope_id: parent.scope_id,
      owner_user_id: parent.owner_user_id,
      visibility: parent.visibility,
    },
  });

  return loadContractDtoById(tx, parent.id);
}

// =============================================================================
// 3. HTTP v1 Route Registration
// =============================================================================

export function registerContractRoutes(
  app: FastifyInstance,
  options: RegisterContractRoutesOptions = {},
): void {
  ensureContractRemindJobHandlerRegistered();
  const baseAudit = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route(app, {
    method: "GET",
    path: "/contracts",
    scope: "read:finance",
    moduleKey: "contracts",
    idempotent: false,
    summary:
      "List visible contracts and policies with computed notice deadlines, linked resources, payment schedules, and reminders",
    tags: ["contracts"],
    querySchema: ListContractsQuerySchema,
    responseSchema: ListContractsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped((tx) => listContracts(tx, query));
      return { statusCode: 200, body };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/contracts",
    scope: "write:transactions",
    moduleKey: "contracts",
    idempotent: true,
    summary:
      "Create a contract or insurance policy with calendar notice window validation, same-scope optional links, and human-confirmation gating for OCR/AI suggestions",
    tags: ["contracts"],
    bodySchema: CreateContractBodySchema,
    responseSchema: ContractResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const contract = await createContract(tx!, ctx, body, {
        ...baseAudit,
        ...meta,
      });
      return { statusCode: 201, body: { contract } };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/contracts/deadlines",
    scope: "read:finance",
    moduleKey: "contracts",
    idempotent: false,
    summary:
      "Compute notice window deadlines across a half-open period [from, to) as a CalculationReport with calculation method, renewal cost, linked document, verification, and decision status",
    tags: ["contracts"],
    querySchema: ContractDeadlinesQuerySchema,
    responseSchema: ContractDeadlinesResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body: ContractDeadlinesResponseDto = await runScoped(async (tx) => {
        const view = parseViewParam(query.view, "all");
        const wsMeta = await getWorkspaceMeta(tx);
        const today = getTodayInTimeZone(wsMeta.timezone);
        const from = query.from ? assertIsoDay(query.from) : today;
        const to = query.to ? assertIsoDay(query.to) : addCalendarDays(from, 365);

        const evaluated = await evaluateContractDeadlines(tx, view, {
          from,
          to,
        });
        const deadlineDtos: ContractDeadlineDto[] = (
          evaluated.report.value ?? []
        ).map((d) => ({
          id: d.id,
          opens: d.opens,
          last: d.last,
          renewal: d.renewal
            ? {
                minor: d.renewal.minor.toString(10),
                currency: d.renewal.currency,
              }
            : null,
        }));

        return {
          view,
          report: {
            value: deadlineDtos,
            period: evaluated.report.period,
            currency: evaluated.report.currency,
            complete: evaluated.report.complete,
            missing: evaluated.report.missing,
            sources: evaluated.report.sources,
            asOf: evaluated.report.asOf,
            version: evaluated.report.version,
            assumptions: evaluated.report.assumptions,
          },
          items: evaluated.items,
        };
      });
      return { statusCode: 200, body };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/contracts/:id",
    scope: "write:transactions",
    moduleKey: "contracts",
    idempotent: true,
    summary:
      "Update contract terms, notice window, OCR/AI verification confirmation, cancellation decision, or links with optimistic revision locking",
    tags: ["contracts"],
    paramsSchema: ContractIdParamsSchema,
    bodySchema: UpdateContractBodySchema,
    responseSchema: ContractResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const contract = await updateContract(tx!, params.id, body, {
        ...baseAudit,
        ...meta,
      });
      return { statusCode: 200, body: { contract } };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/contracts/:id/payments",
    scope: "write:transactions",
    moduleKey: "contracts",
    idempotent: true,
    summary:
      "Add a premium or fee payment schedule to a contract with optional same-scope scheduled flow or subscription link",
    tags: ["contracts"],
    paramsSchema: ContractIdParamsSchema,
    bodySchema: CreateContractPaymentBodySchema,
    responseSchema: ContractPaymentResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const payment = await createContractPayment(tx!, params.id, body, {
        ...baseAudit,
        ...meta,
      });
      return { statusCode: 201, body: { payment } };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/contracts/:id/payments/:paymentId",
    scope: "write:transactions",
    moduleKey: "contracts",
    idempotent: true,
    summary:
      "Delete a contract payment schedule when not referenced by flow occurrences",
    tags: ["contracts"],
    paramsSchema: ContractPaymentIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, params, tx }) => {
      const meta = getRequestAuditMeta(request);
      await deleteContractPayment(tx!, params.id, params.paymentId, {
        ...baseAudit,
        ...meta,
      });
      return { statusCode: 204 };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/contracts/:id/reminders",
    scope: "write:transactions",
    moduleKey: "contracts",
    idempotent: true,
    summary:
      "Update per-contract notice reminder day offsets (open & last), bump contract revision, cancel stale-revision scheduled reminders, and reschedule upcoming reminders",
    tags: ["contracts"],
    paramsSchema: ContractIdParamsSchema,
    bodySchema: UpdateContractRemindersBodySchema,
    responseSchema: ContractResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const contract = await updateContractReminders(tx!, params.id, body, {
        ...baseAudit,
        ...meta,
      });
      return { statusCode: 200, body: { contract } };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/contracts/:id/reminders/:reminderId/dismiss",
    scope: "write:transactions",
    moduleKey: "contracts",
    idempotent: true,
    summary:
      "Dismiss an active sent contract reminder alert for the contract in scope",
    tags: ["contracts"],
    paramsSchema: ContractReminderIdParamsSchema,
    responseSchema: ContractResponseSchema,
    handler: async ({ request, params, tx }) => {
      const meta = getRequestAuditMeta(request);
      const contract = await dismissContractReminder(
        tx!,
        params.id,
        params.reminderId,
        {
          ...baseAudit,
          ...meta,
        },
      );
      return { statusCode: 200, body: { contract } };
    },
  });
}

/**
 * Recurring contract payment metadata exported for Task 34 (`personal_inflation`)
 * so tariff cadence, verification state, utility-kind comparability, and Task 11
 * subscription/scheduled-flow deduplication links are resolved cleanly in one place.
 */
export interface ContractPaymentInflationMeta {
  readonly contractPaymentId: Id;
  readonly contractId: Id;
  readonly scopeId: Id;
  readonly contractName: string;
  readonly contractKind: ContractKind;
  readonly contractVerified: boolean;
  readonly contractArchived: boolean;
  readonly contractNotes: string | null;
  readonly paymentLabel: string;
  readonly cadence: ContractPaymentCadence;
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly scheduledFlowId: Id | null;
  readonly subscriptionId: Id | null;
  readonly effectiveSubscriptionId: Id | null;
  readonly revision: string;
}

export async function listContractPaymentsForInflation(
  tx: Tx,
  scopeIds: readonly Id[],
): Promise<ContractPaymentInflationMeta[]> {
  if (scopeIds.length === 0) {
    return [];
  }
  const res = await tx.client.query<{
    id: string;
    contract_id: string;
    scope_id: string;
    contract_name: string;
    contract_kind: ContractKind;
    contract_verified: boolean;
    contract_archived_at: Date | string | null;
    contract_notes: string | null;
    label: string;
    cadence: ContractPaymentCadence;
    amount_minor: string;
    currency: string;
    scheduled_flow_id: string | null;
    subscription_id: string | null;
    inherit_contract_subscription: boolean;
    contract_subscription_id: string | null;
    revision: string;
  }>(
    `SELECT
       cp.id,
       cp.contract_id,
       cp.scope_id,
       c.name AS contract_name,
       c.kind AS contract_kind,
       c.verified AS contract_verified,
       c.archived_at AS contract_archived_at,
       c.notes AS contract_notes,
       cp.label,
       cp.cadence,
       cp.amount_minor::text AS amount_minor,
       cp.currency,
       cp.scheduled_flow_id,
       cp.subscription_id,
       cp.inherit_contract_subscription,
       c.subscription_id AS contract_subscription_id,
       cp.revision::text AS revision
     FROM public.contract_payments AS cp
     JOIN public.contracts AS c
       ON c.workspace_id = cp.workspace_id
      AND c.scope_id = cp.scope_id
      AND c.id = cp.contract_id
     WHERE cp.workspace_id = app_rls.ctx_workspace_id()
       AND cp.scope_id = ANY($1::uuid[])
     ORDER BY cp.id ASC`,
    [[...scopeIds]],
  );

  return res.rows.map((r) => ({
    contractPaymentId: r.id,
    contractId: r.contract_id,
    scopeId: r.scope_id,
    contractName: r.contract_name,
    contractKind: r.contract_kind,
    contractVerified: Boolean(r.contract_verified),
    contractArchived: r.contract_archived_at !== null,
    contractNotes: r.contract_notes,
    paymentLabel: r.label,
    cadence: r.cadence,
    amountMinor: assertPgBigInt(
      BigInt(r.amount_minor),
      "contract_payments.amount_minor",
    ),
    currency: normalizeCurrency(r.currency),
    scheduledFlowId: r.scheduled_flow_id,
    subscriptionId: r.subscription_id,
    effectiveSubscriptionId:
      r.subscription_id ??
      (r.scheduled_flow_id === null && r.inherit_contract_subscription
        ? r.contract_subscription_id
        : null),
    revision: BigInt(r.revision).toString(10),
  }));
}
