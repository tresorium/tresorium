import {
  type CreateScheduledFlowBodyDto,
  CreateScheduledFlowBodySchema,
  type ForecastMonthPointDto,
  type ForecastOccurrenceDto,
  type ForecastResponseDto,
  ForecastResponseSchema,
  type ForecastScenarioItemDto,
  type GetForecastQueryDto,
  GetForecastQuerySchema,
  type ListScheduledFlowsQueryDto,
  ListScheduledFlowsQuerySchema,
  type ListScheduledFlowsResponseDto,
  ListScheduledFlowsResponseSchema,
  NoContentResponseSchema,
  type ScheduledFlowDto,
  ScheduledFlowIdParamsSchema,
  ScheduledFlowResponseSchema,
  type SimulateForecastBodyDto,
  SimulateForecastBodySchema,
  type UpdateScheduledFlowBodyDto,
  UpdateScheduledFlowBodySchema,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  allocateLargestRemainder,
  applyPersonalLoanAdjustmentsToLines,
  applyPersonalSettlementAdjustmentsToLines,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  balance,
  buildForecastMonthWindows,
  computeVariableExpenseBaseline,
  ConflictError,
  convertMoney,
  type Ctx,
  type Day,
  DEFAULT_IMPACT_FX_LOOKBACK_DAYS,
  DomainError,
  enabled,
  type Flow,
  ForbiddenError,
  type ForecastHorizon,
  forecast,
  getTrailingCompletedMonths,
  type Id,
  indexVariableExpenseForMonth,
  isForecastHorizon,
  isRole,
  isScheduledFlowCadence,
  isScheduledFlowKind,
  isScheduledFlowStatus,
  isUuid,
  type MoneyTx,
  NotFoundError,
  normalizeCurrency,
  normalizeRecurringPayee,
  type Period,
  type PersonalLoanKind,
  type PersonalLoanLineAdjustmentInput,
  type PersonalSettlementLineAdjustmentInput,
  projectScheduledFlowsToHorizon,
  projectSubscriptionsToHorizon,
  type Quote,
  type Ratio,
  reducePositiveRatio,
  reduceSignedRatio,
  type Role,
  type ScheduledFlowCadence,
  type ScheduledFlowKind,
  type ScheduledFlowStatus,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  type VariableExpenseCandidate,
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
import { getTodayInTimeZone, resolveTargetScope } from "./accounts.js";
import { loadReconstructedScopeLoanActivity } from "./assets.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { loadDueWithMeta, type ResolvedDueOccurrence } from "./occurrences.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export {
  buildForecastMonthWindows,
  computeVariableExpenseBaseline,
  forecast,
  getTrailingCompletedMonths,
  projectScheduledFlowsToHorizon,
  projectSubscriptionsToHorizon,
};

export interface ForecastAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface ComputeForecastOptions {
  readonly months?: ForecastHorizon;
  readonly view?: View;
  readonly asOf?: Day;
  readonly excludeTypicalProjects?: boolean;
  readonly scenario?: readonly ForecastScenarioItemDto[];
  readonly variableExpenseInflationRate?: Ratio | null;
  readonly quotes?:
    | ReadonlyMap<SupportedCurrency, Quote>
    | Readonly<Record<string, Quote>>;
  readonly lookbackDays?: number;
  /**
   * Optional transaction IDs to exclude from opening account balances and
   * trailing variable-spending history (used strictly by AI/MCP isolation views,
   * never by normal ledger/forecast UI routes).
   */
  readonly excludeTransactionIds?: readonly Id[];
}

export interface RegisterForecastRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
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

interface ScheduledFlowJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly account_id: string | null;
  readonly account_name: string | null;
  readonly asset_id: string | null;
  readonly label: string;
  readonly kind: ScheduledFlowKind;
  readonly amount_minor: string;
  readonly currency: string;
  readonly cadence: ScheduledFlowCadence;
  readonly anchor_day: number | null;
  readonly start_on: string;
  readonly end_on: string | null;
  readonly status: ScheduledFlowStatus;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface ResolvedQuoteEntry {
  readonly quote: Quote;
  readonly effectiveDay: Day;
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

async function emitForecastAuditEvent(
  options: ForecastAuditOptions,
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

function scheduleForecastAudit(
  tx: Tx,
  options: ForecastAuditOptions,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  registerAfterCommit(tx, () => emitForecastAuditEvent(options, params));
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
      "Viewers cannot create, modify, or delete scheduled flows",
      { code: "FORBIDDEN" },
    );
  }
  return caller;
}

function normalizeNotes(notes: string | null | undefined): string | null {
  if (notes === undefined || notes === null) return null;
  const trimmed = notes.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 500) {
    throw new ValidationError(
      "Scheduled flow notes must be at most 500 characters",
      { code: "INVALID_NOTES" },
    );
  }
  assertNoCardSecretsInText(trimmed, "notes");
  return trimmed;
}

