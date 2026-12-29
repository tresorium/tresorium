import {
  type CreateSubscriptionBodyDto,
  CreateSubscriptionBodySchema,
  type ListSubscriptionAlertsQueryDto,
  ListSubscriptionAlertsQuerySchema,
  type ListSubscriptionAlertsResponseDto,
  ListSubscriptionAlertsResponseSchema,
  type ListSubscriptionSuggestionsQueryDto,
  ListSubscriptionSuggestionsQuerySchema,
  type ListSubscriptionSuggestionsResponseDto,
  ListSubscriptionSuggestionsResponseSchema,
  type ListSubscriptionsQueryDto,
  ListSubscriptionsQuerySchema,
  type ListSubscriptionsResponseDto,
  ListSubscriptionsResponseSchema,
  PaymentMethodIdParamsSchema,
  type PaymentMethodImpactItemDto,
  PaymentMethodImpactQuerySchema,
  type PaymentMethodImpactResponseDto,
  PaymentMethodImpactResponseSchema,
  type RecurringProposalDto,
  type SubscriptionAlertDto,
  type SubscriptionAlertWindowDto,
  type SubscriptionDto,
  SubscriptionIdParamsSchema,
  SubscriptionResponseSchema,
  type UpcomingSubscriptionAlertDto,
  type UpdateSubscriptionBodyDto,
  UpdateSubscriptionBodySchema,
} from "@tresorium/contracts";
import {
  advanceAnchoredDate,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  buildOccurrenceKey,
  type CardImpactResult,
  ConflictError,
  computeCardExpiryAlertWindows,
  computeSubscriptionAlertWindows,
  type Day,
  detectRecurringProposals,
  diffCalendarDays,
  type Due,
  enabled,
  ForbiddenError,
  type Id,
  type ImpactOptions,
  impact,
  isRole,
  isSubscriptionCadence,
  isSubscriptionSource,
  isSubscriptionStatus,
  isUuid,
  lastDayOfExpiryMonth,
  type MoneyTx,
  NotFoundError,
  nextDueOnOrAfter,
  normalizeCurrency,
  normalizeSubscriptionCadence,
  type PaymentMethodKind,
  type Period,
  projectSubscriptionDates,
  type Quote,
  type Role,
  type Scope,
  type SubscriptionAlertKind,
  type SubscriptionAlertStatus,
  type SubscriptionCadence,
  type SubscriptionSource,
  type SubscriptionStatus,
  type SupportedCurrency,
  ValidationError,
  type View,
  type Visibility,
  type WorkspaceKind,
} from "@tresorium/core";
import { assertScope, registerAfterCommit, type Tx } from "@tresorium/db";
import {
  enqueueMarketGap,
  type FixOptions,
  fix,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  enqueue,
  getJobHandler,
  type JobHandler,
  type JobRuntime,
  registerJobHandler,
} from "./jobs.js";
import { loadPaymentMethodDtoById } from "./methods.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export {
  advanceAnchoredDate,
  computeCardExpiryAlertWindows,
  computeSubscriptionAlertWindows,
  detectRecurringProposals,
  impact,
  nextDueOnOrAfter,
  normalizeSubscriptionCadence,
};

export const SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND =
  "subscriptions.detect_recurring" as const;

export interface SubscriptionAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface CreateSubscriptionInput {
  readonly paymentMethodId: Id;
  readonly payee: string;
  readonly label?: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly cadence: SubscriptionCadence;
  readonly anchorDay?: number;
  readonly anchorMonth?: number | null;
  readonly nextDueOn: Day;
  readonly status?: "active" | "paused";
  readonly source?: SubscriptionSource;
  readonly notes?: string | null;
}

export interface UpdateSubscriptionInput {
  readonly expectedRevision: bigint;
  readonly paymentMethodId?: Id;
  readonly payee?: string;
  readonly label?: string;
  readonly amountMinor?: bigint;
  readonly currency?: string;
  readonly cadence?: SubscriptionCadence;
  readonly anchorDay?: number;
  readonly anchorMonth?: number | null;
  readonly nextDueOn?: Day;
  readonly status?: SubscriptionStatus;
  readonly notes?: string | null;
}

export interface EvaluateSubscriptionAlertsOptions {
  readonly scopeIds?: readonly Id[];
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

export interface EvaluateSubscriptionAlertsResult {
  readonly evaluatedAsOf: Day;
  readonly moduleEnabled: boolean;
  readonly cancelledStaleCount: number;
  readonly insertedAlerts: SubscriptionAlertDto[];
}

export interface RegisterSubscriptionRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
  readonly getJobRuntime?: () => JobRuntime | null;
}

interface WorkspaceMeta {
  readonly kind: WorkspaceKind;
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
  readonly country: string;
}

interface CallerContext {
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}

interface SubscriptionJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly payment_method_id: string;
  readonly payment_method_label: string;
  readonly payment_method_kind: PaymentMethodKind;
  readonly payment_method_last4: string | null;
  readonly payment_method_expiry_month: string | null;
  readonly payment_method_archived_at: Date | string | null;
  readonly payee: string;
  readonly label: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly cadence: SubscriptionCadence;
  readonly anchor_day: number;
  readonly anchor_month: number | null;
  readonly next_due_on: string;
  readonly status: SubscriptionStatus;
  readonly source: SubscriptionSource;
  readonly notes: string | null;
  readonly cancelled_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface SubscriptionAlertJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly subscription_id: string | null;
  readonly subscription_label: string | null;
  readonly subscription_cadence: SubscriptionCadence | null;
  readonly payment_method_id: string | null;
  readonly payment_method_label: string | null;
  readonly payment_method_last4: string | null;
  readonly alert_kind: SubscriptionAlertKind;
  readonly target_date: string;
  readonly window_days: number;
  readonly status: SubscriptionAlertStatus;
  readonly triggered_at: Date | string | null;
  readonly cancelled_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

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

async function emitSubscriptionAuditEvent(
  options: SubscriptionAuditOptions,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): Promise<void> {
  if (!options.auditDb && !options.auditEnabled) return;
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
}

function scheduleSubscriptionAudit(
  tx: Tx,
  options: SubscriptionAuditOptions,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  registerAfterCommit(tx, () => emitSubscriptionAuditEvent(options, params));
}

async function getWorkspaceMeta(tx: Tx): Promise<WorkspaceMeta> {
  const res = await tx.client.query<{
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
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return {
    kind: row.kind,
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: row.timezone,
    country: row.country,
  };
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
      "Viewers cannot create, modify, or cancel subscriptions",
      { code: "FORBIDDEN" },
    );
  }
  return caller;
}