function mapScheduledFlowDto(row: ScheduledFlowJoinedRow): ScheduledFlowDto {
  const amountMinor = assertPgBigInt(
    BigInt(row.amount_minor),
    "scheduled_flows.amount_minor",
  );
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    accountId: row.account_id,
    accountName: row.account_name,
    assetId: row.asset_id,
    label: row.label,
    kind: row.kind,
    amountMinor: amountMinor.toString(10),
    currency: normalizeCurrency(row.currency),
    cadence: row.cadence,
    anchorDay:
      row.anchor_day !== null && row.anchor_day !== undefined
        ? Number(row.anchor_day)
        : null,
    startOn: assertIsoDay(String(row.start_on).slice(0, 10)),
    endOn: row.end_on ? assertIsoDay(String(row.end_on).slice(0, 10)) : null,
    status: row.status,
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

const SCHEDULED_FLOW_SELECT_SQL = `
  SELECT
    sf.id,
    sf.workspace_id,
    sf.scope_id,
    sf.owner_user_id,
    sf.visibility,
    sf.account_id,
    a.name AS account_name,
    sf.asset_id,
    sf.label,
    sf.kind,
    sf.amount_minor::text AS amount_minor,
    sf.currency,
    sf.cadence,
    sf.anchor_day,
    sf.start_on::text AS start_on,
    sf.end_on::text AS end_on,
    sf.status,
    sf.notes,
    sf.created_at,
    sf.updated_at,
    sf.revision::text AS revision
  FROM public.scheduled_flows AS sf
  LEFT JOIN public.accounts AS a
    ON a.workspace_id = sf.workspace_id
   AND a.scope_id = sf.scope_id
   AND a.id = sf.account_id
`;

async function loadScheduledFlowDtoById(
  tx: Tx,
  flowId: Id,
): Promise<ScheduledFlowDto> {
  if (!isUuid(flowId)) {
    throw new ValidationError("Invalid scheduled flow id: expected UUID", {
      code: "INVALID_SCHEDULED_FLOW_ID",
    });
  }
  const res = await tx.client.query<ScheduledFlowJoinedRow>(
    `${SCHEDULED_FLOW_SELECT_SQL}
     WHERE sf.id = $1::uuid
     LIMIT 1`,
    [flowId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Scheduled flow not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return mapScheduledFlowDto(row);
}

// =============================================================================
// 1. Scheduled Flows CRUD (RLS-scoped, module-gated on writes)
// =============================================================================

export async function listScheduledFlows(
  tx: Tx,
  query: ListScheduledFlowsQueryDto = {},
): Promise<ListScheduledFlowsResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const day = getTodayInTimeZone(meta.timezone);
  const view = parseViewParam(query.view, "all");
  const scopeIds = await visibleScopes(tx, view);
  const moduleEnabled = await enabled(tx, "subscriptions_cards");

  if (scopeIds.length === 0) {
    return {
      workspaceKind: meta.kind,
      baseCurrency: meta.baseCurrency,
      day,
      moduleEnabled,
      scheduledFlows: [],
    };
  }

  const includeCompleted = query.includeCompleted === "true";
  const statusFilter = query.status ?? null;

  const res = await tx.client.query<ScheduledFlowJoinedRow>(
    `${SCHEDULED_FLOW_SELECT_SQL}
     WHERE sf.scope_id = ANY($1::uuid[])
       AND ($2::text IS NULL OR sf.status = $2::text)
       AND ($2::text IS NOT NULL OR $3::boolean OR sf.status <> 'completed')
       AND ($4::uuid IS NULL OR sf.asset_id = $4::uuid)
     ORDER BY sf.start_on ASC, sf.created_at ASC, sf.id ASC`,
    [scopeIds, statusFilter, includeCompleted, query.assetId ?? null],
  );

  return {
    workspaceKind: meta.kind,
    baseCurrency: meta.baseCurrency,
    day,
    moduleEnabled,
    scheduledFlows: res.rows.map(mapScheduledFlowDto),
  };
}

export async function createScheduledFlow(
  tx: Tx,
  ctx: Ctx,
  input: CreateScheduledFlowBodyDto,
  auditOptions: ForecastAuditOptions = {},
): Promise<ScheduledFlowDto> {
  const label = input.label.trim();
  if (label.length === 0 || label.length > 120) {
    throw new ValidationError(
      "Scheduled flow label must be between 1 and 120 characters",
      { code: "INVALID_LABEL" },
    );
  }
  assertNoCardSecretsInText(label, "label");

  if (!isScheduledFlowKind(input.kind)) {
    throw new ValidationError("Invalid scheduled flow kind", {
      code: "INVALID_KIND",
    });
  }
  if (!isScheduledFlowCadence(input.cadence)) {
    throw new ValidationError("Invalid scheduled flow cadence", {
      code: "INVALID_CADENCE",
    });
  }

  const amountMinor = assertPgBigInt(
    BigInt(input.amountMinor),
    "scheduled flow amountMinor",
  );
  if (amountMinor <= 0n) {
    throw new ValidationError(
      "Scheduled flow amountMinor must be strictly positive",
      { code: "INVALID_AMOUNT" },
    );
  }
  const currency = normalizeCurrency(input.currency);
  const startOn = assertIsoDay(input.startOn);
  const endOn =
    input.endOn !== undefined && input.endOn !== null
      ? assertIsoDay(input.endOn)
      : null;
  if (endOn !== null && endOn < startOn) {
    throw new ValidationError("Scheduled flow endOn cannot precede startOn", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const anchorDay =
    input.cadence === "once"
      ? null
      : input.anchorDay !== undefined && input.anchorDay !== null
        ? input.anchorDay
        : Number.parseInt(startOn.slice(8, 10), 10);
  if (
    anchorDay !== null &&
    (!Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31)
  ) {
    throw new ValidationError("anchorDay must be an integer between 1 and 31", {
      code: "INVALID_ANCHOR_DAY",
    });
  }

  const status: "active" | "paused" = input.status ?? "active";
  const notes = normalizeNotes(input.notes);

  const caller = await assertWriterRole(tx);
  const moduleIsEnabled = await enabled(tx, "subscriptions_cards");
  if (!moduleIsEnabled) {
    throw new ForbiddenError(
      "Module 'subscriptions_cards' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }

  let targetScope: Scope;
  const accountId = input.accountId ?? null;
  if (accountId !== null) {
    if (!isUuid(accountId)) {
      throw new ValidationError("Invalid accountId: expected UUID", {
        code: "INVALID_ACCOUNT_ID",
      });
    }
    const accRes = await tx.client.query<{
      id: string;
      workspace_id: string;
      scope_id: string;
      owner_user_id: string;
      visibility: Visibility;
      archived_at: Date | string | null;
    }>(
      `SELECT id, workspace_id, scope_id, owner_user_id, visibility, archived_at
       FROM public.accounts
       WHERE id = $1::uuid
       LIMIT 1
       FOR SHARE`,
      [accountId],
    );
    const acc = accRes.rows[0];
    if (!acc) {
      throw new NotFoundError("Account not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (acc.archived_at !== null) {
      throw new ConflictError(
        "Cannot link a scheduled flow to an archived account",
        { code: "ACCOUNT_ARCHIVED" },
      );
    }
    if (
      input.visibility !== undefined &&
      input.visibility !== acc.visibility
    ) {
      throw new ValidationError(
        "Scheduled flow visibility must match the linked account scope",
        { code: "SCOPE_MISMATCH" },
      );
    }
    targetScope = {
      workspace_id: acc.workspace_id,
      scope_id: acc.scope_id,
      owner_user_id: acc.owner_user_id,
      visibility: acc.visibility,
    };
  } else {
    const visibility: Visibility = input.visibility ?? "shared";
    targetScope = await resolveTargetScope(tx, ctx, visibility);
  }

  await assertScope(tx, targetScope);

  const assetId = input.assetId ?? null;
  if (assetId !== null) {
    if (!(await enabled(tx, "asset_costs"))) {
      throw new ForbiddenError(
        "Module 'asset_costs' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
    const assetRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.properties
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1
       FOR SHARE`,
      [targetScope.workspace_id, targetScope.scope_id, assetId],
    );
    if (assetRes.rows.length === 0) {
      throw new NotFoundError("Asset not found in scheduled flow scope", {
        code: "NOT_FOUND",
      });
    }
  }

  const inserted = await tx.client.query<{ id: string }>(
    `INSERT INTO public.scheduled_flows (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       asset_id,
       label,
       kind,
       amount_minor,
       currency,
       cadence,
       anchor_day,
       start_on,
       end_on,
       status,
       notes
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $16::uuid,
       $6::text,
       $7::text,
       $8::bigint,
       $9::text,
       $10::text,
       $11::smallint,
       $12::date,
       $13::date,
       $14::text,
       $15::text
     )
     RETURNING id`,
    [
      targetScope.workspace_id,
      targetScope.scope_id,
      targetScope.owner_user_id,
      targetScope.visibility,
      accountId,
      label,
      input.kind,
      amountMinor.toString(10),
      currency,
      input.cadence,
      anchorDay,
      startOn,
      endOn,
      status,
      notes,
      assetId,
    ],
  );

  scheduleForecastAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SCHEDULED_FLOW_CREATE,
    result: "success",
    scope: targetScope,
  });

  return loadScheduledFlowDtoById(tx, inserted.rows[0]!.id);
}

export async function updateScheduledFlow(
  tx: Tx,
  flowId: Id,
  input: UpdateScheduledFlowBodyDto,
  auditOptions: ForecastAuditOptions = {},
): Promise<ScheduledFlowDto> {
  if (!isUuid(flowId)) {
    throw new ValidationError("Invalid scheduled flow id: expected UUID", {
      code: "INVALID_SCHEDULED_FLOW_ID",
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

  const existingRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    account_id: string | null;
    asset_id: string | null;
    label: string;
    kind: ScheduledFlowKind;
    amount_minor: string;
    currency: string;
    cadence: ScheduledFlowCadence;
    anchor_day: number | null;
    start_on: string;
    end_on: string | null;
    status: ScheduledFlowStatus;
    notes: string | null;
    revision: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       account_id, asset_id, label, kind, amount_minor::text AS amount_minor,
       currency, cadence, anchor_day, start_on::text AS start_on,
       end_on::text AS end_on, status, notes, revision::text AS revision
     FROM public.scheduled_flows
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [flowId],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Scheduled flow not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const expectedRevision = assertPgBigInt(
    BigInt(input.revision),
    "scheduled flow expected revision",
  );
  if (BigInt(existing.revision) !== expectedRevision) {
    throw new ConflictError(
      "Scheduled flow revision mismatch; reload and retry",
      { code: "REVISION_CONFLICT" },
    );
  }

  const nextLabel =
    input.label !== undefined ? input.label.trim() : existing.label;
  if (nextLabel.length === 0 || nextLabel.length > 120) {
    throw new ValidationError(
      "Scheduled flow label must be between 1 and 120 characters",
      { code: "INVALID_LABEL" },
    );
  }
  assertNoCardSecretsInText(nextLabel, "label");

  const nextKind = input.kind ?? existing.kind;
  if (!isScheduledFlowKind(nextKind)) {
    throw new ValidationError("Invalid scheduled flow kind", {
      code: "INVALID_KIND",
    });
  }

  const nextAmountMinor =
    input.amountMinor !== undefined
      ? assertPgBigInt(BigInt(input.amountMinor), "scheduled flow amountMinor")
      : BigInt(existing.amount_minor);
  if (nextAmountMinor <= 0n) {
    throw new ValidationError(
      "Scheduled flow amountMinor must be strictly positive",
      { code: "INVALID_AMOUNT" },
    );
  }

  const nextCurrency =
    input.currency !== undefined
      ? normalizeCurrency(input.currency)
      : normalizeCurrency(existing.currency);
  const nextCadence = input.cadence ?? existing.cadence;
  if (!isScheduledFlowCadence(nextCadence)) {
    throw new ValidationError("Invalid scheduled flow cadence", {
      code: "INVALID_CADENCE",
    });
  }

  const existingStartOn = assertIsoDay(String(existing.start_on).slice(0, 10));
  const nextStartOn =
    input.startOn !== undefined
      ? assertIsoDay(input.startOn)
      : existingStartOn;
  const nextEndOn =
    input.endOn !== undefined
      ? input.endOn !== null
        ? assertIsoDay(input.endOn)
        : null
      : existing.end_on
        ? assertIsoDay(String(existing.end_on).slice(0, 10))
        : null;
  if (nextEndOn !== null && nextEndOn < nextStartOn) {
    throw new ValidationError("Scheduled flow endOn cannot precede startOn", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const startOnChanged =
    input.startOn !== undefined && nextStartOn !== existingStartOn;
  const nextAnchorDay =
    nextCadence === "once"
      ? null
      : input.anchorDay !== undefined
        ? input.anchorDay
        : startOnChanged || existing.anchor_day === null
          ? Number.parseInt(nextStartOn.slice(8, 10), 10)
          : existing.anchor_day;
  if (
    nextAnchorDay !== null &&
    (!Number.isInteger(nextAnchorDay) || nextAnchorDay < 1 || nextAnchorDay > 31)
  ) {
    throw new ValidationError("anchorDay must be an integer between 1 and 31", {
      code: "INVALID_ANCHOR_DAY",
    });
  }

  const nextStatus = input.status ?? existing.status;
  if (!isScheduledFlowStatus(nextStatus)) {
    throw new ValidationError("Invalid scheduled flow status", {
      code: "INVALID_STATUS",
    });
  }

  const nextNotes =
    input.notes !== undefined ? normalizeNotes(input.notes) : existing.notes;

  let nextAccountId = existing.account_id;
  if (input.accountId !== undefined) {
    if (input.accountId === null) {
      nextAccountId = null;
    } else {
      if (!isUuid(input.accountId)) {
        throw new ValidationError("Invalid accountId: expected UUID", {
          code: "INVALID_ACCOUNT_ID",
        });
      }
      const accRes = await tx.client.query<{
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
        archived_at: Date | string | null;
      }>(
        `SELECT id, workspace_id, scope_id, owner_user_id, visibility, archived_at
         FROM public.accounts
         WHERE id = $1::uuid
         LIMIT 1
         FOR SHARE`,
        [input.accountId],
      );
      const acc = accRes.rows[0];
      if (!acc) {
        throw new NotFoundError("Account not found in active scope", {
          code: "NOT_FOUND",
        });
      }
      if (acc.archived_at !== null) {
        throw new ConflictError(
          "Cannot link a scheduled flow to an archived account",
          { code: "ACCOUNT_ARCHIVED" },
        );
      }
      if (
        acc.workspace_id !== existing.workspace_id ||
        acc.scope_id !== existing.scope_id ||
        acc.owner_user_id !== existing.owner_user_id ||
        acc.visibility !== existing.visibility
      ) {
        throw new ValidationError(
          "Linked account must belong to the exact same scope as the scheduled flow",
          { code: "SCOPE_MISMATCH" },
        );
      }
      nextAccountId = acc.id;
    }
  }

  let nextAssetId = existing.asset_id;
  if (input.assetId !== undefined) {
    if (!(await enabled(tx, "asset_costs"))) {
      throw new ForbiddenError(
        "Module 'asset_costs' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
    if (input.assetId === null) {
      nextAssetId = null;
    } else {
      const assetRes = await tx.client.query<{ id: string }>(
        `SELECT id
         FROM public.properties
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid
         LIMIT 1
         FOR SHARE`,
        [existing.workspace_id, existing.scope_id, input.assetId],
      );
      if (assetRes.rows.length === 0) {
        throw new NotFoundError("Asset not found in scheduled flow scope", {
          code: "NOT_FOUND",
        });
      }
      nextAssetId = input.assetId;
    }
  }

  await tx.client.query(
    `UPDATE public.scheduled_flows
     SET account_id = $2::uuid,
         asset_id = $13::uuid,
         label = $3::text,
         kind = $4::text,
         amount_minor = $5::bigint,
         currency = $6::text,
         cadence = $7::text,
         anchor_day = $8::smallint,
         start_on = $9::date,
         end_on = $10::date,
         status = $11::text,
         notes = $12::text,
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid`,
    [
      existing.id,
      nextAccountId,
      nextLabel,
      nextKind,
      nextAmountMinor.toString(10),
      nextCurrency,
      nextCadence,
      nextAnchorDay,
      nextStartOn,
      nextEndOn,
      nextStatus,
      nextNotes,
      nextAssetId,
    ],
  );

  const targetScope: Scope = {
    workspace_id: existing.workspace_id,
    scope_id: existing.scope_id,
    owner_user_id: existing.owner_user_id,
    visibility: existing.visibility,
  };
  scheduleForecastAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SCHEDULED_FLOW_UPDATE,
    result: "success",
    scope: targetScope,
  });

  return loadScheduledFlowDtoById(tx, existing.id);
}

export async function deleteScheduledFlow(
  tx: Tx,
  flowId: Id,
  auditOptions: ForecastAuditOptions = {},
): Promise<void> {
  if (!isUuid(flowId)) {
    throw new ValidationError("Invalid scheduled flow id: expected UUID", {
      code: "INVALID_SCHEDULED_FLOW_ID",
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

  // Deterministic lock hierarchy matching createFlowOccurrence:
  // 1. Lock parent public.scheduled_flows FOR UPDATE first
  // 2. Lock linked public.flow_occurrences in ORDER BY id ASC FOR UPDATE
  const lockedFlowRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility
     FROM public.scheduled_flows
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [flowId],
  );
  const row = lockedFlowRes.rows[0];
  if (!row) {
    throw new NotFoundError("Scheduled flow not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const linkedOccsRes = await tx.client.query<{
    id: string;
    state: "planned" | "paid" | "cancelled";
    transaction_id: string | null;
    subscription_id: string | null;
    loan_id: string | null;
    oki_statement_id: string | null;
    oki_tax_year: number | null;
    contract_payment_id: string | null;
    rent_due_id: string | null;
    business_reserve_id: string | null;
  }>(
    `SELECT id, state, transaction_id, subscription_id, loan_id, oki_statement_id, oki_tax_year, contract_payment_id, rent_due_id, business_reserve_id
     FROM public.flow_occurrences
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND scheduled_flow_id = $3::uuid
     ORDER BY id ASC
     FOR UPDATE`,
    [row.workspace_id, row.scope_id, row.id],
  );

  const hasPaidOcc = linkedOccsRes.rows.some(
    (occ) => occ.state === "paid" || occ.transaction_id !== null,
  );
  if (hasPaidOcc) {
    throw new ConflictError(
      "Cannot delete a scheduled flow linked to paid forecast occurrences",
      { code: "SCHEDULED_FLOW_HAS_PAID_OCCURRENCES" },
    );
  }

  const multiSourceOccIds = linkedOccsRes.rows
    .filter(
      (occ) =>
        occ.subscription_id !== null ||
        occ.loan_id !== null ||
        occ.oki_statement_id !== null ||
        occ.oki_tax_year !== null ||
        occ.contract_payment_id !== null ||
        occ.rent_due_id !== null ||
        occ.business_reserve_id !== null,
    )
    .map((occ) => occ.id);
  const singleSourceOccIds = linkedOccsRes.rows
    .filter(
      (occ) =>
        occ.subscription_id === null &&
        occ.loan_id === null &&
        occ.oki_statement_id === null &&
        occ.oki_tax_year === null &&
        occ.contract_payment_id === null &&
        occ.rent_due_id === null &&
        occ.business_reserve_id === null,
    )
    .map((occ) => occ.id);

  // Detach multi-source unpaid occurrences and drop single-source unpaid occurrences before delete
  if (multiSourceOccIds.length > 0) {
    await tx.client.query(
      `UPDATE public.flow_occurrences
       SET scheduled_flow_id = NULL,
           updated_at = CASE WHEN state = 'cancelled' THEN updated_at ELSE now() END,
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])`,
      [row.workspace_id, row.scope_id, multiSourceOccIds],
    );
  }
  if (singleSourceOccIds.length > 0) {
    await tx.client.query(
      `DELETE FROM public.flow_occurrences
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])`,
      [row.workspace_id, row.scope_id, singleSourceOccIds],
    );
  }

  // Detach any contract_payments linked to this scheduled_flow so deleting the
  // scheduled flow preserves the contract payment schedule, never violates ON DELETE RESTRICT,
  // and never silently causes the detached payment to inherit c.subscription_id.
  await tx.client.query(
    `UPDATE public.contract_payments
     SET scheduled_flow_id = NULL,
         inherit_contract_subscription = false,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND scheduled_flow_id = $3::uuid`,
    [row.workspace_id, row.scope_id, row.id],
  );

  await tx.client.query(
    `DELETE FROM public.scheduled_flows
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [row.workspace_id, row.scope_id, row.id],
  );

  scheduleForecastAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SCHEDULED_FLOW_DELETE,
    result: "success",
    scope: {
      workspace_id: row.workspace_id,
      scope_id: row.scope_id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    },
  });
}

// =============================================================================
// 2. Read-Only Forecast & Isolated What-If Engine (Zero DB Writes)
// =============================================================================

function readProvidedQuote(
  quotes: ComputeForecastOptions["quotes"],
  fromCurrency: SupportedCurrency,
): ResolvedQuoteEntry | null {
  if (!quotes) return null;
  const quote =
    quotes instanceof Map
      ? quotes.get(fromCurrency)
      : (quotes as Readonly<Record<string, Quote>>)[fromCurrency];
  if (!quote) return null;
  const maybeEffectiveDay = (quote as { readonly effectiveDay?: unknown })
    .effectiveDay;
  const effectiveDay =
    typeof maybeEffectiveDay === "string"
      ? assertIsoDay(maybeEffectiveDay.slice(0, 10))
      : assertIsoDay(String(quote.at).slice(0, 10));
  return { quote, effectiveDay };
}

function isFresherQuote(
  candidate: ResolvedQuoteEntry,
  existing: ResolvedQuoteEntry | undefined,
): boolean {
  if (!existing) return true;
  if (candidate.effectiveDay !== existing.effectiveDay) {
    return candidate.effectiveDay > existing.effectiveDay;
  }
  return candidate.quote.at > existing.quote.at;
}

async function resolveCachedFixingQuotes(
  tx: Tx,
  params: {
    readonly scopeIds: readonly Id[];
    readonly baseCurrency: SupportedCurrency;
    readonly valuationDate: Day;
    readonly lookbackDays: number;
    readonly foreignCurrencies: ReadonlySet<SupportedCurrency>;
    readonly providedQuotes?: ComputeForecastOptions["quotes"];
  },
): Promise<Map<SupportedCurrency, ResolvedQuoteEntry>> {
  const quoteByCurrency = new Map<SupportedCurrency, ResolvedQuoteEntry>();
  const neededFromDb = new Set<SupportedCurrency>();

  for (const ccy of params.foreignCurrencies) {
    if (ccy === params.baseCurrency) continue;
    const provided = readProvidedQuote(params.providedQuotes, ccy);
    if (provided) {
      quoteByCurrency.set(ccy, provided);
    } else {
      neededFromDb.add(ccy);
    }
  }

  if (neededFromDb.size === 0) {
    return quoteByCurrency;
  }

  const windowStart = addCalendarDays(params.valuationDate, -params.lookbackDays);
  const foreignList = [...neededFromDb];
  const instruments = [
    ...foreignList,
    ...foreignList.map((ccy) => `${ccy}/${params.baseCurrency}`),
  ];

  const mqRes = await tx.client.query<{
    from_currency: string;
    source: string;
    effective_day: string;
    quoted_at: Date | string | null;
    rate_n: string;
    rate_d: string;
  }>(
    `SELECT DISTINCT ON (from_currency)
       from_currency,
       source,
       effective_day::text AS effective_day,
       quoted_at,
       value_n::text AS rate_n,
       value_d::text AS rate_d
     FROM (
       SELECT
         CASE
           WHEN position('/' in instrument) > 0
           THEN split_part(upper(instrument), '/', 1)
           ELSE upper(instrument)
         END AS from_currency,
         source,
         effective_day,
         quoted_at,
         value_n,
         value_d
       FROM public.market_quotes
       WHERE currency = $1::text
         AND instrument = ANY($2::text[])
         AND basis = 'fixing'
         AND is_current = true
         AND interval = '1day'
         AND effective_day >= $3::date
         AND effective_day <= $4::date
     ) AS q
     WHERE from_currency = ANY($5::text[])
     ORDER BY from_currency ASC, effective_day DESC, quoted_at DESC`,
    [
      params.baseCurrency,
      instruments,
      windowStart,
      params.valuationDate,
      foreignList,
    ],
  );

  for (const qRow of mqRes.rows) {
    const fromCcy = normalizeCurrency(qRow.from_currency);
    const effectiveDay = assertIsoDay(String(qRow.effective_day).slice(0, 10));
    const at =
      qRow.quoted_at instanceof Date
        ? qRow.quoted_at.toISOString()
        : `${effectiveDay}T00:00:00.000Z`;
    const candidate: ResolvedQuoteEntry = {
      effectiveDay,
      quote: {
        instrument: `${fromCcy}/${params.baseCurrency}`,
        currency: params.baseCurrency,
        value: reducePositiveRatio(BigInt(qRow.rate_n), BigInt(qRow.rate_d)),
        at,
        source: qRow.source || "market_quotes",
        basis: "fixing",
      },
    };
    if (isFresherQuote(candidate, quoteByCurrency.get(fromCcy))) {
      quoteByCurrency.set(fromCcy, candidate);
    }
  }

  if (params.scopeIds.length > 0) {
    const snapRes = await tx.client.query<{
      from_currency: string;
      source: string;
      effective_day: string;
      quoted_at: Date | string | null;
      rate_n: string;
      rate_d: string;
    }>(
      `SELECT DISTINCT ON (from_currency)
         from_currency,
         source,
         effective_day::text AS effective_day,
         quoted_at,
         rate_n::text AS rate_n,
         rate_d::text AS rate_d
       FROM public.fx_snapshots
       WHERE scope_id = ANY($1::uuid[])
         AND to_currency = $2::text
         AND from_currency = ANY($3::text[])
         AND basis = 'fixing'
         AND effective_day >= $4::date
         AND effective_day <= $5::date
       ORDER BY from_currency ASC, effective_day DESC, quoted_at DESC`,
      [
        [...params.scopeIds],
        params.baseCurrency,
        foreignList,
        windowStart,
        params.valuationDate,
      ],
    );

    for (const sRow of snapRes.rows) {
      const fromCcy = normalizeCurrency(sRow.from_currency);
      const effectiveDay = assertIsoDay(String(sRow.effective_day).slice(0, 10));
      const at =
        sRow.quoted_at instanceof Date
          ? sRow.quoted_at.toISOString()
          : `${effectiveDay}T00:00:00.000Z`;
      const candidate: ResolvedQuoteEntry = {
        effectiveDay,
        quote: {
          instrument: `${fromCcy}/${params.baseCurrency}`,
          currency: params.baseCurrency,
          value: reducePositiveRatio(BigInt(sRow.rate_n), BigInt(sRow.rate_d)),
          at,
          source: sRow.source || "fx_snapshots",
          basis: "fixing",
        },
      };
      if (isFresherQuote(candidate, quoteByCurrency.get(fromCcy))) {
        quoteByCurrency.set(fromCcy, candidate);
      }
    }
  }

  return quoteByCurrency;
}

function convertToBaseOrThrow(
  minor: bigint,
  currency: SupportedCurrency,
  baseCurrency: SupportedCurrency,
  valuationDate: Day,
  quoteByCurrency: ReadonlyMap<SupportedCurrency, ResolvedQuoteEntry>,
): { readonly baseMinor: bigint; readonly fxEffectiveDay: Day } {
  if (currency === baseCurrency || minor === 0n) {
    return { baseMinor: minor, fxEffectiveDay: valuationDate };
  }
  const resolved = quoteByCurrency.get(currency);
  if (!resolved) {
    throw new DomainError(
      `MISSING_FIX: No FX rate available for ${currency}/${baseCurrency} on or before ${valuationDate}`,
      {
        statusCode: 422,
        code: "MISSING_FIX",
        details: { from: currency, to: baseCurrency, asOf: valuationDate },
      },
    );
  }
  if (normalizeCurrency(resolved.quote.currency) !== baseCurrency) {
    throw new ValidationError(
      `FX quote target currency "${resolved.quote.currency}" does not match workspace base currency "${baseCurrency}"`,
      { code: "CURRENCY_MISMATCH" },
    );
  }
  return {
    baseMinor: convertMoney({ minor, currency }, resolved.quote).minor,
    fxEffectiveDay: resolved.effectiveDay,
  };
}

/**
 * Strictly read-only balance forecast & isolated what-if simulation inside an
 * active RLS-scoped transaction. NEVER writes to any database table.
 */
export async function computeForecast(
  tx: Tx,
  options: ComputeForecastOptions = {},
): Promise<ForecastResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const months: ForecastHorizon = options.months ?? 3;
  if (!isForecastHorizon(months)) {
    throw new ValidationError(
      `Invalid forecast horizon "${String(months)}": expected 1, 3, 6, or 12`,
      { code: "INVALID_FORECAST_HORIZON" },
    );
  }
  const view: View = parseViewParam(options.view, "all");
  const valuationDate = options.asOf
    ? assertIsoDay(options.asOf)
    : getTodayInTimeZone(meta.timezone);
  const lookbackDays = options.lookbackDays ?? DEFAULT_IMPACT_FX_LOOKBACK_DAYS;
  const scopeIds = await visibleScopes(tx, view);
  const moduleEnabled = await enabled(tx, "subscriptions_cards");
  if (!moduleEnabled) {
    throw new ForbiddenError(
      "Module 'subscriptions_cards' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
  const scenarioItems = options.scenario ?? [];
  const windows = buildForecastMonthWindows(valuationDate, months);
  const horizonPeriod: Period = {
    from: windows[0]!.from,
    to: windows[windows.length - 1]!.to,
  };

  // 1. Load visible scopes, active accounts, active counts/exclusions, and unified deduplicated due items
  const visibleScopeRows: Scope[] =
    scopeIds.length > 0
      ? (
          await tx.client.query<{
            workspace_id: string;
            id: string;
            owner_user_id: string;
            visibility: Visibility;
          }>(
            `SELECT workspace_id, id, owner_user_id, visibility
             FROM public.scopes
             WHERE id = ANY($1::uuid[])
             ORDER BY id ASC`,
            [scopeIds],
          )
        ).rows.map((r) => ({
          workspace_id: r.workspace_id,
          scope_id: r.id,
          owner_user_id: r.owner_user_id,
          visibility: r.visibility,
        }))
      : [];

  const accountsRes =
    scopeIds.length > 0
      ? await tx.client.query<{
          id: string;
          currency: string;
          opening_state: "known" | "unknown";
        }>(
          `SELECT id, currency, opening_state
           FROM public.accounts
           WHERE archived_at IS NULL
             AND scope_id = ANY($1::uuid[])
           ORDER BY created_at ASC, id ASC`,
          [scopeIds],
        )
      : {
          rows: [] as Array<{
            id: string;
            currency: string;
            opening_state: "known" | "unknown";
          }>,
        };

  const activeSubsRes =
    scopeIds.length > 0
      ? await tx.client.query<{
          id: string;
          scope_id: string;
          payee: string;
          currency: string;
        }>(
          `SELECT id, scope_id, payee, currency
           FROM public.subscriptions
           WHERE scope_id = ANY($1::uuid[])
             AND status = 'active'
           ORDER BY next_due_on ASC, id ASC`,
          [scopeIds],
        )
      : {
          rows: [] as Array<{
            id: string;
            scope_id: string;
            payee: string;
            currency: string;
          }>,
        };

  const activeFlowsRes =
    scopeIds.length > 0
      ? await tx.client.query<{
          id: string;
          scope_id: string;
          label: string;
          kind: ScheduledFlowKind;
          currency: string;
          cadence: ScheduledFlowCadence;
        }>(
          `SELECT
             id,
             scope_id,
             label,
             kind,
             currency,
             cadence
           FROM public.scheduled_flows
           WHERE scope_id = ANY($1::uuid[])
             AND status = 'active'
           ORDER BY start_on ASC, id ASC`,
          [scopeIds],
        )
      : {
          rows: [] as Array<{
            id: string;
            scope_id: string;
            label: string;
            kind: ScheduledFlowKind;
            currency: string;
            cadence: ScheduledFlowCadence;
          }>,
        };

  const aiExcludedTxIds = [
    ...new Set((options.excludeTransactionIds ?? []).filter((id) => isUuid(id))),
  ];

  let activeLoanCount = 0;
  let effectiveOpenLoanIds: Id[] | null = null;
  if (scopeIds.length > 0) {
    if (aiExcludedTxIds.length === 0) {
      const activeLoansCountRes = await tx.client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM public.loans
         WHERE scope_id = ANY($1::uuid[])
           AND archived_at IS NULL
           AND closed_at IS NULL
           AND current_balance_minor > 0
           AND remaining_months > 0`,
        [scopeIds],
      );
      activeLoanCount = Number(activeLoansCountRes.rows[0]?.cnt ?? "0");
    } else {
      const loanActivity = await loadReconstructedScopeLoanActivity(
        tx,
        scopeIds,
        aiExcludedTxIds,
      );
      activeLoanCount = loanActivity.activeScheduleLoanIds.size;
      effectiveOpenLoanIds = [...loanActivity.openLoanIds];
    }
  }

  // 2. Load unified deduplicated due occurrences across visible scopes BEFORE FX conversion & month mapping
  const allResolvedDue: ResolvedDueOccurrence[] = [];
  for (const scope of visibleScopeRows) {
    const scopedDue = await loadDueWithMeta(tx, scope, horizonPeriod, {
      ...(aiExcludedTxIds.length > 0
        ? { excludeTransactionIds: aiExcludedTxIds }
        : {}),
    });
    allResolvedDue.push(...scopedDue);
  }
  allResolvedDue.sort((a, b) => {
    if (a.due !== b.due) return a.due < b.due ? -1 : 1;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    if (a.source !== b.source) return a.source < b.source ? -1 : 1;
    return a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0;
  });

  // 3. Evaluate account balances first so zero-balance foreign accounts and out-of-horizon
  //    or already-paid/cancelled occurrences never demand FX quotes.
  const accountBalances: Array<{
    readonly minor: bigint;
    readonly currency: SupportedCurrency;
  }> = [];
  const unknownOpeningAccountIds: Id[] = [];
  for (const acc of accountsRes.rows) {
    if (acc.opening_state === "unknown") {
      unknownOpeningAccountIds.push(acc.id);
      continue;
    }
    const accMoney = await balance(
      tx,
      acc.id,
      valuationDate,
      aiExcludedTxIds.length > 0
        ? { excludeTransactionIds: aiExcludedTxIds }
        : {},
    );
    accountBalances.push({
      minor: accMoney.minor,
      currency: normalizeCurrency(accMoney.currency),
    });
  }

  // Collect all distinct foreign currencies actually needed for valuation/projection
  const foreignCurrencies = new Set<SupportedCurrency>();
  for (const accBal of accountBalances) {
    if (accBal.minor !== 0n && accBal.currency !== meta.baseCurrency) {
      foreignCurrencies.add(accBal.currency);
    }
  }
  for (const occ of allResolvedDue) {
    const ccy = normalizeCurrency(occ.amount.currency);
    if (ccy !== meta.baseCurrency && occ.amount.minor !== 0n) {
      foreignCurrencies.add(ccy);
    }
  }
  for (const sc of scenarioItems) {
    if (sc.currency && BigInt(sc.minor) !== 0n) {
      const ccy = normalizeCurrency(sc.currency);
      if (ccy !== meta.baseCurrency) foreignCurrencies.add(ccy);
    }
  }

  const quoteByCurrency = await resolveCachedFixingQuotes(tx, {
    scopeIds,
    baseCurrency: meta.baseCurrency,
    valuationDate,
    lookbackDays,
    foreignCurrencies,
    providedQuotes: options.quotes,
  });

  let earliestFxDay: Day | null = null;
  const noteFxDay = (day: Day, isForeign: boolean) => {
    if (!isForeign) return;
    if (earliestFxDay === null || day < earliestFxDay) {
      earliestFxDay = day;
    }
  };

  // 4. Opening balance across visible active accounts via M1 balance()
  let openingBalanceMinor = 0n;
  for (const accBal of accountBalances) {
    const converted = convertToBaseOrThrow(
      accBal.minor,
      accBal.currency,
      meta.baseCurrency,
      valuationDate,
      quoteByCurrency,
    );
    noteFxDay(
      converted.fxEffectiveDay,
      accBal.currency !== meta.baseCurrency && accBal.minor !== 0n,
    );
    openingBalanceMinor = assertPgBigInt(
      openingBalanceMinor + converted.baseMinor,
      "forecast opening balance sum",
    );
  }

  // 5. Convert currency and map 1-based month bucket ONCE per deduplicated Due occurrence
  const findWindowMonthIdx = (day: Day): number | null => {
    for (const w of windows) {
      if (day >= w.from && day < w.to) return w.month;
    }
    return null;
  };

  const subscriptionFlows: Flow[] = [];
  const loanFlows: Flow[] = [];
  const scheduledIncomeFlows: Flow[] = [];
  const scheduledExpenseFlows: Flow[] = [];
  const occurrenceDtos: ForecastOccurrenceDto[] = [];

  for (const occ of allResolvedDue) {
    const monthIdx = findWindowMonthIdx(occ.due);
    if (monthIdx === null) continue;
    const ccy = normalizeCurrency(occ.amount.currency);

    let baseMinor: bigint | null = null;
    if (occ.state === "planned") {
      const converted = convertToBaseOrThrow(
        occ.amount.minor,
        ccy,
        meta.baseCurrency,
        valuationDate,
        quoteByCurrency,
      );
      noteFxDay(
        converted.fxEffectiveDay,
        ccy !== meta.baseCurrency && occ.amount.minor !== 0n,
      );
      baseMinor = converted.baseMinor;

      const flow: Flow = {
        month: monthIdx,
        minor: baseMinor,
        recurring: false,
      };
      if (baseMinor > 0n) {
        scheduledIncomeFlows.push(flow);
      } else if (
        occ.source === "subscription" ||
        occ.subscriptionId !== null
      ) {
        subscriptionFlows.push(flow);
      } else if (occ.source === "loan") {
        loanFlows.push(flow);
      } else {
        scheduledExpenseFlows.push(flow);
      }
    } else if (ccy === meta.baseCurrency || occ.amount.minor === 0n) {
      baseMinor = occ.amount.minor;
    } else {
      const cachedQuote = quoteByCurrency.get(ccy);
      if (cachedQuote) {
        baseMinor = convertMoney(occ.amount, cachedQuote.quote).minor;
      }
    }

    occurrenceDtos.push({
      id: occ.occurrenceId,
      scopeId: occ.scopeId,
      source: occ.source,
      sourceId: occ.sourceId,
      key: occ.key,
      due: occ.due,
      month: monthIdx,
      label: occ.label,
      amount: {
        minor: occ.amount.minor.toString(10),
        currency: ccy,
      },
      baseAmountMinor: baseMinor !== null ? baseMinor.toString(10) : null,
      state: occ.state,
      scheduledFlowId: occ.scheduledFlowId,
      subscriptionId: occ.subscriptionId,
      loanId: occ.loanId,
      okiStatementId: occ.okiStatementId,
      okiTaxYear: occ.okiTaxYear,
      contractPaymentId: occ.contractPaymentId,
      rentDueId: occ.rentDueId,
      businessReserveId: occ.businessReserveId,
      transactionId: occ.transactionId,
      revision: occ.revision,
    });
  }

  // Horizon-invariant recurring exclusions for the trailing 3-month variable baseline
  const activeSubExclusionKeys = activeSubsRes.rows.map((s) => ({
    scopeId: s.scope_id,
    payee: s.payee,
    currency: normalizeCurrency(s.currency),
  }));
  const activeRecurringExpenseFlows = activeFlowsRes.rows
    .filter((sf) => sf.kind === "expense" && sf.cadence !== "once")
    .map((sf) => ({
      scopeId: sf.scope_id,
      label: sf.label,
      currency: normalizeCurrency(sf.currency),
    }));

  // 6. Trailing 3-full-month variable expense baseline (M1 report semantics:
  //    posted, non-voided, excluding confirmed transfer_pairs, transfer categories,
  //    active subscription / recurring scheduled-flow charges, AND any transactions
  //    matched to persisted flow_occurrences or loan installments so prepaid bills
  //    are never double-counted in variable spending).
  const trailingMonths = getTrailingCompletedMonths(valuationDate, 3);
  const trailingFrom = trailingMonths[0]!.from;
  const trailingTo = trailingMonths[trailingMonths.length - 1]!.to;

  let historyCandidates: VariableExpenseCandidate[] = [];
  const forecastRawAbsByLineId = new Map<string, bigint>();
  const forecastRawNegLinesByTx = new Map<
    string,
    Array<{ readonly id: string; readonly rawAbsBaseMinor: bigint }>
  >();
  let hasPriorVariableHistory = false;
  const excludedTransactionIds: Id[] = [];

  if (scopeIds.length > 0) {
    const matchedTxRes = await tx.client.query<{ tx_id: string }>(
      `SELECT DISTINCT transaction_id AS tx_id
       FROM public.flow_occurrences
       WHERE scope_id = ANY($1::uuid[])
         AND transaction_id IS NOT NULL
       UNION
       SELECT DISTINCT ins.linked_transaction_id AS tx_id
       FROM public.installments AS ins
       JOIN public.loans AS ln
         ON ln.workspace_id = ins.workspace_id
        AND ln.scope_id = ins.scope_id
        AND ln.id = ins.loan_id
       WHERE ins.scope_id = ANY($1::uuid[])
         AND ins.linked_transaction_id IS NOT NULL
         AND ${
           effectiveOpenLoanIds !== null
             ? "ln.id = ANY($2::uuid[])"
             : "ln.archived_at IS NULL\n         AND ln.closed_at IS NULL"
         }`,
      effectiveOpenLoanIds !== null ? [scopeIds, effectiveOpenLoanIds] : [scopeIds],
    );
    for (const r of matchedTxRes.rows) {
      excludedTransactionIds.push(r.tx_id);
    }
    for (const txId of aiExcludedTxIds) {
      excludedTransactionIds.push(txId);
    }

    const histRes = await tx.client.query<{
      line_id: string;
      transaction_id: string;
      scope_id: string;
      booked_on: string;
      currency: string;
      payee: string;
      source_minor: string;
      effective_base_minor: string | null;
      is_transfer: boolean;
    }>(
      `WITH base_tx AS (
         SELECT
           t.id,
           t.workspace_id,
           t.scope_id,
           t.booked_on,
           t.currency,
           t.payee,
           t.category_id,
           t.amount_minor AS source_minor,
           CASE
             WHEN t.base_amount_minor IS NOT NULL THEN t.base_amount_minor
             WHEN t.currency = $4::text THEN t.amount_minor
             ELSE NULL
           END AS effective_base_minor,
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
             WHERE tp.workspace_id = t.workspace_id
               AND tp.scope_id = t.scope_id
               AND tp.status = 'confirmed'
               AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
           ) AS is_paired_transfer
         FROM public.transactions AS t
         WHERE t.status = 'posted'
           AND t.voided_at IS NULL
           AND t.posting_kind = 'ordinary' AND t.owner_transfer = false
           AND t.scope_id = ANY($1::uuid[])
           AND t.booked_on >= $2::date
           AND t.booked_on < $3::date
           AND NOT (t.id = ANY($5::uuid[]))
       ),
       expanded AS (
         SELECT
           bt.id::text AS line_id,
           bt.id::text AS transaction_id,
           bt.scope_id,
           bt.booked_on::text AS booked_on,
           bt.currency,
           bt.payee,
           bt.source_minor::text AS source_minor,
           bt.effective_base_minor::text AS effective_base_minor,
           (bt.is_paired_transfer OR COALESCE(c.kind = 'transfer', false)) AS is_transfer
         FROM base_tx AS bt
         LEFT JOIN public.categories AS c
           ON c.workspace_id = bt.workspace_id
          AND c.scope_id = bt.scope_id
          AND c.id = bt.category_id
         WHERE NOT EXISTS (
           SELECT 1
           FROM public.splits AS s
           WHERE s.workspace_id = bt.workspace_id
             AND s.scope_id = bt.scope_id
             AND s.transaction_id = bt.id
         )
         UNION ALL
         SELECT
           s.id::text AS line_id,
           bt.id::text AS transaction_id,
           bt.scope_id,
           bt.booked_on::text AS booked_on,
           bt.currency,
           bt.payee,
           s.amount_minor::text AS source_minor,
           CASE
             WHEN bt.effective_base_minor IS NULL THEN NULL
             ELSE s.base_amount_minor::text
           END AS effective_base_minor,
           (bt.is_paired_transfer OR COALESCE(sc.kind = 'transfer', false)) AS is_transfer
         FROM base_tx AS bt
         JOIN public.splits AS s
           ON s.workspace_id = bt.workspace_id
          AND s.scope_id = bt.scope_id
          AND s.transaction_id = bt.id
         LEFT JOIN public.categories AS sc
           ON sc.workspace_id = s.workspace_id
          AND sc.scope_id = s.scope_id
          AND sc.id = s.category_id
       )
       SELECT
         line_id,
         transaction_id,
         scope_id,
         booked_on,
         currency,
         payee,
         source_minor,
         effective_base_minor,
         is_transfer
       FROM expanded
       ORDER BY booked_on ASC, line_id ASC`,
      [scopeIds, trailingFrom, trailingTo, meta.baseCurrency, aiExcludedTxIds],
    );

    const histLinesWithSource = histRes.rows.map((row) => {
      if (row.effective_base_minor === null && !row.is_transfer) {
        throw new ValidationError(
          "Foreign-currency transaction in forecast history is missing a frozen base-currency FX conversion",
          { code: "MISSING_BASE_FX" },
        );
      }
      const initialBase =
        row.effective_base_minor !== null
          ? BigInt(row.effective_base_minor)
          : 0n;
      return {
        id: row.line_id,
        transactionId: row.transaction_id,
        splitId: row.line_id !== row.transaction_id ? row.line_id : null,
        scopeId: row.scope_id,
        bookedOn: assertIsoDay(String(row.booked_on).slice(0, 10)),
        sourceMinor: assertPgBigInt(BigInt(row.source_minor), "hist source_minor"),
        initialSignedBaseMinor: initialBase,
        signedBaseMinor: initialBase,
        rawAbsBaseMinor: initialBase < 0n ? -initialBase : initialBase,
        currency: normalizeCurrency(row.currency),
        payee: row.payee,
        isTransfer: Boolean(row.is_transfer),
      };
    });

    // Unconditionally separate personal loans (`lent`/`borrowed`), shared-expense receivables,
    // and bank/cash personal_settlements repayments from trailing variable consumption baseline
    // (even when the `personal_loans` module is disabled).
    if (histLinesWithSource.length > 0) {
      const histTxIds = [
        ...new Set(histLinesWithSource.map((l) => l.transactionId)),
      ].sort();
      const nonTransferLines = histLinesWithSource.filter((l) => !l.isTransfer);
      const plRes = await tx.client.query<{
        transaction_id: string;
        split_id: string | null;
        kind: PersonalLoanKind;
        principal_minor: string;
      }>(
        `SELECT
           transaction_id::text AS transaction_id,
           split_id::text AS split_id,
           kind,
           principal_minor::text AS principal_minor
         FROM public.personal_loans
         WHERE scope_id = ANY($1::uuid[])
           AND transaction_id = ANY($2::uuid[])
         ORDER BY id ASC`,
        [scopeIds, histTxIds],
      );
      if (plRes.rows.length > 0) {
        const loanInputs: PersonalLoanLineAdjustmentInput[] = plRes.rows.map(
          (r) => ({
            transactionId: r.transaction_id,
            splitId: r.split_id,
            kind: r.kind,
            principalMinor: assertPgBigInt(
              BigInt(r.principal_minor),
              "forecast personal loan principal_minor",
            ),
          }),
        );
        applyPersonalLoanAdjustmentsToLines(nonTransferLines, loanInputs, {
          cautious: false,
        });
      }

      const psRes = await tx.client.query<{
        transaction_id: string;
        claim_kind: PersonalLoanKind;
        amount_minor: string;
      }>(
        `SELECT
           ps.transaction_id::text AS transaction_id,
           pl.kind AS claim_kind,
           ps.amount_minor::text AS amount_minor
         FROM public.personal_settlements AS ps
         JOIN public.personal_loans AS pl
           ON pl.workspace_id = ps.workspace_id
          AND pl.scope_id = ps.scope_id
          AND pl.id = ps.claim_id
         WHERE ps.scope_id = ANY($1::uuid[])
           AND ps.transaction_id = ANY($2::uuid[])
         ORDER BY ps.id ASC`,
        [scopeIds, histTxIds],
      );
      if (psRes.rows.length > 0) {
        const settleInputs: PersonalSettlementLineAdjustmentInput[] =
          psRes.rows.map((r) => ({
            transactionId: r.transaction_id,
            claimKind: r.claim_kind,
            amountMinor: assertPgBigInt(
              BigInt(r.amount_minor),
              "forecast personal settlement amount_minor",
            ),
          }));
        applyPersonalSettlementAdjustmentsToLines(
          nonTransferLines,
          settleInputs,
        );
      }

      // Unconditionally exclude refundable rental deposits from trailing variable spending baseline
      const rdRes = await tx.client.query<{
        transaction_id: string;
        kind: "received" | "refunded";
        minor: string;
      }>(
        `SELECT
           rd.transaction_id::text AS transaction_id,
           rd.kind,
           rd.minor::text AS minor
         FROM public.rental_deposits AS rd
         WHERE rd.scope_id = ANY($1::uuid[])
           AND rd.transaction_id = ANY($2::uuid[])
           AND rd.kind IN ('received', 'refunded')
         ORDER BY rd.id ASC`,
        [scopeIds, histTxIds],
      );
      if (rdRes.rows.length > 0) {
        const depInputs: PersonalSettlementLineAdjustmentInput[] =
          rdRes.rows.map((r) => ({
            transactionId: r.transaction_id,
            claimKind: r.kind === "refunded" ? "borrowed" : "lent",
            amountMinor: assertPgBigInt(
              BigInt(r.minor),
              "forecast rental deposit minor",
            ),
          }));
        applyPersonalSettlementAdjustmentsToLines(
          nonTransferLines,
          depInputs,
        );
      }
    }

    for (const l of histLinesWithSource) {
      forecastRawAbsByLineId.set(l.id, l.rawAbsBaseMinor);
      if (!l.isTransfer && l.initialSignedBaseMinor < 0n) {
        const arr = forecastRawNegLinesByTx.get(l.transactionId) ?? [];
        arr.push({ id: l.id, rawAbsBaseMinor: l.rawAbsBaseMinor });
        forecastRawNegLinesByTx.set(l.transactionId, arr);
      }
    }

    historyCandidates = histLinesWithSource
      .filter((l) => l.isTransfer || l.signedBaseMinor !== 0n)
      .map((l) => ({
        id: l.id,
        transactionId: l.transactionId,
        scopeId: l.scopeId,
        bookedOn: l.bookedOn,
        baseAmountMinor: l.signedBaseMinor,
        currency: l.currency,
        payee: l.payee,
        isTransfer: l.isTransfer,
      }));

    // Check whether the user already had non-transfer posted variable outflows strictly before trailingFrom
    const priorRes = await tx.client.query<{
      id: string;
      scope_id: string;
      booked_on: string;
      currency: string;
      payee: string;
      effective_base_minor: string;
    }>(
      `SELECT DISTINCT ON (t.scope_id, lower(regexp_replace(btrim(t.payee), '\\s+', ' ', 'g')), t.currency)
         t.id,
         t.scope_id,
         t.booked_on::text AS booked_on,
         t.currency,
         t.payee,
         COALESCE(
           t.base_amount_minor,
           CASE WHEN t.currency = $3::text THEN t.amount_minor ELSE -1::bigint END
         )::text AS effective_base_minor
       FROM public.transactions AS t
       LEFT JOIN public.categories AS c
         ON c.workspace_id = t.workspace_id
        AND c.scope_id = t.scope_id
        AND c.id = t.category_id
       WHERE t.status = 'posted'
         AND t.voided_at IS NULL
         AND t.posting_kind = 'ordinary' AND t.owner_transfer = false
         AND t.scope_id = ANY($1::uuid[])
         AND t.booked_on < $2::date
         AND t.amount_minor < 0
         AND NOT (t.id = ANY($4::uuid[]))
         AND COALESCE(c.kind <> 'transfer', true)
         AND NOT EXISTS (
           SELECT 1
           FROM public.flow_occurrences AS fo
           WHERE fo.workspace_id = t.workspace_id
             AND fo.scope_id = t.scope_id
             AND fo.transaction_id = t.id
         )
         AND NOT EXISTS (
           SELECT 1
           FROM public.installments AS ins
           JOIN public.loans AS ln
             ON ln.workspace_id = ins.workspace_id
            AND ln.scope_id = ins.scope_id
            AND ln.id = ins.loan_id
           WHERE ins.workspace_id = t.workspace_id
             AND ins.scope_id = t.scope_id
             AND ins.linked_transaction_id = t.id
             AND ${
               effectiveOpenLoanIds !== null
                 ? "ln.id = ANY($5::uuid[])"
                 : "ln.archived_at IS NULL\n             AND ln.closed_at IS NULL"
             }
         )
         AND NOT EXISTS (
           SELECT 1
           FROM public.transfer_pairs AS tp
           JOIN public.transactions AS lt
             ON lt.workspace_id = tp.workspace_id
            AND lt.scope_id = tp.scope_id
            AND lt.id = tp.left_transaction_id
           JOIN public.transactions AS rt
             ON rt.workspace_id = tp.workspace_id
            AND rt.scope_id = tp.scope_id
            AND rt.id = tp.right_transaction_id
           WHERE tp.workspace_id = t.workspace_id
             AND tp.scope_id = t.scope_id
             AND tp.status = 'confirmed'
             AND lt.status = 'posted'
             AND lt.voided_at IS NULL
             AND rt.status = 'posted'
             AND rt.voided_at IS NULL
             AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
         )
         AND ABS(t.amount_minor) > COALESCE(
           (
             SELECT SUM(pl.principal_minor)
             FROM public.personal_loans AS pl
             WHERE pl.workspace_id = t.workspace_id
               AND pl.scope_id = t.scope_id
               AND pl.transaction_id = t.id
               AND pl.kind IN ('lent', 'expense')
           ),
           0
         )
         AND (
           NOT EXISTS (
             SELECT 1
             FROM public.splits AS sp
             WHERE sp.workspace_id = t.workspace_id
               AND sp.scope_id = t.scope_id
               AND sp.transaction_id = t.id
           )
           OR EXISTS (
             SELECT 1
             FROM public.splits AS sp
             LEFT JOIN public.categories AS sc
               ON sc.workspace_id = sp.workspace_id
              AND sc.scope_id = sp.scope_id
              AND sc.id = sp.category_id
             WHERE sp.workspace_id = t.workspace_id
               AND sp.scope_id = t.scope_id
               AND sp.transaction_id = t.id
               AND sp.amount_minor < 0
               AND COALESCE(sc.kind <> 'transfer', true)
           )
         )
       ORDER BY t.scope_id, lower(regexp_replace(btrim(t.payee), '\\s+', ' ', 'g')), t.currency, t.booked_on DESC
       LIMIT 200`,
      effectiveOpenLoanIds !== null
        ? [scopeIds, trailingFrom, meta.baseCurrency, aiExcludedTxIds, effectiveOpenLoanIds]
        : [scopeIds, trailingFrom, meta.baseCurrency, aiExcludedTxIds],
    );

    if (priorRes.rows.length > 0) {
      const priorCandidates: VariableExpenseCandidate[] = priorRes.rows.map(
        (r) => ({
          id: r.id,
          transactionId: r.id,
          scopeId: r.scope_id,
          bookedOn: assertIsoDay(String(r.booked_on).slice(0, 10)),
          baseAmountMinor: BigInt(r.effective_base_minor),
          currency: normalizeCurrency(r.currency),
          payee: r.payee,
          isTransfer: false,
        }),
      );
      historyCandidates = [...priorCandidates, ...historyCandidates];
      hasPriorVariableHistory = false; // computed accurately by computeVariableExpenseBaseline from priorCandidates!
    }
  }

  const excludeTypicalProjects = options.excludeTypicalProjects ?? true;
  const withProjectsHistoryBasis = computeVariableExpenseBaseline(
    valuationDate,
    historyCandidates,
    {
      activeSubscriptions: activeSubExclusionKeys,
      activeRecurringExpenseFlows,
      excludedTransactionIds,
      hasPriorVariableHistory,
    },
  );

  let excludedProjectExpenseMinor = 0n;
  let adjustedCandidates: VariableExpenseCandidate[] = historyCandidates;

  if (scopeIds.length > 0 && historyCandidates.length > 0) {
    // Mirror computeVariableExpenseBaseline's exact exclusion sets so transactions
    // already excluded as subscriptions, recurring flows, or matched occurrences/loans
    // are never deducted a second time into excludedProjectExpenseMinor.
    const excludedRecurringKeys = new Set<string>();
    for (const sub of activeSubExclusionKeys) {
      const norm = normalizeRecurringPayee(sub.payee);
      if (!norm) continue;
      excludedRecurringKeys.add(
        `${sub.scopeId}|${norm}|${normalizeCurrency(sub.currency)}`,
      );
    }
    for (const sf of activeRecurringExpenseFlows) {
      const norm = normalizeRecurringPayee(sf.label);
      if (!norm) continue;
      excludedRecurringKeys.add(
        `${sf.scopeId}|${norm}|${normalizeCurrency(sf.currency)}`,
      );
    }
    const excludedTxIdSet = new Set<string>();
    for (const txId of excludedTransactionIds) {
      if (typeof txId === "string" && txId.length > 0) {
        excludedTxIdSet.add(txId.toLowerCase());
      }
    }

    const isEligibleTrailingVariableCandidate = (
      c: VariableExpenseCandidate,
    ): boolean => {
      if (
        c.isTransfer ||
        c.baseAmountMinor >= 0n ||
        c.bookedOn < trailingFrom ||
        c.bookedOn >= trailingTo
      ) {
        return false;
      }
      const txIdLower = (c.transactionId ?? c.id).toLowerCase();
      if (excludedTxIdSet.has(txIdLower)) {
        return false;
      }
      const normPayee = normalizeRecurringPayee(c.payee);
      if (normPayee.length > 0) {
        const recurringKey = `${c.scopeId}|${normPayee}|${normalizeCurrency(c.currency)}`;
        if (excludedRecurringKeys.has(recurringKey)) {
          return false;
        }
      }
      return true;
    };

    const trailingTxIds = [
      ...new Set(
        historyCandidates
          .filter(isEligibleTrailingVariableCandidate)
          .map((c) => c.transactionId ?? c.id),
      ),
    ].sort();

    if (trailingTxIds.length > 0) {
      const exclProjRes = await tx.client.query<{
        transaction_id: string;
        split_id: string | null;
        base_minor: string;
      }>(
        `SELECT
           pp.transaction_id::text AS transaction_id,
           pp.split_id::text AS split_id,
           pp.base_minor::text AS base_minor
         FROM public.project_parts AS pp
         JOIN public.projects AS p
           ON p.workspace_id = pp.workspace_id
          AND p.scope_id = pp.scope_id
          AND p.id = pp.project_id
         WHERE p.exclude_typical = true
           AND p.scope_id = ANY($1::uuid[])
           AND pp.transaction_id = ANY($2::uuid[])
           AND pp.part_kind = 'expense'
           AND pp.base_minor IS NOT NULL`,
        [scopeIds, trailingTxIds],
      );

      if (exclProjRes.rows.length > 0) {
        const splitExcl = new Map<string, bigint>();
        const wholeTxExcl = new Map<string, bigint>();
        for (const r of exclProjRes.rows) {
          const amt = assertPgBigInt(BigInt(r.base_minor), "proj excl base_minor");
          if (amt <= 0n) continue;
          if (r.split_id !== null) {
            const key = `${r.transaction_id}|${r.split_id}`;
            splitExcl.set(key, assertPgBigInt((splitExcl.get(key) ?? 0n) + amt, "split excl"));
          } else {
            wholeTxExcl.set(
              r.transaction_id,
              assertPgBigInt((wholeTxExcl.get(r.transaction_id) ?? 0n) + amt, "tx excl"),
            );
          }
        }

        const cloned = historyCandidates.map((c) => ({
          ...c,
          remainingRawAbsBaseMinor:
            forecastRawAbsByLineId.get(c.id) ??
            (c.baseAmountMinor < 0n ? -c.baseAmountMinor : c.baseAmountMinor),
        }));
        const clonedEligibleById = new Map<string, (typeof cloned)[number]>();
        for (const cand of cloned) {
          if (isEligibleTrailingVariableCandidate(cand)) {
            clonedEligibleById.set(cand.id, cand);
          }
        }
        // Track pre-loan raw negative capacity across ALL splits of eligible trailing transactions
        // (including splits whose post-loan own expense was neutralized to 0n!).
        const remainingRawNegByLineId = new Map<string, bigint>();
        for (const txId of trailingTxIds) {
          const rawNegLines = forecastRawNegLinesByTx.get(txId);
          if (!rawNegLines) continue;
          for (const rl of rawNegLines) {
            remainingRawNegByLineId.set(rl.id, rl.rawAbsBaseMinor);
          }
        }

        for (const txId of trailingTxIds) {
          const rawNegLines = forecastRawNegLinesByTx.get(txId) ?? [];
          for (const rl of rawNegLines) {
            if (rl.id === txId) continue;
            const spAmt = splitExcl.get(`${txId}|${rl.id}`);
            if (!spAmt || spAmt <= 0n) continue;
            const rawAvail = remainingRawNegByLineId.get(rl.id) ?? 0n;
            if (rawAvail <= 0n) continue;
            const projPortion = spAmt <= rawAvail ? spAmt : rawAvail;
            remainingRawNegByLineId.set(rl.id, rawAvail - projPortion);

            const cand = clonedEligibleById.get(rl.id);
            if (cand && cand.baseAmountMinor < 0n) {
              const ownAvail = -cand.baseAmountMinor;
              const deduct =
                projPortion >= rawAvail
                  ? ownAvail
                  : allocateLargestRemainder(ownAvail, [
                      projPortion,
                      rawAvail - projPortion,
                    ])[0]!;
              cand.baseAmountMinor = assertPgBigInt(
                cand.baseAmountMinor + deduct,
                "forecast split project deduct",
              );
              cand.remainingRawAbsBaseMinor = rawAvail - projPortion;
              excludedProjectExpenseMinor = assertPgBigInt(
                excludedProjectExpenseMinor + deduct,
                "excludedProjectExpenseMinor",
              );
            }
          }
        }

        if (wholeTxExcl.size > 0) {
          const byTx = new Map<string, typeof cloned>();
          for (const cand of cloned) {
            if (!isEligibleTrailingVariableCandidate(cand)) {
              continue;
            }
            const txId = cand.transactionId ?? cand.id;
            const arr = byTx.get(txId) ?? [];
            arr.push(cand);
            byTx.set(txId, arr);
          }
          for (const [txId, exclAmt] of wholeTxExcl.entries()) {
            const lines = byTx.get(txId);
            if (!lines || lines.length === 0) continue;
            const totalOwnAvail = lines.reduce(
              (acc, l) => assertPgBigInt(acc + -l.baseAmountMinor, "own avail"),
              0n,
            );
            const rawNegLines = forecastRawNegLinesByTx.get(txId);
            const totalRawAvail =
              rawNegLines && rawNegLines.length > 0
                ? rawNegLines.reduce(
                    (acc, rl) =>
                      assertPgBigInt(
                        acc + (remainingRawNegByLineId.get(rl.id) ?? 0n),
                        "raw avail",
                      ),
                    0n,
                  )
                : lines.reduce(
                    (acc, l) =>
                      assertPgBigInt(acc + l.remainingRawAbsBaseMinor, "raw avail"),
                    0n,
                  );
            if (totalOwnAvail <= 0n || totalRawAvail <= 0n) continue;
            const cappedExcl =
              exclAmt <= totalRawAvail ? exclAmt : totalRawAvail;
            const targetOwn =
              cappedExcl >= totalRawAvail
                ? totalOwnAvail
                : allocateLargestRemainder(totalOwnAvail, [
                    cappedExcl,
                    totalRawAvail - cappedExcl,
                  ])[0]!;
            if (targetOwn <= 0n) continue;
            const allocs = allocateLargestRemainder(
              targetOwn,
              lines.map((l) => -l.baseAmountMinor),
            );
            for (let i = 0; i < lines.length; i += 1) {
              lines[i]!.baseAmountMinor = assertPgBigInt(
                lines[i]!.baseAmountMinor + allocs[i]!,
                "forecast tx project deduct",
              );
            }
            excludedProjectExpenseMinor = assertPgBigInt(
              excludedProjectExpenseMinor + targetOwn,
              "excludedProjectExpenseMinor",
            );
          }
        }

        adjustedCandidates = cloned.filter((c) => c.baseAmountMinor !== 0n || c.isTransfer);
      }
    }
  }

  const withoutExcludedHistoryBasis =
    excludedProjectExpenseMinor > 0n
      ? computeVariableExpenseBaseline(valuationDate, adjustedCandidates, {
          activeSubscriptions: activeSubExclusionKeys,
          activeRecurringExpenseFlows,
          excludedTransactionIds,
          hasPriorVariableHistory,
        })
      : withProjectsHistoryBasis;

  const historyBasis = excludeTypicalProjects
    ? withoutExcludedHistoryBasis
    : withProjectsHistoryBasis;

  const variableFlows: Flow[] =
    historyBasis.monthlyVariableExpenseMinor !== null &&
    historyBasis.monthlyVariableExpenseMinor > 0n
      ? [
          {
            month: 1,
            minor: assertPgBigInt(
              -historyBasis.monthlyVariableExpenseMinor,
              "variable monthly outflow",
            ),
            recurring: true,
          },
        ]
      : [];

  const withProjectsVariableFlows: Flow[] =
    withProjectsHistoryBasis.monthlyVariableExpenseMinor !== null &&
    withProjectsHistoryBasis.monthlyVariableExpenseMinor > 0n
      ? [
          {
            month: 1,
            minor: assertPgBigInt(
              -withProjectsHistoryBasis.monthlyVariableExpenseMinor,
              "with-projects variable monthly outflow",
            ),
            recurring: true,
          },
        ]
      : [];

  // 7. Convert ephemeral what-if scenario items (strictly in memory, never saved)
  const scenarioFlows: Flow[] = scenarioItems.map((item) => {
    const rawMinor = assertPgBigInt(BigInt(item.minor), "scenario item minor");
    const ccy = item.currency
      ? normalizeCurrency(item.currency)
      : meta.baseCurrency;
    const converted = convertToBaseOrThrow(
      rawMinor,
      ccy,
      meta.baseCurrency,
      valuationDate,
      quoteByCurrency,
    );
    noteFxDay(
      converted.fxEffectiveDay,
      ccy !== meta.baseCurrency && rawMinor !== 0n,
    );
    return {
      month: item.month,
      minor: converted.baseMinor,
      recurring: item.recurring,
    };
  });

  // 7b. Optional explicit scenario-only variable-expense inflation indexing.
  //     Applied strictly in memory to the variable expense baseline ONLY,
  //     never mutating historical transactions, base series, or fixed scheduled flows.
  let normalizedInflationRate: Ratio | null = null;
  let scenarioInflationApplied = false;
  const inflationMonthlyDeltas: bigint[] = [];
  if (
    options.variableExpenseInflationRate !== undefined &&
    options.variableExpenseInflationRate !== null
  ) {
    if (!(await enabled(tx, "personal_inflation"))) {
      throw new ForbiddenError(
        "Module 'personal_inflation' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
    normalizedInflationRate = reduceSignedRatio(
      options.variableExpenseInflationRate.n,
      options.variableExpenseInflationRate.d,
    );
    const monthlyVarBase = historyBasis.monthlyVariableExpenseMinor ?? 0n;
    if (monthlyVarBase > 0n) {
      scenarioInflationApplied = true;
      for (let m = 1; m <= months; m += 1) {
        const { deltaOutflowMinor } = indexVariableExpenseForMonth(
          monthlyVarBase,
          normalizedInflationRate,
          m,
        );
        inflationMonthlyDeltas.push(deltaOutflowMinor);
        if (deltaOutflowMinor !== 0n) {
          scenarioFlows.push({
            month: m,
            minor: deltaOutflowMinor,
            recurring: false,
          });
        }
      }
    } else {
      // Still validate bounds even when baseline is empty/zero
      indexVariableExpenseForMonth(0n, normalizedInflationRate, 1);
      for (let m = 1; m <= months; m += 1) {
        inflationMonthlyDeltas.push(0n);
      }
    }
  }

  // 8. Run pure BigInt forecast() twice: base (untouched) and what-if overlay
  const allBaseFlows: readonly Flow[] = [
    ...subscriptionFlows,
    ...loanFlows,
    ...scheduledIncomeFlows,
    ...scheduledExpenseFlows,
    ...variableFlows,
  ];
  const baseSeries = forecast(openingBalanceMinor, months, allBaseFlows, []);
  const withProjectsBaseSeries = forecast(
    openingBalanceMinor,
    months,
    [
      ...subscriptionFlows,
      ...loanFlows,
      ...scheduledIncomeFlows,
      ...scheduledExpenseFlows,
      ...withProjectsVariableFlows,
    ],
    [],
  );
  const whatIfSeries = forecast(
    openingBalanceMinor,
    months,
    allBaseFlows,
    scenarioFlows,
  );

  // 9. Per-month breakdown matching baseSeries and whatIfSeries exactly
  const bucketSum = (list: readonly Flow[]): bigint[] => {
    const sums = new Array<bigint>(months).fill(0n);
    for (const f of list) {
      if (f.month > months) continue;
      if (f.recurring) {
        for (let m = f.month; m <= months; m += 1) {
          sums[m - 1] = assertPgBigInt(sums[m - 1]! + f.minor, "bucket sum");
        }
      } else {
        sums[f.month - 1] = assertPgBigInt(
          sums[f.month - 1]! + f.minor,
          "bucket sum",
        );
      }
    }
    return sums;
  };

  const subsByMonth = bucketSum(subscriptionFlows);
  const loansByMonth = bucketSum(loanFlows);
  const schedIncByMonth = bucketSum(scheduledIncomeFlows);
  const schedExpByMonth = bucketSum(scheduledExpenseFlows);
  const varExpByMonth = bucketSum(variableFlows);
  const scenByMonth = bucketSum(scenarioFlows);

  const points: ForecastMonthPointDto[] = windows.map((w, idx) => {
    const subsMinor = subsByMonth[idx]!;
    const loansMinor = loansByMonth[idx]!;
    const incMinor = schedIncByMonth[idx]!;
    const expMinor = schedExpByMonth[idx]!;
    const varMinor = varExpByMonth[idx]!;
    const baseNet = assertPgBigInt(
      subsMinor + loansMinor + incMinor + expMinor + varMinor,
      "month baseNet",
    );
    const scenDelta = scenByMonth[idx]!;
    const whatIfNet = assertPgBigInt(baseNet + scenDelta, "month whatIfNet");
    return {
      month: w.month,
      label: w.label,
      from: w.from,
      to: w.to,
      subscriptionsMinor: subsMinor.toString(10),
      loanInstallmentsMinor: loansMinor.toString(10),
      scheduledIncomeMinor: incMinor.toString(10),
      scheduledExpenseMinor: expMinor.toString(10),
      variableExpenseMinor: varMinor.toString(10),
      baseNetMinor: baseNet.toString(10),
      scenarioDeltaMinor: scenDelta.toString(10),
      whatIfNetMinor: whatIfNet.toString(10),
      baseBalanceMinor: baseSeries[idx]!.toString(10),
      whatIfBalanceMinor: whatIfSeries[idx]!.toString(10),
    };
  });

  const deltaFinalMinor = assertPgBigInt(
    whatIfSeries[months - 1]! - baseSeries[months - 1]!,
    "deltaFinalMinor",
  );

  return {
    view,
    months,
    valuationDate,
    fxEffectiveDay: earliestFxDay ?? valuationDate,
    baseCurrency: meta.baseCurrency,
    moduleEnabled,
    persisted: false,
    openingBalanceMinor: openingBalanceMinor.toString(10),
    base: baseSeries.map((v) => v.toString(10)),
    whatIf: whatIfSeries.map((v) => v.toString(10)),
    deltaFinalMinor: deltaFinalMinor.toString(10),
    historyBasis: {
      kind: historyBasis.kind,
      fullMonthsCount: historyBasis.fullMonthsCount,
      from: historyBasis.from,
      to: historyBasis.to,
      months: [...historyBasis.months],
      totalVariableExpenseMinor:
        historyBasis.totalVariableExpenseMinor.toString(10),
      monthlyVariableExpenseMinor:
        historyBasis.monthlyVariableExpenseMinor !== null
          ? historyBasis.monthlyVariableExpenseMinor.toString(10)
          : null,
      excludedTransferCount: historyBasis.excludedTransferCount,
      excludedRecurringCount: historyBasis.excludedRecurringCount,
      excludeTypicalProjects,
      excludedProjectExpenseMinor: excludedProjectExpenseMinor.toString(10),
      withProjectsMonthlyVariableExpenseMinor:
        withProjectsHistoryBasis.monthlyVariableExpenseMinor !== null
          ? withProjectsHistoryBasis.monthlyVariableExpenseMinor.toString(10)
          : null,
    },
    points,
    occurrences: occurrenceDtos,
    activeSubscriptionCount: activeSubsRes.rows.length,
    activeScheduledFlowCount: activeFlowsRes.rows.length,
    activeLoanCount,
    isComplete: unknownOpeningAccountIds.length === 0,
    missing:
      unknownOpeningAccountIds.length > 0 ? ["UNKNOWN_OPENING_BALANCE"] : [],
    unknownOpeningAccountIds,
    excludeTypicalProjects,
    withProjectsBase: withProjectsBaseSeries.map((v) => v.toString(10)),
    ...(normalizedInflationRate !== null
      ? {
          scenarioInflation: {
            applied: scenarioInflationApplied,
            annualRate: {
              n: normalizedInflationRate.n.toString(10),
              d: normalizedInflationRate.d.toString(10),
            },
            target: "variable_expense_only" as const,
            fixedFlowsIndexed: false as const,
            monthlyDeltasMinor: inflationMonthlyDeltas.map((v) =>
              v.toString(10),
            ),
          },
        }
      : {}),
  };
}

// =============================================================================
// 3. HTTP v1 Route Registration (Live FX outside DB locks!)
// =============================================================================

export async function prepareForecastFx(params: {
  readonly months: ForecastHorizon;
  readonly view: View;
  readonly asOf?: Day;
  readonly scenario?: readonly ForecastScenarioItemDto[];
  readonly recordMarketGaps: boolean;
  readonly fxOptions?: FixOptions;
  /**
   * Optional set of transaction IDs excluded from AI/MCP balance evaluation
   * (e.g. bank transactions reconciled with child allowance entries) so FX
   * quote preparation matches the exact filtered balances used by computeForecast.
   */
  readonly excludeTransactionIds?: readonly Id[];
  /**
   * Optional already-open scoped transaction (e.g. REPEATABLE READ) so quote
   * discovery and cache lookups share a single consistent MVCC snapshot.
   */
  readonly tx?: Tx;
  readonly withScope: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
}): Promise<{
  readonly asOf: Day;
  readonly quotes: Map<SupportedCurrency, Quote>;
}> {
  const runRead = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    params.tx ? fn(params.tx) : params.withScope(fn);

  const pre = await runRead(async (rtx) => {
    const meta = await getWorkspaceMeta(rtx);
    const clockNow = params.fxOptions?.now
      ? new Date(params.fxOptions.now())
      : new Date();
    const asOf = params.asOf
      ? assertIsoDay(params.asOf)
      : getTodayInTimeZone(meta.timezone, clockNow);
    const scopeIds = await visibleScopes(rtx, params.view);

    const foreignSet = new Set<SupportedCurrency>();
    if (scopeIds.length > 0) {
      // Only require FX for foreign-currency known-opening accounts with non-zero balance as of `asOf`
      const foreignAccRes = await rtx.client.query<{
        id: string;
        currency: string;
      }>(
        `SELECT id, currency
         FROM public.accounts
         WHERE archived_at IS NULL
           AND opening_state = 'known'
           AND scope_id = ANY($1::uuid[])
           AND currency <> $2::text`,
        [scopeIds, meta.baseCurrency],
      );
      for (const acc of foreignAccRes.rows) {
        const accMoney = await balance(
          rtx,
          acc.id,
          asOf,
          params.excludeTransactionIds && params.excludeTransactionIds.length > 0
            ? { excludeTransactionIds: params.excludeTransactionIds }
            : {},
        );
        if (accMoney.minor !== 0n) {
          foreignSet.add(normalizeCurrency(accMoney.currency));
        }
      }

      // Collect foreign currencies from unified deduplicated planned occurrences (scheduled_flows, subscriptions, loans, flow_occurrences)
      const windows = buildForecastMonthWindows(asOf, params.months);
      const horizonPeriod: Period = {
        from: windows[0]!.from,
        to: windows[windows.length - 1]!.to,
      };
      const scopesRes = await rtx.client.query<{
        workspace_id: string;
        id: string;
        owner_user_id: string;
        visibility: Visibility;
      }>(
        `SELECT workspace_id, id, owner_user_id, visibility
         FROM public.scopes
         WHERE id = ANY($1::uuid[])
         ORDER BY id ASC`,
        [scopeIds],
      );
      for (const sRow of scopesRes.rows) {
        const scopedDue = await loadDueWithMeta(
          rtx,
          { workspace_id: sRow.workspace_id, scope_id: sRow.id },
          horizonPeriod,
          params.excludeTransactionIds && params.excludeTransactionIds.length > 0
            ? { excludeTransactionIds: params.excludeTransactionIds }
            : {},
        );
        for (const occ of scopedDue) {
          if (occ.state === "planned" && occ.amount.minor !== 0n) {
            const ccy = normalizeCurrency(occ.amount.currency);
            if (ccy !== meta.baseCurrency) {
              foreignSet.add(ccy);
            }
          }
        }
      }
    }
    for (const sc of params.scenario ?? []) {
      if (sc.currency && BigInt(sc.minor) !== 0n) {
        const ccy = normalizeCurrency(sc.currency);
        if (ccy !== meta.baseCurrency) foreignSet.add(ccy);
      }
    }

    const fxOptions: FixOptions = params.fxOptions ?? {};
    const hasCustomProvider = Boolean(
      fxOptions.nbpProvider || fxOptions.ecbProvider || fxOptions.liveProvider,
    );
    const uncached: SupportedCurrency[] = [];

    for (const ccy of foreignSet) {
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
         WHERE scope_id = ANY($5::uuid[])
           AND to_currency = $1::text
           AND from_currency = $2::text
           AND basis = 'fixing'
           AND effective_day = $4::date
         LIMIT 1`,
        [meta.baseCurrency, ccy, `${ccy}/${meta.baseCurrency}`, asOf, scopeIds],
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

  const fxOptions: FixOptions = params.fxOptions ?? {};
  const quotes = new Map<SupportedCurrency, Quote>();

  if (pre.uncached.length > 0) {
    const shortScopedDb: MoneyTx = {
      query: (sql, queryParams) =>
        runRead((rtx) =>
          rtx.client.query(sql, queryParams as unknown[]),
        ),
    };
    const durableGapRecorder: MarketGapRecorder = async (gap) => {
      await params.withScope((gtx) => enqueueMarketGap(gtx, gap));
    };
    const noopGapRecorder: MarketGapRecorder = async () => undefined;
    const resolvedGapRecorder = params.recordMarketGaps
      ? fxOptions.gapRecorder ?? durableGapRecorder
      : noopGapRecorder;
    for (const fromCcy of pre.uncached) {
      const resolved = await fix(
        pre.asOf,
        fromCcy,
        pre.baseCurrency,
        "ledger",
        {
          country: pre.country,
          ...fxOptions,
          db: params.tx ? shortScopedDb : (fxOptions.db ?? shortScopedDb),
          gapRecorder: resolvedGapRecorder,
        },
      );
      quotes.set(fromCcy, resolved);
    }
  }

  return { asOf: pre.asOf, quotes };
}

function parseHorizonParam(raw: GetForecastQueryDto["months"]): ForecastHorizon {
  if (raw === undefined) return 3;
  const n = Number.parseInt(raw, 10);
  if (isForecastHorizon(n)) return n;
  throw new ValidationError(
    `Invalid forecast horizon "${String(raw)}": expected 1, 3, 6, or 12`,
    { code: "INVALID_FORECAST_HORIZON" },
  );
}

export function registerForecastRoutes(
  app: FastifyInstance,
  options: RegisterForecastRoutesOptions = {},
): void {
  // 1. Read-only base forecast (GET /api/v1/forecast, gated on subscriptions_cards)
  registerV1Route(app, {
    method: "GET",
    path: "/forecast",
    scope: "read:reports",
    moduleKey: "subscriptions_cards",
    idempotent: false,
    summary:
      "Compute a strictly read-only 1/3/6/12-month balance forecast combining visible opening balances, deduplicated scheduled flows, subscriptions, loan installments, and 3-full-month average variable expenses",
    tags: ["forecast", "analytics"],
    querySchema: GetForecastQuerySchema,
    responseSchema: ForecastResponseSchema,
    prepare: async ({ query, withScope: runScoped }) =>
      prepareForecastFx({
        months: parseHorizonParam(query.months),
        view: parseViewParam(query.view, "all"),
        ...(query.asOf ? { asOf: query.asOf } : {}),
        recordMarketGaps: true,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ query, prepared, withScope: runScoped }) => {
      const months = parseHorizonParam(query.months);
      const view = parseViewParam(query.view, "all");
      const lookbackDays = options.fxOptions?.lookbackDays;
      const body = await runScoped((tx) =>
        computeForecast(tx, {
          months,
          view,
          asOf: prepared.asOf,
          excludeTypicalProjects: query.excludeTypicalProjects !== "false",
          quotes: prepared.quotes,
          ...(lookbackDays !== undefined ? { lookbackDays } : {}),
        }),
      );
      return { statusCode: 200, body };
    },
  });

  // 2. Strictly read-only what-if simulation (POST /api/v1/forecast/simulate, ZERO DB writes, gated on subscriptions_cards!)
  registerV1Route(app, {
    method: "POST",
    path: "/forecast/simulate",
    scope: "read:reports",
    moduleKey: "subscriptions_cards",
    idempotent: false,
    summary:
      "Run a strictly read-only what-if balance simulation against the live forecast without writing any scenario entries to the ledger or database",
    tags: ["forecast", "analytics"],
    bodySchema: SimulateForecastBodySchema,
    responseSchema: ForecastResponseSchema,
    prepare: async ({ body, withScope: runScoped }) =>
      prepareForecastFx({
        months: body.months ?? 3,
        view: parseViewParam(body.view, "all"),
        ...(body.asOf ? { asOf: body.asOf } : {}),
        ...(body.scenario ? { scenario: body.scenario } : {}),
        recordMarketGaps: false,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ body, prepared, withScope: runScoped }) => {
      const months: ForecastHorizon = body.months ?? 3;
      const view = parseViewParam(body.view, "all");
      const lookbackDays = options.fxOptions?.lookbackDays;
      const variableExpenseInflationRate =
        body.variableExpenseInflationRate !== undefined &&
        body.variableExpenseInflationRate !== null
          ? {
              n: BigInt(body.variableExpenseInflationRate.n),
              d: BigInt(body.variableExpenseInflationRate.d),
            }
          : null;
      const response = await runScoped((tx) =>
        computeForecast(tx, {
          months,
          view,
          asOf: prepared.asOf,
          excludeTypicalProjects: body.excludeTypicalProjects ?? true,
          scenario: body.scenario ?? [],
          ...(variableExpenseInflationRate !== null
            ? { variableExpenseInflationRate }
            : {}),
          quotes: prepared.quotes,
          ...(lookbackDays !== undefined ? { lookbackDays } : {}),
        }),
      );
      return { statusCode: 200, body: response };
    },
  });

  // 3. List visible scheduled flows (readable even when module is disabled)
  registerV1Route(app, {
    method: "GET",
    path: "/scheduled-flows",
    scope: "read:accounts",
    idempotent: false,
    summary:
      "List visible scheduled recurring inflows and planned one-off events in the active scope view",
    tags: ["forecast"],
    querySchema: ListScheduledFlowsQuerySchema,
    responseSchema: ListScheduledFlowsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped((tx) => listScheduledFlows(tx, query));
      return { statusCode: 200, body };
    },
  });

  // 4. Create scheduled flow (gated on subscriptions_cards)
  registerV1Route(app, {
    method: "POST",
    path: "/scheduled-flows",
    scope: "write:accounts",
    moduleKey: "subscriptions_cards",
    summary:
      "Create a scheduled recurring inflow or planned event for cashflow forecasting",
    tags: ["forecast"],
    bodySchema: CreateScheduledFlowBodySchema,
    responseSchema: ScheduledFlowResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      if (
        body.assetId !== undefined &&
        body.assetId !== null &&
        typeof request.headers.authorization === "string" &&
        request.headers.authorization.trim().length > 0
      ) {
        throw new ForbiddenError(
          "Modifying asset links on scheduled flows requires an interactive browser session",
          { code: "SESSION_REQUIRED" },
        );
      }
      const meta = getRequestAuditMeta(request);
      const scheduledFlow = await createScheduledFlow(tx!, ctx, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return { statusCode: 201, body: { scheduledFlow } };
    },
  });

  // 5. Update scheduled flow (gated on subscriptions_cards)
  registerV1Route(app, {
    method: "PATCH",
    path: "/scheduled-flows/:id",
    scope: "write:accounts",
    moduleKey: "subscriptions_cards",
    summary:
      "Update a scheduled flow's amount, cadence, dates, status, or same-scope account link",
    tags: ["forecast"],
    paramsSchema: ScheduledFlowIdParamsSchema,
    bodySchema: UpdateScheduledFlowBodySchema,
    responseSchema: ScheduledFlowResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      if (
        body.assetId !== undefined &&
        typeof request.headers.authorization === "string" &&
        request.headers.authorization.trim().length > 0
      ) {
        throw new ForbiddenError(
          "Modifying asset links on scheduled flows requires an interactive browser session",
          { code: "SESSION_REQUIRED" },
        );
      }
      const meta = getRequestAuditMeta(request);
      const scheduledFlow = await updateScheduledFlow(tx!, params.id, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return { statusCode: 200, body: { scheduledFlow } };
    },
  });

  // 6. Delete scheduled flow (gated on subscriptions_cards)
  registerV1Route(app, {
    method: "DELETE",
    path: "/scheduled-flows/:id",
    scope: "write:accounts",
    moduleKey: "subscriptions_cards",
    summary: "Delete a scheduled flow in the active scope",
    tags: ["forecast"],
    paramsSchema: ScheduledFlowIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, params, tx }) => {
      const meta = getRequestAuditMeta(request);
      await deleteScheduledFlow(tx!, params.id, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return { statusCode: 204 };
    },
  });
}