function mapSubscriptionDto(row: SubscriptionJoinedRow): SubscriptionDto {
  const amountMinor = assertPgBigInt(
    BigInt(row.amount_minor),
    "subscriptions.amount_minor",
  );
  const normalized = normalizeSubscriptionCadence(amountMinor, row.cadence);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    paymentMethodId: row.payment_method_id,
    paymentMethodLabel: row.payment_method_label,
    paymentMethodKind: row.payment_method_kind,
    paymentMethodLast4: row.payment_method_last4,
    paymentMethodExpiryMonth: row.payment_method_expiry_month,
    paymentMethodArchivedAt: row.payment_method_archived_at
      ? toIsoInstant(row.payment_method_archived_at)
      : null,
    payee: row.payee,
    label: row.label,
    amountMinor: amountMinor.toString(10),
    currency: normalizeCurrency(row.currency),
    monthlyMinor: normalized.monthlyMinor.toString(10),
    annualMinor: normalized.annualMinor.toString(10),
    cadence: row.cadence,
    anchorDay: Number(row.anchor_day),
    anchorMonth:
      row.anchor_month !== null && row.anchor_month !== undefined
        ? Number(row.anchor_month)
        : null,
    nextDueOn: assertIsoDay(String(row.next_due_on).slice(0, 10)),
    status: row.status,
    source: row.source,
    notes: row.notes,
    cancelledAt: row.cancelled_at ? toIsoInstant(row.cancelled_at) : null,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapSubscriptionAlertDto(
  row: SubscriptionAlertJoinedRow,
): SubscriptionAlertDto {
  const win = Number(row.window_days);
  if (win !== 30 && win !== 7 && win !== 1) {
    throw new ValidationError(
      `Invalid alert window_days in database: ${String(row.window_days)}`,
      { code: "VALIDATION_ERROR" },
    );
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    subscriptionId: row.subscription_id,
    subscriptionLabel: row.subscription_label,
    subscriptionCadence: row.subscription_cadence,
    paymentMethodId: row.payment_method_id,
    paymentMethodLabel: row.payment_method_label,
    paymentMethodLast4: row.payment_method_last4,
    alertKind: row.alert_kind,
    targetDate: assertIsoDay(String(row.target_date).slice(0, 10)),
    windowDays: win as SubscriptionAlertWindowDto,
    status: row.status,
    triggeredAt: row.triggered_at ? toIsoInstant(row.triggered_at) : null,
    cancelledAt: row.cancelled_at ? toIsoInstant(row.cancelled_at) : null,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function parseAnchorDayInput(raw: number | undefined, nextDueOn: Day): number {
  const resolved =
    raw !== undefined ? raw : Number.parseInt(nextDueOn.slice(8, 10), 10);
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > 31) {
    throw new ValidationError("anchorDay must be an integer between 1 and 31", {
      code: "INVALID_ANCHOR_DAY",
    });
  }
  return resolved;
}

function parseAnchorMonthInput(
  raw: number | null | undefined,
  cadence: SubscriptionCadence,
  nextDueOn: Day,
): number | null {
  if (raw === undefined) {
    return cadence === "yearly"
      ? Number.parseInt(nextDueOn.slice(5, 7), 10)
      : null;
  }
  if (raw === null) {
    return cadence === "yearly"
      ? Number.parseInt(nextDueOn.slice(5, 7), 10)
      : null;
  }
  if (!Number.isInteger(raw) || raw < 1 || raw > 12) {
    throw new ValidationError(
      "anchorMonth must be an integer between 1 and 12 or null",
      { code: "INVALID_ANCHOR_MONTH" },
    );
  }
  return raw;
}

function normalizeNotes(notes: string | null | undefined): string | null {
  if (notes === undefined || notes === null) return null;
  const trimmed = notes.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 500) {
    throw new ValidationError("Subscription notes must be at most 500 characters", {
      code: "INVALID_NOTES",
    });
  }
  assertNoCardSecretsInText(trimmed, "notes");
  return trimmed;
}

const SUBSCRIPTION_SELECT_SQL = `
  SELECT
    s.id,
    s.workspace_id,
    s.scope_id,
    s.owner_user_id,
    s.visibility,
    s.payment_method_id,
    pm.label AS payment_method_label,
    pm.kind AS payment_method_kind,
    pm.last4 AS payment_method_last4,
    pm.expiry_month AS payment_method_expiry_month,
    pm.archived_at AS payment_method_archived_at,
    s.payee,
    s.label,
    s.amount_minor::text AS amount_minor,
    s.currency,
    s.cadence,
    s.anchor_day,
    s.anchor_month,
    s.next_due_on::text AS next_due_on,
    s.status,
    s.source,
    s.notes,
    s.cancelled_at,
    s.created_at,
    s.updated_at,
    s.revision::text AS revision
  FROM public.subscriptions AS s
  JOIN public.payment_methods AS pm
    ON pm.workspace_id = s.workspace_id
   AND pm.scope_id = s.scope_id
   AND pm.id = s.payment_method_id
`;

const ALERT_SELECT_SQL = `
  SELECT
    a.id,
    a.workspace_id,
    a.scope_id,
    a.owner_user_id,
    a.visibility,
    a.subscription_id,
    s.label AS subscription_label,
    s.cadence AS subscription_cadence,
    a.payment_method_id,
    pm.label AS payment_method_label,
    pm.last4 AS payment_method_last4,
    a.alert_kind,
    a.target_date::text AS target_date,
    a.window_days,
    a.status,
    a.triggered_at,
    a.cancelled_at,
    a.created_at,
    a.revision::text AS revision
  FROM public.subscription_alerts AS a
  LEFT JOIN public.subscriptions AS s
    ON s.workspace_id = a.workspace_id
   AND s.scope_id = a.scope_id
   AND s.id = a.subscription_id
  LEFT JOIN public.payment_methods AS pm
    ON pm.workspace_id = a.workspace_id
   AND pm.scope_id = a.scope_id
   AND pm.id = a.payment_method_id
`;

export async function loadSubscriptionDtoById(
  tx: Tx,
  subscriptionId: Id,
): Promise<SubscriptionDto> {
  if (!isUuid(subscriptionId)) {
    throw new ValidationError("Invalid subscription id: expected UUID", {
      code: "INVALID_SUBSCRIPTION_ID",
    });
  }
  const res = await tx.client.query<SubscriptionJoinedRow>(
    `${SUBSCRIPTION_SELECT_SQL}
     WHERE s.id = $1::uuid
     LIMIT 1`,
    [subscriptionId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Subscription not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return mapSubscriptionDto(row);
}

// =============================================================================
// 1. CRUD & Lifecycle Operations
// =============================================================================

export async function createSubscription(
  tx: Tx,
  input: CreateSubscriptionInput,
  auditOptions: SubscriptionAuditOptions = {},
): Promise<SubscriptionDto> {
  if (!isUuid(input.paymentMethodId)) {
    throw new ValidationError("Invalid paymentMethodId: expected UUID", {
      code: "INVALID_METHOD_ID",
    });
  }

  const payee = typeof input.payee === "string" ? input.payee.trim() : "";
  if (payee.length === 0 || payee.length > 240) {
    throw new ValidationError(
      "Subscription payee must be between 1 and 240 characters",
      { code: "INVALID_PAYEE" },
    );
  }
  assertNoCardSecretsInText(payee, "payee");

  const label =
    input.label !== undefined
      ? input.label.trim()
      : payee.slice(0, 120).trim();
  if (label.length === 0 || label.length > 120) {
    throw new ValidationError(
      "Subscription label must be between 1 and 120 characters",
      { code: "INVALID_LABEL" },
    );
  }
  assertNoCardSecretsInText(label, "label");

  const notes = normalizeNotes(input.notes);
  const amountMinor = assertPgBigInt(input.amountMinor, "subscription amountMinor");
  if (amountMinor <= 0n) {
    throw new ValidationError("Subscription amountMinor must be strictly positive", {
      code: "INVALID_AMOUNT",
    });
  }
  const currency = normalizeCurrency(input.currency);
  if (!isSubscriptionCadence(input.cadence)) {
    throw new ValidationError("Invalid subscription cadence", {
      code: "INVALID_CADENCE",
    });
  }
  const nextDueOn = assertIsoDay(input.nextDueOn);
  const anchorDay = parseAnchorDayInput(input.anchorDay, nextDueOn);
  const anchorMonth = parseAnchorMonthInput(
    input.anchorMonth,
    input.cadence,
    nextDueOn,
  );
  const status: "active" | "paused" = input.status ?? "active";
  if (status !== "active" && status !== "paused") {
    throw new ValidationError("Initial subscription status must be active or paused", {
      code: "INVALID_STATUS",
    });
  }
  const source: SubscriptionSource = input.source ?? "manual";
  if (!isSubscriptionSource(source)) {
    throw new ValidationError("Invalid subscription source", {
      code: "INVALID_SOURCE",
    });
  }

  const caller = await assertWriterRole(tx);
  const moduleIsEnabled = await enabled(tx, "subscriptions_cards");
  if (!moduleIsEnabled) {
    throw new ForbiddenError(
      "Module 'subscriptions_cards' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }

  // Canonical lock order: payment_methods FOR SHARE before writing public.subscriptions
  const pmRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    archived_at: Date | string | null;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       archived_at
     FROM public.payment_methods
     WHERE id = $1::uuid
     LIMIT 1
     FOR SHARE`,
    [input.paymentMethodId],
  );
  const pm = pmRes.rows[0];
  if (!pm) {
    throw new NotFoundError("Payment method not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (pm.archived_at !== null) {
    throw new ConflictError(
      "Cannot bind a subscription to an archived payment method",
      { code: "PAYMENT_METHOD_ARCHIVED" },
    );
  }

  const targetScope: Scope = {
    workspace_id: pm.workspace_id,
    scope_id: pm.scope_id,
    owner_user_id: pm.owner_user_id,
    visibility: pm.visibility,
  };
  await assertScope(tx, targetScope);

  const inserted = await tx.client.query<{ id: string }>(
    `INSERT INTO public.subscriptions (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       payment_method_id,
       payee,
       label,
       amount_minor,
       currency,
       cadence,
       anchor_day,
       anchor_month,
       next_due_on,
       status,
       source,
       notes
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::text,
       $7::text,
       $8::bigint,
       $9::text,
       $10::text,
       $11::smallint,
       $12::smallint,
       $13::date,
       $14::text,
       $15::text,
       $16::text
     )
     RETURNING id`,
    [
      targetScope.workspace_id,
      targetScope.scope_id,
      targetScope.owner_user_id,
      targetScope.visibility,
      pm.id,
      payee,
      label,
      amountMinor.toString(10),
      currency,
      input.cadence,
      anchorDay,
      anchorMonth,
      nextDueOn,
      status,
      source,
      notes,
    ],
  );

  scheduleSubscriptionAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SUBSCRIPTION_CREATE,
    result: "success",
    scope: targetScope,
  });

  return loadSubscriptionDtoById(tx, inserted.rows[0]!.id);
}

export async function updateSubscription(
  tx: Tx,
  subscriptionId: Id,
  input: UpdateSubscriptionInput,
  auditOptions: SubscriptionAuditOptions = {},
): Promise<SubscriptionDto> {
  if (!isUuid(subscriptionId)) {
    throw new ValidationError("Invalid subscription id: expected UUID", {
      code: "INVALID_SUBSCRIPTION_ID",
    });
  }
  if (input.paymentMethodId !== undefined && !isUuid(input.paymentMethodId)) {
    throw new ValidationError("Invalid paymentMethodId: expected UUID", {
      code: "INVALID_METHOD_ID",
    });
  }
  if (input.payee !== undefined) {
    const trimmed = input.payee.trim();
    if (trimmed.length === 0 || trimmed.length > 240) {
      throw new ValidationError(
        "Subscription payee must be between 1 and 240 characters",
        { code: "INVALID_PAYEE" },
      );
    }
    assertNoCardSecretsInText(trimmed, "payee");
  }
  if (input.label !== undefined) {
    const trimmed = input.label.trim();
    if (trimmed.length === 0 || trimmed.length > 120) {
      throw new ValidationError(
        "Subscription label must be between 1 and 120 characters",
        { code: "INVALID_LABEL" },
      );
    }
    assertNoCardSecretsInText(trimmed, "label");
  }
  if (input.notes !== undefined) {
    normalizeNotes(input.notes);
  }

  const caller = await assertWriterRole(tx);
  const moduleIsEnabled = await enabled(tx, "subscriptions_cards");
  if (!moduleIsEnabled) {
    throw new ForbiddenError(
      "Module 'subscriptions_cards' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }

  // Lock-free pre-read so we acquire locks strictly in canonical order:
  // payment_methods FOR SHARE -> subscriptions FOR UPDATE -> subscription_alerts UPDATE
  const preReadRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    payment_method_id: string;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       payment_method_id
     FROM public.subscriptions
     WHERE id = $1::uuid
     LIMIT 1`,
    [subscriptionId],
  );
  const preRead = preReadRes.rows[0];
  if (!preRead) {
    throw new NotFoundError("Subscription not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const targetMethodId = input.paymentMethodId ?? preRead.payment_method_id;

  const pmRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    archived_at: Date | string | null;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       archived_at
     FROM public.payment_methods
     WHERE id = $1::uuid
     LIMIT 1
     FOR SHARE`,
    [targetMethodId],
  );
  const targetMethod = pmRes.rows[0];
  if (!targetMethod) {
    throw new NotFoundError("Payment method not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (
    targetMethod.workspace_id !== preRead.workspace_id ||
    targetMethod.scope_id !== preRead.scope_id ||
    targetMethod.owner_user_id !== preRead.owner_user_id ||
    targetMethod.visibility !== preRead.visibility
  ) {
    throw new ValidationError(
      "Subscription can only be assigned to a payment method in the exact same scope",
      { code: "SCOPE_MISMATCH" },
    );
  }

  const existingRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    payment_method_id: string;
    payee: string;
    label: string;
    amount_minor: string;
    currency: string;
    cadence: SubscriptionCadence;
    anchor_day: number;
    anchor_month: number | null;
    next_due_on: string;
    status: SubscriptionStatus;
    notes: string | null;
    cancelled_at: Date | string | null;
    revision: string;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       payment_method_id,
       payee,
       label,
       amount_minor::text AS amount_minor,
       currency,
       cadence,
       anchor_day,
       anchor_month,
       next_due_on::text AS next_due_on,
       status,
       notes,
       cancelled_at,
       revision::text AS revision
     FROM public.subscriptions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [subscriptionId],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Subscription not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (BigInt(existing.revision) !== input.expectedRevision) {
    throw new ConflictError("Subscription was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.expectedRevision.toString(10),
        currentRevision: existing.revision,
      },
    });
  }

  if (
    input.paymentMethodId === undefined &&
    existing.payment_method_id !== targetMethodId
  ) {
    throw new ConflictError(
      "Subscription payment method changed concurrently; retry the request",
      { code: "REVISION_CONFLICT" },
    );
  }

  const nextStatus = input.status ?? existing.status;
  if (!isSubscriptionStatus(nextStatus)) {
    throw new ValidationError("Invalid subscription status", {
      code: "INVALID_STATUS",
    });
  }

  const methodChanged = targetMethod.id !== existing.payment_method_id;
  if ((methodChanged || nextStatus === "active") && targetMethod.archived_at !== null) {
    throw new ConflictError(
      "Cannot assign or activate a subscription on an archived payment method",
      { code: "PAYMENT_METHOD_ARCHIVED" },
    );
  }

  const nextPayee =
    input.payee !== undefined ? input.payee.trim() : existing.payee;
  const nextLabel =
    input.label !== undefined ? input.label.trim() : existing.label;
  const nextAmountMinor =
    input.amountMinor !== undefined
      ? assertPgBigInt(input.amountMinor, "subscription amountMinor")
      : BigInt(existing.amount_minor);
  if (nextAmountMinor <= 0n) {
    throw new ValidationError("Subscription amountMinor must be strictly positive", {
      code: "INVALID_AMOUNT",
    });
  }
  const nextCurrency =
    input.currency !== undefined
      ? normalizeCurrency(input.currency)
      : normalizeCurrency(existing.currency);
  const nextCadence = input.cadence ?? existing.cadence;
  if (!isSubscriptionCadence(nextCadence)) {
    throw new ValidationError("Invalid subscription cadence", {
      code: "INVALID_CADENCE",
    });
  }
  const existingDueOn = assertIsoDay(String(existing.next_due_on).slice(0, 10));
  const nextDueOn =
    input.nextDueOn !== undefined ? assertIsoDay(input.nextDueOn) : existingDueOn;
  const nextAnchorDay =
    input.anchorDay !== undefined
      ? parseAnchorDayInput(input.anchorDay, nextDueOn)
      : Number(existing.anchor_day);
  const existingAnchorMonth =
    existing.anchor_month !== null && existing.anchor_month !== undefined
      ? Number(existing.anchor_month)
      : null;
  const nextAnchorMonth =
    input.anchorMonth !== undefined
      ? parseAnchorMonthInput(input.anchorMonth, nextCadence, nextDueOn)
      : input.cadence !== undefined && input.cadence !== existing.cadence
        ? parseAnchorMonthInput(undefined, nextCadence, nextDueOn)
        : existingAnchorMonth;
  const nextNotes =
    input.notes !== undefined ? normalizeNotes(input.notes) : existing.notes;

  const cancelledAtExpr =
    nextStatus === "cancelled"
      ? "COALESCE(cancelled_at, now())"
      : "NULL";

  await tx.client.query(
    `UPDATE public.subscriptions
     SET payment_method_id = $4::uuid,
         payee = $5::text,
         label = $6::text,
         amount_minor = $7::bigint,
         currency = $8::text,
         cadence = $9::text,
         anchor_day = $10::smallint,
         anchor_month = $11::smallint,
         next_due_on = $12::date,
         status = $13::text,
         notes = $14::text,
         cancelled_at = ${cancelledAtExpr},
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [
      existing.workspace_id,
      existing.scope_id,
      existing.id,
      targetMethod.id,
      nextPayee,
      nextLabel,
      nextAmountMinor.toString(10),
      nextCurrency,
      nextCadence,
      nextAnchorDay,
      nextAnchorMonth,
      nextDueOn,
      nextStatus,
      nextNotes,
    ],
  );

  // Atomically cancel stale pending alerts whenever method, due date, cadence, anchor, or status changes
  const splitScheduleChanged =
    nextDueOn !== existingDueOn ||
    nextCadence !== existing.cadence ||
    nextAnchorDay !== Number(existing.anchor_day) ||
    nextAnchorMonth !== existingAnchorMonth;
  const scheduleOrMethodChanged =
    methodChanged ||
    splitScheduleChanged ||
    nextStatus !== existing.status;

  if (splitScheduleChanged) {
    // Keep any configured subscription split cursor aligned with the rescheduled subscription
    // (canonical lock order: subscriptions FOR UPDATE already held -> subscription_splits).
    await tx.client.query(
      `UPDATE public.subscription_splits
       SET next_accrual_on = $4::date,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND subscription_id = $3::uuid`,
      [existing.workspace_id, existing.scope_id, existing.id, nextDueOn],
    );
  }

  if (scheduleOrMethodChanged) {
    await tx.client.query(
      `UPDATE public.subscription_alerts
       SET status = 'cancelled',
           cancelled_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND subscription_id = $3::uuid
         AND status = 'pending'`,
      [existing.workspace_id, existing.scope_id, existing.id],
    );
  }

  if (nextStatus === "cancelled") {
    await tx.client.query(
      `UPDATE public.flow_occurrences
       SET state = 'cancelled',
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND subscription_id = $3::uuid
         AND scheduled_flow_id IS NULL
         AND loan_id IS NULL
         AND contract_payment_id IS NULL
         AND transaction_id IS NULL
         AND state = 'planned'`,
      [existing.workspace_id, existing.scope_id, existing.id],
    );
  }

  const scope: Scope = {
    workspace_id: existing.workspace_id,
    scope_id: existing.scope_id,
    owner_user_id: existing.owner_user_id,
    visibility: existing.visibility,
  };
  scheduleSubscriptionAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SUBSCRIPTION_UPDATE,
    result: "success",
    scope,
  });

  return loadSubscriptionDtoById(tx, existing.id);
}

export async function cancelSubscription(
  tx: Tx,
  subscriptionId: Id,
  auditOptions: SubscriptionAuditOptions = {},
): Promise<SubscriptionDto> {
  if (!isUuid(subscriptionId)) {
    throw new ValidationError("Invalid subscription id: expected UUID", {
      code: "INVALID_SUBSCRIPTION_ID",
    });
  }

  const caller = await assertWriterRole(tx);

  const existingRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    status: SubscriptionStatus;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       status
     FROM public.subscriptions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [subscriptionId],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Subscription not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (existing.status !== "cancelled") {
    await tx.client.query(
      `UPDATE public.subscriptions
       SET status = 'cancelled',
           cancelled_at = now(),
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [existing.workspace_id, existing.scope_id, existing.id],
    );
  }

  // Always cancel any pending alerts tied to this subscription
  await tx.client.query(
    `UPDATE public.subscription_alerts
     SET status = 'cancelled',
         cancelled_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND subscription_id = $3::uuid
       AND status = 'pending'`,
    [existing.workspace_id, existing.scope_id, existing.id],
  );

  // Cancel any planned unpaid flow occurrences bound exclusively to this subscription
  await tx.client.query(
    `UPDATE public.flow_occurrences
     SET state = 'cancelled',
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND subscription_id = $3::uuid
       AND scheduled_flow_id IS NULL
       AND loan_id IS NULL
       AND contract_payment_id IS NULL
       AND transaction_id IS NULL
       AND state = 'planned'`,
    [existing.workspace_id, existing.scope_id, existing.id],
  );

  const scope: Scope = {
    workspace_id: existing.workspace_id,
    scope_id: existing.scope_id,
    owner_user_id: existing.owner_user_id,
    visibility: existing.visibility,
  };
  scheduleSubscriptionAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SUBSCRIPTION_CANCEL,
    result: "success",
    scope,
  });

  return loadSubscriptionDtoById(tx, existing.id);
}

export interface SubscriptionDueItem extends Due {
  readonly label: string;
}

/**
 * Projects active subscriptions in `scope` across half-open `period` (`[from, to)`)
 * into native-currency `Due` items (strictly negative outflows) for unified
 * forecast deduplication prior to FX conversion.
 */
export async function loadSubscriptionDue(
  tx: Tx,
  scope: Pick<Scope, "workspace_id" | "scope_id">,
  period: Period,
): Promise<SubscriptionDueItem[]> {
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError("Period 'from' must strictly precede 'to' ([from, to))", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const res = await tx.client.query<{
    id: string;
    label: string;
    amount_minor: string;
    currency: string;
    cadence: SubscriptionCadence;
    anchor_day: number;
    anchor_month: number | null;
    next_due_on: string;
  }>(
    `SELECT
       id,
       label,
       amount_minor::text AS amount_minor,
       currency,
       cadence,
       anchor_day,
       anchor_month,
       next_due_on::text AS next_due_on
     FROM public.subscriptions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND status = 'active'
     ORDER BY next_due_on ASC, id ASC`,
    [scope.workspace_id, scope.scope_id],
  );

  const items: SubscriptionDueItem[] = [];
  for (const row of res.rows) {
    const rawAmount = assertPgBigInt(
      BigInt(row.amount_minor),
      "subscriptions.amount_minor",
    );
    if (rawAmount <= 0n) continue;
    const currency = normalizeCurrency(row.currency);
    const dates = projectSubscriptionDates(
      { from, to },
      {
        cadence: row.cadence,
        anchorDay: Number(row.anchor_day),
        anchorMonth:
          row.anchor_month !== null && row.anchor_month !== undefined
            ? Number(row.anchor_month)
            : null,
        nextDueOn: assertIsoDay(String(row.next_due_on).slice(0, 10)),
      },
    );
    const signedMinor = assertPgBigInt(-rawAmount, "subscription due outflow");
    for (const due of dates) {
      items.push({
        source: "subscription",
        sourceId: row.id,
        key: buildOccurrenceKey("subscription", row.id, due),
        due,
        amount: { minor: signedMinor, currency },
        state: "planned",
        label: row.label,
      });
    }
  }
  return items;
}

// =============================================================================
// 2. Listing, Read-Only Recurring Suggestions & Card-Loss Impact
// =============================================================================

export async function listSubscriptions(
  tx: Tx,
  query: ListSubscriptionsQueryDto = {},
): Promise<ListSubscriptionsResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const day = getTodayInTimeZone(meta.timezone);
  const view: View = parseViewParam(query.view, "all");
  const scopeIds = await visibleScopes(tx, view);
  const moduleEnabled = await enabled(tx, "subscriptions_cards");

  const res = await tx.client.query<SubscriptionJoinedRow>(
    `${SUBSCRIPTION_SELECT_SQL}
     WHERE s.scope_id = ANY($1::uuid[])
       AND ($2::uuid IS NULL OR s.payment_method_id = $2::uuid)
       AND ($3::text IS NULL OR s.status = $3::text)
     ORDER BY
       CASE s.status
         WHEN 'active' THEN 0
         WHEN 'paused' THEN 1
         ELSE 2
       END ASC,
       s.next_due_on ASC,
       s.id ASC`,
    [scopeIds, query.paymentMethodId ?? null, query.status ?? null],
  );

  return {
    workspaceKind: meta.kind,
    baseCurrency: meta.baseCurrency,
    day,
    moduleEnabled,
    subscriptions: res.rows.map(mapSubscriptionDto),
  };
}

export async function listSubscriptionSuggestions(
  tx: Tx,
  query: ListSubscriptionSuggestionsQueryDto = {},
): Promise<ListSubscriptionSuggestionsResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const asOf = query.asOf
    ? assertIsoDay(query.asOf)
    : getTodayInTimeZone(meta.timezone);
  const view: View = parseViewParam(query.view, "all");
  const scopeIds = await visibleScopes(tx, view);
  const moduleEnabled = await enabled(tx, "subscriptions_cards");

  if (scopeIds.length === 0) {
    return { view, asOf, moduleEnabled, proposals: [] };
  }

  // Strictly posted, non-voided, non-transfer expense transactions in visible scopes
  const txRes = await tx.client.query<{
    id: string;
    scope_id: string;
    visibility: Visibility;
    payment_method_id: string | null;
    booked_on: string;
    occurred_on: string | null;
    amount_minor: string;
    currency: string;
    payee: string;
  }>(
    `SELECT
       t.id,
       t.scope_id,
       t.visibility,
       t.payment_method_id,
       t.booked_on::text AS booked_on,
       t.occurred_on::text AS occurred_on,
       t.amount_minor::text AS amount_minor,
       t.currency,
       t.payee
     FROM public.transactions AS t
     LEFT JOIN public.categories AS c
       ON c.workspace_id = t.workspace_id
      AND c.scope_id = t.scope_id
      AND c.id = t.category_id
     WHERE t.scope_id = ANY($1::uuid[])
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.posting_kind = 'ordinary'
       AND t.amount_minor < 0
       AND length(btrim(t.payee)) > 0
       AND (c.kind IS NULL OR c.kind <> 'transfer')
       AND NOT EXISTS (
         SELECT 1
         FROM public.transfer_pairs AS tp
         WHERE tp.workspace_id = t.workspace_id
           AND tp.scope_id = t.scope_id
           AND tp.status = 'confirmed'
           AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
       )
     ORDER BY COALESCE(t.occurred_on, t.booked_on) ASC, t.id ASC`,
    [scopeIds],
  );

  const existingRes = await tx.client.query<{
    scope_id: string;
    payee: string;
    currency: string;
    status: SubscriptionStatus;
  }>(
    `SELECT scope_id, payee, currency, status
     FROM public.subscriptions
     WHERE scope_id = ANY($1::uuid[])
       AND status = 'active'`,
    [scopeIds],
  );

  const proposals = detectRecurringProposals(
    txRes.rows.map((row) => ({
      id: row.id,
      scopeId: row.scope_id,
      visibility: row.visibility,
      paymentMethodId: row.payment_method_id,
      bookedOn: assertIsoDay(String(row.booked_on).slice(0, 10)),
      occurredOn: row.occurred_on
        ? assertIsoDay(String(row.occurred_on).slice(0, 10))
        : null,
      amountMinor: BigInt(row.amount_minor),
      currency: normalizeCurrency(row.currency),
      payee: row.payee,
    })),
    {
      existingSubscriptions: existingRes.rows.map((row) => ({
        scopeId: row.scope_id,
        payee: row.payee,
        currency: normalizeCurrency(row.currency),
        status: row.status,
      })),
    },
  );

  const dtoProposals: RecurringProposalDto[] = proposals.map((p) => ({
    key: p.key,
    scopeId: p.scopeId,
    visibility: p.visibility,
    payee: p.payee,
    currency: p.currency,
    amountMinor: p.amountMinor.toString(10),
    cadence: p.cadence,
    anchorDay: p.anchorDay,
    anchorMonth: p.anchorMonth,
    lastOccurredOn: p.lastOccurredOn,
    nextDueOn: p.nextDueOn,
    occurrenceCount: p.occurrenceCount,
    transactionIds: p.transactionIds,
    suggestedPaymentMethodId: p.suggestedPaymentMethodId,
  }));

  return {
    view,
    asOf,
    moduleEnabled,
    proposals: dtoProposals,
  };
}

function mapImpactResultToDto(
  result: CardImpactResult,
): Pick<
  PaymentMethodImpactResponseDto,
  | "baseCurrency"
  | "valuationDate"
  | "fxEffectiveDay"
  | "monthlyMinor"
  | "annualMinor"
  | "activeIds"
  | "items"
> {
  const items: PaymentMethodImpactItemDto[] = result.items.map((item) => ({
    id: item.id,
    payee: item.payee,
    label: item.label,
    cadence: item.cadence,
    anchorDay: item.anchorDay,
    anchorMonth: item.anchorMonth,
    nextDueOn: item.nextDueOn,
    amountMinor: item.amountMinor.toString(10),
    currency: item.currency,
    monthlyMinor: item.monthlyMinor.toString(10),
    annualMinor: item.annualMinor.toString(10),
    baseAmountMinor: item.baseAmountMinor.toString(10),
    baseMonthlyMinor: item.baseMonthlyMinor.toString(10),
    baseAnnualMinor: item.baseAnnualMinor.toString(10),
    baseCurrency: item.baseCurrency,
    fxEffectiveDay: item.fxEffectiveDay,
    fxSource: item.fxSource,
  }));

  return {
    baseCurrency: result.baseCurrency,
    valuationDate: result.valuationDate,
    fxEffectiveDay: result.fxEffectiveDay,
    monthlyMinor: result.monthly.toString(10),
    annualMinor: result.annual.toString(10),
    activeIds: result.active,
    items,
  };
}

export async function getPaymentMethodImpact(
  tx: Tx,
  methodId: Id,
  asOf?: Day,
  options: ImpactOptions = {},
): Promise<PaymentMethodImpactResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const resolvedAsOf = asOf
    ? assertIsoDay(asOf)
    : getTodayInTimeZone(meta.timezone);
  const paymentMethod = await loadPaymentMethodDtoById(
    tx,
    methodId,
    resolvedAsOf,
  );
  const computed = await impact(tx, methodId, resolvedAsOf, options);
  return {
    paymentMethod,
    ...mapImpactResultToDto(computed),
  };
}

// =============================================================================
// 3. Alerts Evaluation, Read Endpoint & M2-04 Worker Integration
// =============================================================================

/**
 * Idempotently evaluates renewal alerts (30/7/1d for yearly, 1d for monthly/
 * quarterly/weekly) and card-expiry alerts (30/7/1d before last calendar day
 * of `expiry_month`) inside an active RLS-scoped transaction.
 *
 * - Respects `subscriptions_cards` module toggle (no-op when disabled).
 * - Cancels stale `pending` alerts if the linked subscription/card changed.
 * - Inserts due windows once each using `public.subscription_alerts` partial
 *   unique indexes (`ON CONFLICT DO NOTHING`).
 */
export async function evaluateSubscriptionAlerts(
  tx: Tx,
  asOf: Day,
  options: EvaluateSubscriptionAlertsOptions = {},
): Promise<EvaluateSubscriptionAlertsResult> {
  const evaluatedAsOf = assertIsoDay(asOf);
  const moduleEnabled = await enabled(tx, "subscriptions_cards");
  if (!moduleEnabled) {
    return {
      evaluatedAsOf,
      moduleEnabled: false,
      cancelledStaleCount: 0,
      insertedAlerts: [],
    };
  }

  const scopeIds = options.scopeIds
    ? [...options.scopeIds]
    : await visibleScopes(tx, "all");
  if (scopeIds.length === 0) {
    return {
      evaluatedAsOf,
      moduleEnabled: true,
      cancelledStaleCount: 0,
      insertedAlerts: [],
    };
  }

  // 0. Canonical lock order: payment_methods FOR SHARE -> subscriptions FOR SHARE
  //    BEFORE any reads/writes to public.subscription_alerts. Prevents AB-BA deadlocks
  //    against updateSubscription/cancelSubscription/saveMethod/setPaymentMethodArchived
  //    and guarantees READ COMMITTED never resurrects a stale pending alert for a
  //    concurrently reassigned/cancelled subscription or archived/updated card.
  await tx.client.query(
    `SELECT id
     FROM public.payment_methods
     WHERE scope_id = ANY($1::uuid[])
     ORDER BY id ASC
     FOR SHARE`,
    [scopeIds],
  );
  await tx.client.query(
    `SELECT id
     FROM public.subscriptions
     WHERE scope_id = ANY($1::uuid[])
     ORDER BY id ASC
     FOR SHARE`,
    [scopeIds],
  );

  // 1. Cancel any stale pending renewal alerts (inactive sub, reassigned card, shifted due date, or invalid cadence window)
  const staleSubIdsRes = await tx.client.query<{ id: string }>(
    `SELECT a.id
     FROM public.subscription_alerts AS a
     JOIN public.subscriptions AS s
       ON s.workspace_id = a.workspace_id
      AND s.scope_id = a.scope_id
      AND s.id = a.subscription_id
     WHERE a.scope_id = ANY($1::uuid[])
       AND a.alert_kind = 'subscription_renewal'
       AND a.status = 'pending'
       AND (
         s.status <> 'active'
         OR a.payment_method_id IS DISTINCT FROM s.payment_method_id
         OR a.target_date IS DISTINCT FROM s.next_due_on
         OR (s.cadence <> 'yearly' AND a.window_days <> 1)
       )
     ORDER BY a.id ASC
     FOR UPDATE OF a`,
    [scopeIds],
  );
  const staleSubAlertIds = staleSubIdsRes.rows.map((r) => r.id);
  if (staleSubAlertIds.length > 0) {
    await tx.client.query(
      `UPDATE public.subscription_alerts
       SET status = 'cancelled',
           cancelled_at = now(),
           revision = revision + 1
       WHERE id = ANY($1::uuid[])
         AND status = 'pending'`,
      [staleSubAlertIds],
    );
  }

  // 2. Cancel any stale pending card-expiry alerts (archived card, removed expiry_month, or changed target date)
  const pendingCardAlertsRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    target_date: string;
    expiry_month: string | null;
    archived_at: Date | string | null;
  }>(
    `SELECT
       a.id,
       a.workspace_id,
       a.scope_id,
       a.target_date::text AS target_date,
       pm.expiry_month,
       pm.archived_at
     FROM public.subscription_alerts AS a
     JOIN public.payment_methods AS pm
       ON pm.workspace_id = a.workspace_id
      AND pm.scope_id = a.scope_id
      AND pm.id = a.payment_method_id
     WHERE a.scope_id = ANY($1::uuid[])
       AND a.alert_kind = 'card_expiry'
       AND a.status = 'pending'
     ORDER BY a.id ASC
     FOR UPDATE OF a`,
    [scopeIds],
  );

  const staleCardAlertIds: string[] = [];
  for (const row of pendingCardAlertsRes.rows) {
    const expectedTarget =
      row.archived_at === null && row.expiry_month !== null
        ? lastDayOfExpiryMonth(row.expiry_month)
        : null;
    const actualTarget = assertIsoDay(String(row.target_date).slice(0, 10));
    if (expectedTarget === null || actualTarget !== expectedTarget) {
      staleCardAlertIds.push(row.id);
    }
  }
  if (staleCardAlertIds.length > 0) {
    await tx.client.query(
      `UPDATE public.subscription_alerts
       SET status = 'cancelled',
           cancelled_at = now(),
           revision = revision + 1
       WHERE id = ANY($1::uuid[])
         AND status = 'pending'`,
      [staleCardAlertIds],
    );
  }

  const cancelledStaleCount =
    staleSubAlertIds.length + staleCardAlertIds.length;
  const insertedIds: string[] = [];

  // 3. Evaluate active subscriptions
  const activeSubsRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    payment_method_id: string;
    cadence: SubscriptionCadence;
    next_due_on: string;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       payment_method_id,
       cadence,
       next_due_on::text AS next_due_on
     FROM public.subscriptions
     WHERE scope_id = ANY($1::uuid[])
       AND status = 'active'
     ORDER BY next_due_on ASC, id ASC`,
    [scopeIds],
  );

  for (const sub of activeSubsRes.rows) {
    const dueOn = assertIsoDay(String(sub.next_due_on).slice(0, 10));
    const windows = computeSubscriptionAlertWindows(
      sub.cadence,
      dueOn,
      evaluatedAsOf,
    );
    for (const windowDays of windows) {
      const ins = await tx.client.query<{ id: string }>(
        `INSERT INTO public.subscription_alerts (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           subscription_id,
           payment_method_id,
           alert_kind,
           target_date,
           window_days,
           status,
           triggered_at
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           $5::uuid,
           $6::uuid,
           'subscription_renewal',
           $7::date,
           $8::smallint,
           'pending',
           now()
         )
         ON CONFLICT (workspace_id, scope_id, subscription_id, target_date, window_days)
           WHERE alert_kind = 'subscription_renewal'
             AND subscription_id IS NOT NULL
             AND status <> 'cancelled'
         DO NOTHING
         RETURNING id`,
        [
          sub.workspace_id,
          sub.scope_id,
          sub.owner_user_id,
          sub.visibility,
          sub.id,
          sub.payment_method_id,
          dueOn,
          windowDays,
        ],
      );
      if (ins.rows[0]?.id) {
        insertedIds.push(ins.rows[0].id);
      }
    }
  }

  // 4. Evaluate active cards/methods with expiry_month
  const activeMethodsRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    expiry_month: string;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       expiry_month
     FROM public.payment_methods
     WHERE scope_id = ANY($1::uuid[])
       AND archived_at IS NULL
       AND expiry_month IS NOT NULL
     ORDER BY expiry_month ASC, id ASC`,
    [scopeIds],
  );

  for (const pm of activeMethodsRes.rows) {
    const validThrough = lastDayOfExpiryMonth(pm.expiry_month);
    const windows = computeCardExpiryAlertWindows(
      pm.expiry_month,
      evaluatedAsOf,
    );
    for (const windowDays of windows) {
      const ins = await tx.client.query<{ id: string }>(
        `INSERT INTO public.subscription_alerts (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           subscription_id,
           payment_method_id,
           alert_kind,
           target_date,
           window_days,
           status,
           triggered_at
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           NULL,
           $5::uuid,
           'card_expiry',
           $6::date,
           $7::smallint,
           'pending',
           now()
         )
         ON CONFLICT (workspace_id, scope_id, payment_method_id, target_date, window_days)
           WHERE alert_kind = 'card_expiry'
             AND payment_method_id IS NOT NULL
             AND status <> 'cancelled'
         DO NOTHING
         RETURNING id`,
        [
          pm.workspace_id,
          pm.scope_id,
          pm.owner_user_id,
          pm.visibility,
          pm.id,
          validThrough,
          windowDays,
        ],
      );
      if (ins.rows[0]?.id) {
        insertedIds.push(ins.rows[0].id);
      }
    }
  }

  let insertedAlerts: SubscriptionAlertDto[] = [];
  if (insertedIds.length > 0) {
    const loadedRes = await tx.client.query<SubscriptionAlertJoinedRow>(
      `${ALERT_SELECT_SQL}
       WHERE a.id = ANY($1::uuid[])
       ORDER BY a.target_date ASC, a.window_days DESC, a.id ASC`,
      [insertedIds],
    );
    insertedAlerts = loadedRes.rows.map(mapSubscriptionAlertDto);
  }

  return {
    evaluatedAsOf,
    moduleEnabled: true,
    cancelledStaleCount,
    insertedAlerts,
  };
}

export async function listSubscriptionAlerts(
  tx: Tx,
  query: ListSubscriptionAlertsQueryDto = {},
): Promise<ListSubscriptionAlertsResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const asOf = query.asOf
    ? assertIsoDay(query.asOf)
    : getTodayInTimeZone(meta.timezone);
  const view: View = parseViewParam(query.view, "all");
  const includeCancelled = query.includeCancelled === "true";
  const scopeIds = await visibleScopes(tx, view);
  const moduleEnabled = await enabled(tx, "subscriptions_cards");

  if (scopeIds.length === 0) {
    return { view, asOf, moduleEnabled, alerts: [], upcoming: [] };
  }

  const persistedRes = await tx.client.query<SubscriptionAlertJoinedRow>(
    `${ALERT_SELECT_SQL}
     WHERE a.scope_id = ANY($1::uuid[])
       AND ($2::boolean OR a.status <> 'cancelled')
     ORDER BY a.target_date ASC, a.window_days DESC, a.id ASC`,
    [scopeIds, includeCancelled],
  );
  const alerts = persistedRes.rows.map(mapSubscriptionAlertDto);

  // Also compute read-only upcoming due alert windows as of `asOf` for immediate UI visibility
  const upcoming: UpcomingSubscriptionAlertDto[] = [];

  const activeSubsRes = await tx.client.query<{
    id: string;
    scope_id: string;
    visibility: Visibility;
    label: string;
    cadence: SubscriptionCadence;
    next_due_on: string;
    payment_method_id: string;
    payment_method_label: string;
    payment_method_last4: string | null;
  }>(
    `SELECT
       s.id,
       s.scope_id,
       s.visibility,
       s.label,
       s.cadence,
       s.next_due_on::text AS next_due_on,
       s.payment_method_id,
       pm.label AS payment_method_label,
       pm.last4 AS payment_method_last4
     FROM public.subscriptions AS s
     JOIN public.payment_methods AS pm
       ON pm.workspace_id = s.workspace_id
      AND pm.scope_id = s.scope_id
      AND pm.id = s.payment_method_id
     WHERE s.scope_id = ANY($1::uuid[])
       AND s.status = 'active'
     ORDER BY s.next_due_on ASC, s.id ASC`,
    [scopeIds],
  );

  for (const sub of activeSubsRes.rows) {
    const dueOn = assertIsoDay(String(sub.next_due_on).slice(0, 10));
    const dueWindows = computeSubscriptionAlertWindows(
      sub.cadence,
      dueOn,
      asOf,
    );
    if (dueWindows.length > 0) {
      const tightestWindow = dueWindows[dueWindows.length - 1]!;
      upcoming.push({
        alertKind: "subscription_renewal",
        scopeId: sub.scope_id,
        visibility: sub.visibility,
        subscriptionId: sub.id,
        subscriptionLabel: sub.label,
        subscriptionCadence: sub.cadence,
        paymentMethodId: sub.payment_method_id,
        paymentMethodLabel: sub.payment_method_label,
        paymentMethodLast4: sub.payment_method_last4,
        targetDate: dueOn,
        windowDays: tightestWindow,
        daysUntil: Math.max(0, diffCalendarDays(asOf, dueOn)),
      });
    }
  }

  const activeMethodsRes = await tx.client.query<{
    id: string;
    scope_id: string;
    visibility: Visibility;
    label: string;
    last4: string | null;
    expiry_month: string;
  }>(
    `SELECT
       id,
       scope_id,
       visibility,
       label,
       last4,
       expiry_month
     FROM public.payment_methods
     WHERE scope_id = ANY($1::uuid[])
       AND archived_at IS NULL
       AND expiry_month IS NOT NULL
     ORDER BY expiry_month ASC, id ASC`,
    [scopeIds],
  );

  for (const pm of activeMethodsRes.rows) {
    const validThrough = lastDayOfExpiryMonth(pm.expiry_month);
    const dueWindows = computeCardExpiryAlertWindows(pm.expiry_month, asOf);
    if (dueWindows.length > 0) {
      const tightestWindow = dueWindows[dueWindows.length - 1]!;
      upcoming.push({
        alertKind: "card_expiry",
        scopeId: pm.scope_id,
        visibility: pm.visibility,
        subscriptionId: null,
        subscriptionLabel: null,
        subscriptionCadence: null,
        paymentMethodId: pm.id,
        paymentMethodLabel: pm.label,
        paymentMethodLast4: pm.last4,
        targetDate: validThrough,
        windowDays: tightestWindow,
        daysUntil: Math.max(0, diffCalendarDays(asOf, validThrough)),
      });
    }
  }

  upcoming.sort(
    (a, b) =>
      a.daysUntil - b.daysUntil ||
      a.targetDate.localeCompare(b.targetDate) ||
      a.alertKind.localeCompare(b.alertKind),
  );

  return {
    view,
    asOf,
    moduleEnabled,
    alerts,
    upcoming,
  };
}

export async function enqueueSubscriptionEvaluation(
  tx: Tx,
  scope: Scope,
  asOf: Day,
  options: { readonly runtime?: JobRuntime | null } = {},
): Promise<void> {
  const safeAsOf = assertIsoDay(asOf);
  await enqueue(
    SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND,
    scope.scope_id,
    safeAsOf,
    {
      tx,
      scope,
      moduleKey: "subscriptions_cards",
      ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
    },
  );
}

/**
 * M2-04 durable background job handler for `subscriptions.detect_recurring`.
 * Enforces `subscriptions_cards` module enablement, live membership `epoch`,
 * and writer roles (`owner`/`member`) via M2-04 `runJob`, and evaluates
 * renewal & card-expiry alerts idempotently inside the atomic `commit` tx.
 * Recurring proposals remain strictly proposal-only (never auto-inserted).
 */
export function createSubscriptionsRecurringJobHandler(): JobHandler<void> {
  return {
    moduleKey: "subscriptions_cards",
    allowedRoles: ["owner", "member"],
    commit: async (tx, exec) => {
      const meta = await getWorkspaceMeta(tx);
      const maybeDay = exec.effectWindow.trim().slice(0, 10);
      const asOf = /^\d{4}-\d{2}-\d{2}$/.test(maybeDay)
        ? assertIsoDay(maybeDay)
        : getTodayInTimeZone(meta.timezone);
      await evaluateSubscriptionAlerts(tx, asOf, {
        scopeIds: [exec.scope.scope_id],
      });
    },
  };
}

// =============================================================================
// 4. HTTP v1 Routes
// =============================================================================

export function registerSubscriptionRoutes(
  app: FastifyInstance,
  options: RegisterSubscriptionRoutesOptions = {},
): void {
  if (!getJobHandler(SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND)) {
    registerJobHandler(
      SUBSCRIPTIONS_DETECT_RECURRING_JOB_KIND,
      createSubscriptionsRecurringJobHandler(),
    );
  }

  // Card-loss impact: read-only, resolves missing FX quotes strictly outside DB locks
  registerV1Route(app, {
    method: "GET",
    path: "/payment-methods/:id/impact",
    scope: "read:accounts",
    summary:
      "Compute active card-loss impact (monthly & annual totals converted via FX with valuation date) for a payment method",
    tags: ["payment-methods", "subscriptions"],
    paramsSchema: PaymentMethodIdParamsSchema,
    querySchema: PaymentMethodImpactQuerySchema,
    responseSchema: PaymentMethodImpactResponseSchema,
    prepare: async ({ params, query, withScope: runScoped }) => {
      const pre = await runScoped(async (rtx) => {
        const meta = await getWorkspaceMeta(rtx);
        const asOf = query.asOf
          ? assertIsoDay(query.asOf)
          : getTodayInTimeZone(meta.timezone);

        const pmRes = await rtx.client.query<{
          workspace_id: string;
          scope_id: string;
        }>(
          `SELECT workspace_id, scope_id
           FROM public.payment_methods
           WHERE id = $1::uuid
           LIMIT 1`,
          [params.id],
        );
        const pm = pmRes.rows[0];
        if (!pm) {
          throw new NotFoundError("Payment method not found in active scope", {
            code: "NOT_FOUND",
          });
        }

        const ccyRes = await rtx.client.query<{ currency: string }>(
          `SELECT DISTINCT currency
           FROM public.subscriptions
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND payment_method_id = $3::uuid
             AND status = 'active'`,
          [pm.workspace_id, pm.scope_id, params.id],
        );
        const foreignCurrencies = ccyRes.rows
          .map((r) => normalizeCurrency(r.currency))
          .filter((c) => c !== meta.baseCurrency);

        // Only short-circuit external fix() when an EXACT-day (effective_day = asOf)
        // fixing quote is already cached and no custom FX provider override is active.
        const fxOptions: FixOptions = options.fxOptions ?? {};
        const uncached: SupportedCurrency[] = [];
        const hasCustomProvider = Boolean(
          fxOptions.nbpProvider ||
            fxOptions.ecbProvider ||
            fxOptions.liveProvider,
        );

        for (const ccy of foreignCurrencies) {
          if (hasCustomProvider) {
            uncached.push(ccy);
            continue;
          }
          const exactDayCheck = await rtx.client.query<{ found: number }>(
            `SELECT 1 AS found
             FROM public.market_quotes
             WHERE currency = $1::text
               AND instrument IN ($2::text, $3::text)
               AND basis = 'fixing'
               AND is_current = true
               AND interval = '1day'
               AND effective_day = $4::date
             UNION ALL
             SELECT 1 AS found
             FROM public.fx_snapshots
             WHERE workspace_id = $5::uuid
               AND scope_id = $6::uuid
               AND to_currency = $1::text
               AND from_currency = $2::text
               AND basis = 'fixing'
               AND effective_day = $4::date
             LIMIT 1`,
            [
              meta.baseCurrency,
              ccy,
              `${ccy}/${meta.baseCurrency}`,
              asOf,
              pm.workspace_id,
              pm.scope_id,
            ],
          );
          if (exactDayCheck.rows.length === 0) {
            uncached.push(ccy);
          }
        }

        return {
          asOf,
          baseCurrency: meta.baseCurrency,
          country: meta.country,
          uncached,
        };
      });

      const fxOptions: FixOptions = options.fxOptions ?? {};
      const quotes = new Map<SupportedCurrency, Quote>();
      if (pre.uncached.length > 0) {
        const shortScopedDb: MoneyTx = {
          query: (sql, queryParams) =>
            runScoped((rtx) => rtx.client.query(sql, queryParams as unknown[])),
        };
        const durableGapRecorder: MarketGapRecorder = async (gap) => {
          await runScoped((gtx) => enqueueMarketGap(gtx, gap));
        };
        for (const fromCcy of pre.uncached) {
          const resolved = await fix(
            pre.asOf,
            fromCcy,
            pre.baseCurrency,
            "ledger",
            {
              country: pre.country,
              ...fxOptions,
              db: fxOptions.db ?? shortScopedDb,
              gapRecorder: fxOptions.gapRecorder ?? durableGapRecorder,
            },
          );
          quotes.set(fromCcy, resolved);
        }
      }

      return { asOf: pre.asOf, quotes };
    },
    handler: async ({ params, prepared, withScope: runScoped }) => {
      const lookbackDays = options.fxOptions?.lookbackDays;
      const body = await runScoped((tx) =>
        getPaymentMethodImpact(tx, params.id, prepared.asOf, {
          quotes: prepared.quotes,
          ...(lookbackDays !== undefined ? { lookbackDays } : {}),
        }),
      );
      return { statusCode: 200, body };
    },
  });

  // List subscriptions (read stays clean even when subscriptions_cards is disabled)
  registerV1Route(app, {
    method: "GET",
    path: "/subscriptions",
    scope: "read:accounts",
    summary:
      "List visible recurring subscriptions in active scope view with normalized monthly/annual equivalents and anchored next due dates",
    tags: ["subscriptions"],
    querySchema: ListSubscriptionsQuerySchema,
    responseSchema: ListSubscriptionsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped((tx) => listSubscriptions(tx, query));
      return { statusCode: 200, body };
    },
  });

  // Read-only recurring proposals
  registerV1Route(app, {
    method: "GET",
    path: "/subscriptions/suggestions",
    scope: "read:accounts",
    summary:
      "Detect read-only recurring expense proposals (>=3 occurrences of same payee and currency within ±3 days and ±5% amount) without auto-creating subscriptions",
    tags: ["subscriptions"],
    querySchema: ListSubscriptionSuggestionsQuerySchema,
    responseSchema: ListSubscriptionSuggestionsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        listSubscriptionSuggestions(tx, query),
      );
      return { statusCode: 200, body };
    },
  });

  // Renewal & card expiry alerts
  registerV1Route(app, {
    method: "GET",
    path: "/subscriptions/alerts",
    scope: "read:accounts",
    summary:
      "List persisted and upcoming subscription renewal (30/7/1d yearly, 1d other) and card expiry (30/7/1d) alerts in active scope view",
    tags: ["subscriptions"],
    querySchema: ListSubscriptionAlertsQuerySchema,
    responseSchema: ListSubscriptionAlertsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped((tx) => listSubscriptionAlerts(tx, query));
      return { statusCode: 200, body };
    },
  });

  // Create manual subscription or confirm detected proposal (gated on subscriptions_cards)
  registerV1Route(app, {
    method: "POST",
    path: "/subscriptions",
    scope: "write:accounts",
    moduleKey: "subscriptions_cards",
    summary:
      "Create a manual subscription or confirm a detected recurring proposal bound strictly to an active same-scope payment method",
    tags: ["subscriptions"],
    bodySchema: CreateSubscriptionBodySchema,
    responseSchema: SubscriptionResponseSchema,
    handler: async ({ request, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const subscription = await createSubscription(
        tx!,
        {
          paymentMethodId: body.paymentMethodId,
          payee: body.payee,
          ...(body.label !== undefined ? { label: body.label } : {}),
          amountMinor: BigInt(body.amountMinor),
          currency: body.currency,
          cadence: body.cadence,
          ...(body.anchorDay !== undefined
            ? { anchorDay: body.anchorDay }
            : {}),
          ...(body.anchorMonth !== undefined
            ? { anchorMonth: body.anchorMonth }
            : {}),
          nextDueOn: body.nextDueOn,
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.source !== undefined ? { source: body.source } : {}),
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
        },
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          ...meta,
        },
      );
      return {
        statusCode: 201,
        body: { subscription },
      };
    },
  });

  // Update subscription or reassign active same-scope payment method (gated on subscriptions_cards)
  registerV1Route(app, {
    method: "PATCH",
    path: "/subscriptions/:id",
    scope: "write:accounts",
    moduleKey: "subscriptions_cards",
    summary:
      "Update subscription metadata or reassign to another active same-scope payment method while atomically cancelling stale pending alerts",
    tags: ["subscriptions"],
    paramsSchema: SubscriptionIdParamsSchema,
    bodySchema: UpdateSubscriptionBodySchema,
    responseSchema: SubscriptionResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const subscription = await updateSubscription(
        tx!,
        params.id,
        {
          expectedRevision: BigInt(body.revision),
          ...(body.paymentMethodId !== undefined
            ? { paymentMethodId: body.paymentMethodId }
            : {}),
          ...(body.payee !== undefined ? { payee: body.payee } : {}),
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.amountMinor !== undefined
            ? { amountMinor: BigInt(body.amountMinor) }
            : {}),
          ...(body.currency !== undefined ? { currency: body.currency } : {}),
          ...(body.cadence !== undefined ? { cadence: body.cadence } : {}),
          ...(body.anchorDay !== undefined
            ? { anchorDay: body.anchorDay }
            : {}),
          ...(body.anchorMonth !== undefined
            ? { anchorMonth: body.anchorMonth }
            : {}),
          ...(body.nextDueOn !== undefined
            ? { nextDueOn: body.nextDueOn }
            : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
        },
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          ...meta,
        },
      );
      return {
        statusCode: 200,
        body: { subscription },
      };
    },
  });

  // Cancel subscription (always clean even if subscriptions_cards is later disabled)
  registerV1Route(app, {
    method: "POST",
    path: "/subscriptions/:id/cancel",
    scope: "write:accounts",
    summary:
      "Cancel a subscription and atomically cancel all pending renewal alerts (always available even when subscriptions_cards module is disabled)",
    tags: ["subscriptions"],
    paramsSchema: SubscriptionIdParamsSchema,
    responseSchema: SubscriptionResponseSchema,
    handler: async ({ request, params, tx }) => {
      const meta = getRequestAuditMeta(request);
      const subscription = await cancelSubscription(tx!, params.id, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return {
        statusCode: 200,
        body: { subscription },
      };
    },
  });
}
