import {
  AccrueSubscriptionSplitBodySchema,
  type AccrueSubscriptionSplitResponseDto,
  AccrueSubscriptionSplitResponseSchema,
  DeleteSubscriptionSplitQuerySchema,
  type ListSubscriptionSplitsQueryDto,
  ListSubscriptionSplitsQuerySchema,
  type ListSubscriptionSplitsResponseDto,
  ListSubscriptionSplitsResponseSchema,
  NoContentResponseSchema,
  type PersonalLoanDto,
  type PersonalLoanReminderItemDto,
  type PersonalLoanRemindersQueryDto,
  PersonalLoanRemindersQuerySchema,
  type PersonalLoanRemindersResponseDto,
  PersonalLoanRemindersResponseSchema,
  SubscriptionIdParamsSchema,
  type SubscriptionSplitAccrualDto,
  type SubscriptionSplitAccrualItemDto,
  type SubscriptionSplitDto,
  type SubscriptionSplitParticipantDto,
  SubscriptionSplitResponseSchema,
  type UpsertSubscriptionSplitBodyDto,
  UpsertSubscriptionSplitBodySchema,
} from "@tresorium/contracts";
import {
  advanceAnchoredDate,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  buildPersonalLoanReminderMessage,
  buildReminderLinks,
  ConflictError,
  computeSubscriptionPeriodKey,
  computeSubscriptionSplitDueOn,
  computeSubscriptionSplitShares,
  type Ctx,
  type Day,
  diffCalendarDays,
  enabled,
  type EntitlementProvider,
  ForbiddenError,
  type Id,
  type Instant,
  isRole,
  isUuid,
  NotFoundError,
  normalizeCurrency,
  type PersonalLoanKind,
  type Role,
  type Scope,
  type SubscriptionCadence,
  type SubscriptionSplitMode,
  type SubscriptionSplitTriggerSource,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type Tx, withScope } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { getTodayInTimeZone } from "./accounts.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { createPersonalLoans } from "./personalLoans.js";
import { getGrantPauseReason } from "./entitlements.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

const MS_PER_DAY = 86_400_000;
const DEFAULT_REMINDER_WINDOW_DAYS = 3;
const MAX_RECENT_ACCRUALS = 12;
const DEFAULT_WORKER_MAX_PAGES = 50;
const MAX_PERIODS_PER_SPLIT_PER_RUN = 12;

export interface SubscriptionSplitAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface RegisterSubscriptionSplitRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

export interface AccrueSubscriptionSplitInput {
  readonly periodKey?: Day;
  readonly periodDate?: Day;
  readonly occurredOn?: Day;
  readonly triggerSource?: SubscriptionSplitTriggerSource;
}

export interface SubscriptionSplitWorkerCursor {
  readonly dueOn: Day;
  readonly splitId: Id;
}

export interface RunDueSubscriptionSplitAccrualsOptions {
  readonly limit?: number;
  readonly maxPages?: number;
  readonly maxPeriodsPerSplit?: number;
  readonly startAfter?: SubscriptionSplitWorkerCursor | null;
  readonly entitlementProvider?: EntitlementProvider;
  readonly now?: () => Instant;
  readonly auditOptions?: SubscriptionSplitAuditOptions;
  readonly logger?: { warn?: (obj: unknown, msg?: string) => void };
}

export interface RunDueSubscriptionSplitAccrualsResult {
  readonly scanned: number;
  readonly accrued: number;
  readonly skipped: number;
  readonly nextCursor: SubscriptionSplitWorkerCursor | null;
}

let lastWorkerCarryoverCursor: SubscriptionSplitWorkerCursor | null = null;

export function resetSubscriptionSplitWorkerCursor(): void {
  lastWorkerCarryoverCursor = null;
}

interface SubscriptionRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly payee: string;
  readonly label: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly cadence: SubscriptionCadence;
  readonly anchor_day: number;
  readonly anchor_month: number | null;
  readonly next_due_on: string;
  readonly status: string;
}

interface SplitRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly subscription_id: Id;
  readonly split_mode: SubscriptionSplitMode;
  readonly owner_included: boolean;
  readonly owner_share_weight: number | null;
  readonly due_offset_days: number;
  readonly auto_accrue: boolean;
  readonly enabled: boolean;
  readonly next_accrual_on: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface SplitParticipantJoinedRow {
  readonly id: Id;
  readonly split_id: Id;
  readonly party_id: Id;
  readonly party_alias: string;
  readonly exact_minor: string | null;
  readonly share_weight: number | null;
  readonly sort_order: number;
}

interface SplitAccrualRow {
  readonly id: Id;
  readonly subscription_id: Id;
  readonly split_id: Id;
  readonly period_key: string;
  readonly occurred_on: string;
  readonly due_on: string;
  readonly total_minor: string;
  readonly own_minor: string;
  readonly currency: string;
  readonly trigger_source: SubscriptionSplitTriggerSource;
  readonly created_at: Date | string;
}

interface SplitAccrualItemJoinedRow {
  readonly accrual_id: Id;
  readonly personal_loan_id: Id;
  readonly party_id: Id;
  readonly party_alias: string;
  readonly principal_minor: string;
}

interface PersonalLoanJoinedRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly party_id: Id;
  readonly party_alias: string;
  readonly kind: PersonalLoanKind;
  readonly principal_minor: string;
  readonly currency: string;
  readonly due_on: string | null;
  readonly transaction_id: Id | null;
  readonly split_id: Id | null;
  readonly own_minor: string;
  readonly occurred_on: string;
  readonly note: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface DueSplitDiscoveryRow {
  readonly subscription_id: Id;
  readonly split_id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly due_on: Date | string;
  readonly actor_user_id: Id;
  readonly actor_role: string;
  readonly actor_epoch: string;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function toIsoDay(value: Date | string): Day {
  if (value instanceof Date) {
    return assertIsoDay(value.toISOString().slice(0, 10));
  }
  return assertIsoDay(String(value).slice(0, 10));
}

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  return toIsoDay(value);
}

function addCalendarDays(day: Day, offsetDays: number): Day {
  const validDay = assertIsoDay(day);
  const year = Number.parseInt(validDay.slice(0, 4), 10);
  const month = Number.parseInt(validDay.slice(5, 7), 10);
  const dom = Number.parseInt(validDay.slice(8, 10), 10);
  const dt = new Date(Date.UTC(year, month - 1, dom) + offsetDays * MS_PER_DAY);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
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

function scheduleSplitAudit(
  tx: Tx,
  options: SubscriptionSplitAuditOptions,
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
      // Post-commit audit logging must never break committed mutations
    }
  });
}

async function assertSubscriptionSplitsModulesEnabled(tx: Tx): Promise<void> {
  const subsEnabled = await enabled(tx, "subscriptions_cards");
  if (!subsEnabled) {
    throw new ForbiddenError(
      "Module 'subscriptions_cards' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
  const loansEnabled = await enabled(tx, "personal_loans");
  if (!loansEnabled) {
    throw new ForbiddenError(
      "Module 'personal_loans' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
}

function assertWriterCtx(ctx: Ctx): void {
  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(
      "Viewer role cannot modify or accrue subscription splits",
      { code: "FORBIDDEN_ROLE" },
    );
  }
}

async function readWriterCallerFromTx(tx: Tx): Promise<{
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}> {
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
  if (row.role !== "owner" && row.role !== "member") {
    throw new ForbiddenError(
      "Viewer role cannot modify or accrue subscription splits",
      { code: "FORBIDDEN_ROLE" },
    );
  }
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    role: row.role,
  };
}

function mapPersonalLoanDto(row: PersonalLoanJoinedRow): PersonalLoanDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    partyId: row.party_id,
    partyAlias: row.party_alias,
    kind: row.kind,
    principalMinor: BigInt(row.principal_minor).toString(10),
    currency: normalizeCurrency(row.currency),
    dueOn: toIsoDayOrNull(row.due_on),
    transactionId: row.transaction_id,
    splitId: row.split_id,
    ownMinor: BigInt(row.own_minor).toString(10),
    occurredOn: toIsoDay(row.occurred_on),
    note: row.note,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function buildAccrualDto(
  row: SplitAccrualRow,
  items: readonly SplitAccrualItemJoinedRow[],
): SubscriptionSplitAccrualDto {
  return {
    id: row.id,
    subscriptionId: row.subscription_id,
    splitId: row.split_id,
    periodKey: toIsoDay(row.period_key),
    occurredOn: toIsoDay(row.occurred_on),
    dueOn: toIsoDay(row.due_on),
    totalMinor: BigInt(row.total_minor).toString(10),
    ownMinor: BigInt(row.own_minor).toString(10),
    currency: normalizeCurrency(row.currency),
    triggerSource: row.trigger_source,
    createdAt: toIsoInstant(row.created_at),
    items: items.map(
      (item): SubscriptionSplitAccrualItemDto => ({
        personalLoanId: item.personal_loan_id,
        partyId: item.party_id,
        partyAlias: item.party_alias,
        principalMinor: BigInt(item.principal_minor).toString(10),
      }),
    ),
  };
}

function buildSubscriptionSplitDto(
  sub: Pick<SubscriptionRow, "amount_minor" | "currency">,
  split: SplitRow,
  participants: readonly SplitParticipantJoinedRow[],
  recentAccruals: readonly SubscriptionSplitAccrualDto[],
): SubscriptionSplitDto {
  const totalMinor = assertPgBigInt(
    BigInt(sub.amount_minor),
    "subscriptions.amount_minor",
  );
  const currency = normalizeCurrency(sub.currency);

  let ownMinor = 0n;
  let receivableMinor = 0n;
  const shareByPartyId = new Map<Id, bigint>();

  if (participants.length > 0) {
    try {
      const computed = computeSubscriptionSplitShares({
        totalMinor,
        splitMode: split.split_mode,
        ownerIncluded: split.owner_included,
        ownerShareWeight:
          split.split_mode === "shares" && split.owner_included
            ? split.owner_share_weight
            : null,
        participants: participants.map((p) => ({
          partyId: p.party_id,
          partyAlias: p.party_alias,
          exactMinor: p.exact_minor !== null ? BigInt(p.exact_minor) : null,
          shareWeight: p.share_weight,
        })),
      });
      ownMinor = computed.ownMinor;
      receivableMinor = computed.receivableMinor;
      for (const share of computed.shares) {
        shareByPartyId.set(share.partyId, share.amountMinor);
      }
    } catch {
      // If the subscription amount was edited below an existing exact split sum,
      // expose stored exact shares cleanly on GET so the user can edit/fix the rule.
      let sum = 0n;
      for (const p of participants) {
        const share = p.exact_minor !== null ? BigInt(p.exact_minor) : 0n;
        shareByPartyId.set(p.party_id, share);
        sum += share;
      }
      receivableMinor = sum;
      ownMinor = totalMinor > sum ? totalMinor - sum : 0n;
    }
  }

  return {
    id: split.id,
    workspaceId: split.workspace_id,
    scopeId: split.scope_id,
    ownerUserId: split.owner_user_id,
    visibility: split.visibility,
    subscriptionId: split.subscription_id,
    splitMode: split.split_mode,
    ownerIncluded: split.owner_included,
    ownerShareWeight:
      split.owner_share_weight !== null && split.owner_share_weight !== undefined
        ? Number(split.owner_share_weight)
        : null,
    dueOffsetDays: Number(split.due_offset_days),
    autoAccrue: split.auto_accrue,
    enabled: split.enabled,
    totalMinor: totalMinor.toString(10),
    ownMinor: ownMinor.toString(10),
    receivableMinor: receivableMinor.toString(10),
    currency,
    participants: participants.map(
      (p): SubscriptionSplitParticipantDto => ({
        id: p.id,
        partyId: p.party_id,
        partyAlias: p.party_alias,
        exactMinor:
          p.exact_minor !== null ? BigInt(p.exact_minor).toString(10) : null,
        shareWeight:
          p.share_weight !== null && p.share_weight !== undefined
            ? Number(p.share_weight)
            : null,
        computedShareMinor: (shareByPartyId.get(p.party_id) ?? 0n).toString(10),
        sortOrder: Number(p.sort_order),
      }),
    ),
    recentAccruals: [...recentAccruals],
    createdAt: toIsoInstant(split.created_at),
    updatedAt: toIsoInstant(split.updated_at),
    revision: BigInt(split.revision).toString(10),
  };
}

async function loadAccrualItemsByAccrualIds(
  tx: Tx,
  scopeIds: readonly Id[],
  accrualIds: readonly Id[],
): Promise<Map<Id, SplitAccrualItemJoinedRow[]>> {
  const byAccrual = new Map<Id, SplitAccrualItemJoinedRow[]>();
  if (scopeIds.length === 0 || accrualIds.length === 0) {
    return byAccrual;
  }

  const itemsRes = await tx.client.query<SplitAccrualItemJoinedRow>(
    `SELECT
       ai.accrual_id,
       ai.personal_loan_id,
       pl.party_id,
       lp.alias AS party_alias,
       pl.principal_minor::text AS principal_minor
     FROM public.subscription_split_accrual_items AS ai
     JOIN public.personal_loans AS pl
       ON pl.workspace_id = ai.workspace_id
      AND pl.scope_id = ai.scope_id
      AND pl.id = ai.personal_loan_id
     JOIN public.local_parties AS lp
       ON lp.workspace_id = pl.workspace_id
      AND lp.scope_id = pl.scope_id
      AND lp.id = pl.party_id
     WHERE ai.scope_id = ANY($1::uuid[])
       AND ai.accrual_id = ANY($2::uuid[])
     ORDER BY ai.created_at ASC, ai.id ASC`,
    [scopeIds, accrualIds],
  );

  for (const row of itemsRes.rows) {
    let list = byAccrual.get(row.accrual_id);
    if (!list) {
      list = [];
      byAccrual.set(row.accrual_id, list);
    }
    list.push(row);
  }
  return byAccrual;
}

async function loadSubscriptionSplitDtoByRow(
  tx: Tx,
  sub: SubscriptionRow,
  split: SplitRow,
): Promise<SubscriptionSplitDto | null> {
  const participantsRes = await tx.client.query<SplitParticipantJoinedRow>(
    `SELECT
       p.id,
       p.split_id,
       p.party_id,
       lp.alias AS party_alias,
       p.exact_minor::text AS exact_minor,
       p.share_weight,
       p.sort_order
     FROM public.subscription_split_participants AS p
     JOIN public.local_parties AS lp
       ON lp.workspace_id = p.workspace_id
      AND lp.scope_id = p.scope_id
      AND lp.id = p.party_id
     WHERE p.workspace_id = $1::uuid
       AND p.scope_id = $2::uuid
       AND p.split_id = $3::uuid
     ORDER BY p.sort_order ASC, p.id ASC`,
    [split.workspace_id, split.scope_id, split.id],
  );

  // Soft-deleted split (preserved only because historical accruals exist via ON DELETE RESTRICT)
  if (participantsRes.rows.length === 0) {
    return null;
  }

  const accrualsRes = await tx.client.query<SplitAccrualRow>(
    `SELECT
       id,
       subscription_id,
       split_id,
       period_key,
       occurred_on::text AS occurred_on,
       due_on::text AS due_on,
       total_minor::text AS total_minor,
       own_minor::text AS own_minor,
       currency,
       trigger_source,
       created_at
     FROM public.subscription_split_accruals
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND subscription_id = $3::uuid
     ORDER BY occurred_on DESC, created_at DESC, id DESC
     LIMIT $4::integer`,
    [split.workspace_id, split.scope_id, split.subscription_id, MAX_RECENT_ACCRUALS],
  );

  const accrualIds = accrualsRes.rows.map((a) => a.id);
  const itemsByAccrual = await loadAccrualItemsByAccrualIds(
    tx,
    [split.scope_id],
    accrualIds,
  );
  const recentAccruals = accrualsRes.rows.map((a) =>
    buildAccrualDto(a, itemsByAccrual.get(a.id) ?? []),
  );

  return buildSubscriptionSplitDto(
    sub,
    split,
    participantsRes.rows,
    recentAccruals,
  );
}

async function resolveOrCreateLocalPartyInScope(
  tx: Tx,
  scope: Scope,
  input: { readonly partyId?: Id; readonly partyAlias?: string },
): Promise<{ readonly id: Id; readonly alias: string }> {
  if (input.partyId) {
    if (!isUuid(input.partyId)) {
      throw new NotFoundError("Local party not found in active scope", {
        code: "LOCAL_PARTY_NOT_FOUND",
      });
    }
    const existingRes = await tx.client.query<{
      id: Id;
      scope_id: Id;
      alias: string;
    }>(
      `SELECT id, scope_id, alias
       FROM public.local_parties
       WHERE workspace_id = $1::uuid
         AND id = $2::uuid
       LIMIT 1`,
      [scope.workspace_id, input.partyId],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundError("Local party not found in active scope", {
        code: "LOCAL_PARTY_NOT_FOUND",
      });
    }
    if (existing.scope_id !== scope.scope_id) {
      throw new ValidationError(
        "Local party must belong to the same scope as the subscription",
        { code: "SCOPE_MISMATCH" },
      );
    }
    return { id: existing.id, alias: existing.alias };
  }

  const trimmedAlias = (input.partyAlias ?? "").trim();
  if (trimmedAlias.length === 0 || trimmedAlias.length > 120) {
    throw new ValidationError("Local party alias must be 1..120 characters", {
      code: "INVALID_LOCAL_PARTY_ALIAS",
    });
  }
  assertNoCardSecretsInText(trimmedAlias, "partyAlias");

  const insertRes = await tx.client.query<{ id: Id; alias: string }>(
    `INSERT INTO public.local_parties (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       alias,
       note
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, NULL)
     ON CONFLICT (workspace_id, scope_id, lower(btrim(alias))) DO NOTHING
     RETURNING id, alias`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      trimmedAlias,
    ],
  );
  if (insertRes.rows[0]) {
    return insertRes.rows[0];
  }

  const lookupRes = await tx.client.query<{ id: Id; alias: string }>(
    `SELECT id, alias
     FROM public.local_parties
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND lower(btrim(alias)) = lower(btrim($3::text))
     LIMIT 1`,
    [scope.workspace_id, scope.scope_id, trimmedAlias],
  );
  if (lookupRes.rows[0]) {
    return lookupRes.rows[0];
  }

  throw new NotFoundError("Local party not found after concurrent creation", {
    code: "LOCAL_PARTY_NOT_FOUND",
  });
}

// =============================================================================
// 1. Subscription Split CRUD
// =============================================================================

export async function listSubscriptionSplits(
  tx: Tx,
  query: ListSubscriptionSplitsQueryDto = {},
): Promise<ListSubscriptionSplitsResponseDto> {
  const view: View = parseViewParam(query.view, "all");
  const scopeIds = await visibleScopes(tx, view);
  if (scopeIds.length === 0) {
    return { view, splits: [] };
  }

  const splitsRes = await tx.client.query<
    SplitRow & {
      sub_amount_minor: string;
      sub_currency: string;
    }
  >(
    `SELECT
       sp.id,
       sp.workspace_id,
       sp.scope_id,
       sp.owner_user_id,
       sp.visibility,
       sp.subscription_id,
       sp.split_mode,
       sp.owner_included,
       sp.owner_share_weight,
       sp.due_offset_days,
       sp.auto_accrue,
       sp.enabled,
       sp.next_accrual_on::text AS next_accrual_on,
       sp.created_at,
       sp.updated_at,
       sp.revision::text AS revision,
       s.amount_minor::text AS sub_amount_minor,
       s.currency AS sub_currency
     FROM public.subscription_splits AS sp
     JOIN public.subscriptions AS s
       ON s.workspace_id = sp.workspace_id
      AND s.scope_id = sp.scope_id
      AND s.owner_user_id = sp.owner_user_id
      AND s.visibility = sp.visibility
      AND s.id = sp.subscription_id
     WHERE sp.scope_id = ANY($1::uuid[])
       AND EXISTS (
         SELECT 1
         FROM public.subscription_split_participants AS p
         WHERE p.workspace_id = sp.workspace_id
           AND p.scope_id = sp.scope_id
           AND p.split_id = sp.id
       )
     ORDER BY sp.created_at DESC, sp.id ASC`,
    [scopeIds],
  );

  if (splitsRes.rows.length === 0) {
    return { view, splits: [] };
  }

  const splitIds = splitsRes.rows.map((r) => r.id);
  const subIds = splitsRes.rows.map((r) => r.subscription_id);

  const participantsRes = await tx.client.query<SplitParticipantJoinedRow>(
    `SELECT
       p.id,
       p.split_id,
       p.party_id,
       lp.alias AS party_alias,
       p.exact_minor::text AS exact_minor,
       p.share_weight,
       p.sort_order
     FROM public.subscription_split_participants AS p
     JOIN public.local_parties AS lp
       ON lp.workspace_id = p.workspace_id
      AND lp.scope_id = p.scope_id
      AND lp.id = p.party_id
     WHERE p.scope_id = ANY($1::uuid[])
       AND p.split_id = ANY($2::uuid[])
     ORDER BY p.sort_order ASC, p.id ASC`,
    [scopeIds, splitIds],
  );

  const participantsBySplit = new Map<Id, SplitParticipantJoinedRow[]>();
  for (const p of participantsRes.rows) {
    let list = participantsBySplit.get(p.split_id);
    if (!list) {
      list = [];
      participantsBySplit.set(p.split_id, list);
    }
    list.push(p);
  }

  const accrualsRes = await tx.client.query<SplitAccrualRow>(
    `SELECT
       id,
       subscription_id,
       split_id,
       period_key,
       occurred_on::text AS occurred_on,
       due_on::text AS due_on,
       total_minor::text AS total_minor,
       own_minor::text AS own_minor,
       currency,
       trigger_source,
       created_at
     FROM (
       SELECT
         a.*,
         ROW_NUMBER() OVER (
           PARTITION BY a.subscription_id
           ORDER BY a.occurred_on DESC, a.created_at DESC, a.id DESC
         ) AS rn
       FROM public.subscription_split_accruals AS a
       WHERE a.scope_id = ANY($1::uuid[])
         AND a.subscription_id = ANY($2::uuid[])
     ) ranked
     WHERE rn <= $3::integer
     ORDER BY occurred_on DESC, created_at DESC, id DESC`,
    [scopeIds, subIds, MAX_RECENT_ACCRUALS],
  );

  const itemsByAccrual = await loadAccrualItemsByAccrualIds(
    tx,
    scopeIds,
    accrualsRes.rows.map((a) => a.id),
  );
  const accrualsBySub = new Map<Id, SubscriptionSplitAccrualDto[]>();
  for (const a of accrualsRes.rows) {
    let list = accrualsBySub.get(a.subscription_id);
    if (!list) {
      list = [];
      accrualsBySub.set(a.subscription_id, list);
    }
    list.push(buildAccrualDto(a, itemsByAccrual.get(a.id) ?? []));
  }

  const splits: SubscriptionSplitDto[] = [];
  for (const row of splitsRes.rows) {
    const participants = participantsBySplit.get(row.id) ?? [];
    if (participants.length === 0) continue;
    splits.push(
      buildSubscriptionSplitDto(
        { amount_minor: row.sub_amount_minor, currency: row.sub_currency },
        row,
        participants,
        accrualsBySub.get(row.subscription_id) ?? [],
      ),
    );
  }

  return { view, splits };
}

export async function getSubscriptionSplit(
  tx: Tx,
  subscriptionId: Id,
): Promise<SubscriptionSplitDto | null> {
  if (!isUuid(subscriptionId)) {
    throw new ValidationError("Invalid subscription id: expected UUID", {
      code: "INVALID_UUID",
    });
  }

  const subRes = await tx.client.query<SubscriptionRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       payee, label, amount_minor::text AS amount_minor, currency,
       cadence, anchor_day, anchor_month,
       next_due_on::text AS next_due_on, status
     FROM public.subscriptions
     WHERE id = $1::uuid
     LIMIT 1`,
    [subscriptionId],
  );
  const sub = subRes.rows[0];
  if (!sub) {
    throw new NotFoundError("Subscription not found in active scope", {
      code: "SUBSCRIPTION_NOT_FOUND",
    });
  }

  const splitRes = await tx.client.query<SplitRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       subscription_id, split_mode, owner_included, owner_share_weight,
       due_offset_days, auto_accrue, enabled,
       next_accrual_on::text AS next_accrual_on,
       created_at, updated_at,
       revision::text AS revision
     FROM public.subscription_splits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND subscription_id = $3::uuid
     LIMIT 1`,
    [sub.workspace_id, sub.scope_id, sub.id],
  );
  const split = splitRes.rows[0];
  if (!split) {
    return null;
  }

  return await loadSubscriptionSplitDtoByRow(tx, sub, split);
}

export async function upsertSubscriptionSplit(
  tx: Tx,
  ctx: Ctx,
  subscriptionId: Id,
  input: UpsertSubscriptionSplitBodyDto,
  auditOptions: SubscriptionSplitAuditOptions = {},
): Promise<SubscriptionSplitDto> {
  assertWriterCtx(ctx);
  if (!isUuid(subscriptionId)) {
    throw new ValidationError("Invalid subscription id: expected UUID", {
      code: "INVALID_UUID",
    });
  }

  // Lock parent subscription FOR UPDATE first
  const subRes = await tx.client.query<SubscriptionRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       payee, label, amount_minor::text AS amount_minor, currency,
       cadence, anchor_day, anchor_month,
       next_due_on::text AS next_due_on, status
     FROM public.subscriptions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [subscriptionId],
  );
  const sub = subRes.rows[0];
  if (!sub) {
    throw new NotFoundError("Subscription not found in active scope", {
      code: "SUBSCRIPTION_NOT_FOUND",
    });
  }
  if (sub.visibility === "private" && sub.owner_user_id !== ctx.user_id) {
    throw new NotFoundError("Subscription not found in writable scope", {
      code: "SUBSCRIPTION_NOT_FOUND",
    });
  }

  const scope: Scope = {
    workspace_id: sub.workspace_id,
    scope_id: sub.scope_id,
    owner_user_id: sub.owner_user_id,
    visibility: sub.visibility,
  };

  // Resolve inline partyAliases in deterministic alphabetical order to prevent unique-index lock deadlocks
  const sortedAliasEntries = new Map<string, string>();
  for (const p of input.participants) {
    if (!p.partyId && p.partyAlias) {
      const trimmed = p.partyAlias.trim();
      const key = trimmed.toLowerCase();
      if (key.length > 0 && !sortedAliasEntries.has(key)) {
        sortedAliasEntries.set(key, trimmed);
      }
    }
  }
  const resolvedByAliasKey = new Map<string, { readonly id: Id; readonly alias: string }>();
  for (const key of [...sortedAliasEntries.keys()].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const party = await resolveOrCreateLocalPartyInScope(tx, scope, {
      partyAlias: sortedAliasEntries.get(key)!,
    });
    resolvedByAliasKey.set(key, party);
  }

  const seenPartyIds = new Set<Id>();
  const resolvedParticipants: Array<{
    readonly partyId: Id;
    readonly partyAlias: string;
    readonly exactMinor: bigint | null;
    readonly shareWeight: number | null;
    readonly sortOrder: number;
  }> = [];

  for (let i = 0; i < input.participants.length; i += 1) {
    const p = input.participants[i]!;
    const aliasKey =
      !p.partyId && p.partyAlias ? p.partyAlias.trim().toLowerCase() : null;
    const party =
      aliasKey !== null && resolvedByAliasKey.has(aliasKey)
        ? resolvedByAliasKey.get(aliasKey)!
        : await resolveOrCreateLocalPartyInScope(tx, scope, {
            ...(p.partyId ? { partyId: p.partyId } : {}),
            ...(p.partyAlias ? { partyAlias: p.partyAlias } : {}),
          });

    if (seenPartyIds.has(party.id)) {
      throw new ValidationError(
        `Duplicate participant "${party.alias}" in subscription split`,
        { code: "DUPLICATE_SPLIT_PARTICIPANT" },
      );
    }
    seenPartyIds.add(party.id);

    resolvedParticipants.push({
      partyId: party.id,
      partyAlias: party.alias,
      exactMinor:
        input.splitMode === "exact" && p.exactMinor !== undefined
          ? assertPgBigInt(BigInt(p.exactMinor), `participants[${i}].exactMinor`)
          : null,
      shareWeight:
        input.splitMode === "shares" && p.shareWeight !== undefined
          ? p.shareWeight
          : null,
      sortOrder: i,
    });
  }

  const ownerIncluded = Boolean(input.ownerIncluded);
  const ownerShareWeight =
    input.splitMode === "shares" && ownerIncluded
      ? (input.ownerShareWeight ?? null)
      : null;

  // Validate exact BigInt split math against subscription.amount_minor before persisting
  const totalMinor = assertPgBigInt(
    BigInt(sub.amount_minor),
    "subscriptions.amount_minor",
  );
  const computed = computeSubscriptionSplitShares({
    totalMinor,
    splitMode: input.splitMode,
    ownerIncluded,
    ownerShareWeight,
    participants: resolvedParticipants.map((p) => ({
      partyId: p.partyId,
      partyAlias: p.partyAlias,
      exactMinor: p.exactMinor,
      shareWeight: p.shareWeight,
    })),
  });
  if (computed.shares.some((s) => s.amountMinor <= 0n)) {
    throw new ValidationError(
      "Subscription amount is too small to allocate a positive share to every participant",
      { code: "SPLIT_SHARE_ZERO" },
    );
  }

  const existingRes = await tx.client.query<SplitRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       subscription_id, split_mode, owner_included, owner_share_weight,
       due_offset_days, auto_accrue, enabled,
       next_accrual_on::text AS next_accrual_on,
       created_at, updated_at,
       revision::text AS revision
     FROM public.subscription_splits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND subscription_id = $3::uuid
     FOR UPDATE`,
    [scope.workspace_id, scope.scope_id, sub.id],
  );

  const subNextDueOn = toIsoDay(sub.next_due_on);
  const nextAccrualOn = await computeEarliestUnaccruedPeriod(
    tx,
    scope,
    sub,
    subNextDueOn,
  );
  let splitRow: SplitRow;
  if (existingRes.rows[0]) {
    const existing = existingRes.rows[0];
    const existingPartsCountRes = await tx.client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM public.subscription_split_participants
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND split_id = $3::uuid`,
      [scope.workspace_id, scope.scope_id, existing.id],
    );
    const hasExistingParticipants =
      Number(existingPartsCountRes.rows[0]?.cnt ?? "0") > 0;
    const isActiveExisting = hasExistingParticipants || existing.enabled;

    if (input.expectedSplitId === null && isActiveExisting) {
      throw new ConflictError("Subscription split already exists", {
        code: "REVISION_CONFLICT",
        details: {
          expectedSplitId: null,
          currentSplitId: existing.id,
        },
      });
    }
    if (
      typeof input.expectedSplitId === "string" &&
      (!isActiveExisting ||
        existing.id.toLowerCase() !== input.expectedSplitId.toLowerCase())
    ) {
      throw new ConflictError("Subscription split was replaced or deleted", {
        code: "REVISION_CONFLICT",
        details: {
          expectedSplitId: input.expectedSplitId,
          currentSplitId: isActiveExisting ? existing.id : null,
        },
      });
    }
    if (
      input.expectedRevision !== undefined &&
      (!isActiveExisting ||
        BigInt(existing.revision) !== BigInt(input.expectedRevision))
    ) {
      throw new ConflictError("Subscription split was modified concurrently", {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: input.expectedRevision,
          currentRevision: existing.revision,
        },
      });
    }

    const updRes = await tx.client.query<SplitRow>(
      `UPDATE public.subscription_splits
       SET split_mode = $1::text,
           owner_included = $2::boolean,
           owner_share_weight = $3::integer,
           due_offset_days = $4::smallint,
           auto_accrue = $5::boolean,
           enabled = $6::boolean,
           next_accrual_on = $7::date,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $8::uuid
         AND scope_id = $9::uuid
         AND id = $10::uuid
       RETURNING
         id, workspace_id, scope_id, owner_user_id, visibility,
         subscription_id, split_mode, owner_included, owner_share_weight,
         due_offset_days, auto_accrue, enabled,
         next_accrual_on::text AS next_accrual_on,
         created_at, updated_at,
         revision::text AS revision`,
      [
        input.splitMode,
        ownerIncluded,
        ownerShareWeight,
        input.dueOffsetDays,
        input.autoAccrue,
        input.enabled,
        nextAccrualOn,
        scope.workspace_id,
        scope.scope_id,
        existing.id,
      ],
    );
    splitRow = updRes.rows[0]!;
  } else {
    if (typeof input.expectedSplitId === "string") {
      throw new ConflictError("Subscription split was replaced or deleted", {
        code: "REVISION_CONFLICT",
        details: {
          expectedSplitId: input.expectedSplitId,
          currentSplitId: null,
        },
      });
    }
    if (input.expectedRevision !== undefined) {
      throw new ConflictError("Subscription split was modified concurrently", {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: input.expectedRevision,
          currentRevision: null,
        },
      });
    }
    const insRes = await tx.client.query<SplitRow>(
      `INSERT INTO public.subscription_splits (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         subscription_id,
         split_mode,
         owner_included,
         owner_share_weight,
         due_offset_days,
         auto_accrue,
         enabled,
         next_accrual_on
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid,
         $6::text, $7::boolean, $8::integer, $9::smallint, $10::boolean, $11::boolean, $12::date
       )
       RETURNING
         id, workspace_id, scope_id, owner_user_id, visibility,
         subscription_id, split_mode, owner_included, owner_share_weight,
         due_offset_days, auto_accrue, enabled,
         next_accrual_on::text AS next_accrual_on,
         created_at, updated_at,
         revision::text AS revision`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        sub.id,
        input.splitMode,
        ownerIncluded,
        ownerShareWeight,
        input.dueOffsetDays,
        input.autoAccrue,
        input.enabled,
        nextAccrualOn,
      ],
    );
    splitRow = insRes.rows[0]!;
  }

  // Replace participants sequentially
  await tx.client.query(
    `DELETE FROM public.subscription_split_participants
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND split_id = $3::uuid`,
    [scope.workspace_id, scope.scope_id, splitRow.id],
  );

  for (const p of resolvedParticipants) {
    await tx.client.query(
      `INSERT INTO public.subscription_split_participants (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         split_id,
         party_id,
         exact_minor,
         share_weight,
         sort_order
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::uuid, $7::bigint, $8::integer, $9::smallint
       )`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        splitRow.id,
        p.partyId,
        p.exactMinor !== null ? p.exactMinor.toString(10) : null,
        p.shareWeight,
        p.sortOrder,
      ],
    );
  }

  scheduleSplitAudit(tx, auditOptions, {
    actor: ctx.user_id,
    action: AUDIT_ACTIONS.SUBSCRIPTION_SPLIT_UPSERT,
    result: "success",
    scope,
  });

  const dto = await loadSubscriptionSplitDtoByRow(tx, sub, splitRow);
  if (!dto) {
    throw new Error("Failed to reload subscription split after upsert");
  }
  return dto;
}

export async function deleteSubscriptionSplit(
  tx: Tx,
  subscriptionId: Id,
  auditOptions: SubscriptionSplitAuditOptions & {
    readonly expectedRevision?: string;
    readonly expectedSplitId?: Id;
  } = {},
): Promise<void> {
  const caller = await readWriterCallerFromTx(tx);
  if (!isUuid(subscriptionId)) {
    throw new ValidationError("Invalid subscription id: expected UUID", {
      code: "INVALID_UUID",
    });
  }

  const subRes = await tx.client.query<SubscriptionRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       payee, label, amount_minor::text AS amount_minor, currency,
       cadence, anchor_day, anchor_month,
       next_due_on::text AS next_due_on, status
     FROM public.subscriptions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [subscriptionId],
  );
  const sub = subRes.rows[0];
  if (!sub) {
    throw new NotFoundError("Subscription not found in active scope", {
      code: "SUBSCRIPTION_NOT_FOUND",
    });
  }
  if (sub.visibility === "private" && sub.owner_user_id !== caller.userId) {
    throw new NotFoundError("Subscription not found in writable scope", {
      code: "SUBSCRIPTION_NOT_FOUND",
    });
  }

  const splitRes = await tx.client.query<SplitRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       subscription_id, split_mode, owner_included, owner_share_weight,
       due_offset_days, auto_accrue, enabled,
       next_accrual_on::text AS next_accrual_on,
       created_at, updated_at,
       revision::text AS revision
     FROM public.subscription_splits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND subscription_id = $3::uuid
     FOR UPDATE`,
    [sub.workspace_id, sub.scope_id, sub.id],
  );
  const split = splitRes.rows[0];
  if (!split) {
    if (auditOptions.expectedSplitId !== undefined) {
      throw new ConflictError("Subscription split was replaced or deleted", {
        code: "REVISION_CONFLICT",
        details: {
          expectedSplitId: auditOptions.expectedSplitId,
          currentSplitId: null,
        },
      });
    }
    if (auditOptions.expectedRevision !== undefined) {
      throw new ConflictError("Subscription split was modified concurrently", {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: auditOptions.expectedRevision,
          currentRevision: null,
        },
      });
    }
    return;
  }

  if (
    auditOptions.expectedSplitId !== undefined &&
    split.id.toLowerCase() !== auditOptions.expectedSplitId.toLowerCase()
  ) {
    throw new ConflictError("Subscription split was replaced or deleted", {
      code: "REVISION_CONFLICT",
      details: {
        expectedSplitId: auditOptions.expectedSplitId,
        currentSplitId: split.id,
      },
    });
  }

  if (
    auditOptions.expectedRevision !== undefined &&
    BigInt(split.revision) !== BigInt(auditOptions.expectedRevision)
  ) {
    throw new ConflictError("Subscription split was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: auditOptions.expectedRevision,
        currentRevision: split.revision,
      },
    });
  }

  const delParticipantsRes = await tx.client.query(
    `DELETE FROM public.subscription_split_participants
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND split_id = $3::uuid`,
    [split.workspace_id, split.scope_id, split.id],
  );
  const deletedParticipantCount = delParticipantsRes.rowCount ?? 0;

  // Preserve historical accruals and personal_loans when accruals already exist
  // (subscription_split_accruals has ON DELETE RESTRICT FK to subscription_splits).
  const hasAccrualsRes = await tx.client.query<{ has_accruals: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM public.subscription_split_accruals
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND split_id = $3::uuid
     ) AS has_accruals`,
    [split.workspace_id, split.scope_id, split.id],
  );
  if (hasAccrualsRes.rows[0]?.has_accruals) {
    // Repeat DELETE on an already soft-deleted split is a clean no-op
    if (
      deletedParticipantCount === 0 &&
      !split.enabled &&
      !split.auto_accrue
    ) {
      return;
    }
    await tx.client.query(
      `UPDATE public.subscription_splits
       SET enabled = false,
           auto_accrue = false,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [split.workspace_id, split.scope_id, split.id],
    );
  } else {
    await tx.client.query(
      `DELETE FROM public.subscription_splits
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [split.workspace_id, split.scope_id, split.id],
    );
  }

  scheduleSplitAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.SUBSCRIPTION_SPLIT_DELETE,
    result: "success",
    scope: {
      workspace_id: sub.workspace_id,
      scope_id: sub.scope_id,
      owner_user_id: sub.owner_user_id,
      visibility: sub.visibility,
    },
  });
}

async function computeEarliestUnaccruedPeriod(
  tx: Tx,
  scope: Scope,
  sub: Pick<SubscriptionRow, "id" | "cadence" | "anchor_day" | "anchor_month">,
  startCursor: Day,
): Promise<Day> {
  const accruedRes = await tx.client.query<{ period_key: string }>(
    `SELECT period_key
     FROM public.subscription_split_accruals
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND subscription_id = $3::uuid`,
    [scope.workspace_id, scope.scope_id, sub.id],
  );
  const accruedKeys = new Set<string>(
    accruedRes.rows.map((r) => String(r.period_key).slice(0, 10)),
  );
  const anchorDay = Number(sub.anchor_day);
  const anchorMonth =
    sub.anchor_month !== null && sub.anchor_month !== undefined
      ? Number(sub.anchor_month)
      : null;

  let cursor: Day = startCursor;
  const maxSteps = accruedKeys.size + 1;
  for (let i = 0; i < maxSteps; i += 1) {
    if (!accruedKeys.has(cursor)) {
      break;
    }
    const nextCursor = advanceAnchoredDate(
      cursor,
      sub.cadence,
      anchorDay,
      anchorMonth,
    );
    if (nextCursor <= cursor) {
      break;
    }
    cursor = nextCursor;
  }
  return cursor;
}

function resolveCurrentActiveBillingPeriod(
  sub: Pick<
    SubscriptionRow,
    "next_due_on" | "cadence" | "anchor_day" | "anchor_month"
  >,
  scopeToday: Day,
): Day {
  const subNextDueOn = toIsoDay(sub.next_due_on);
  if (subNextDueOn > scopeToday) {
    throw new ValidationError(
      "No billing period is due yet as of workspace today; specify an explicit periodKey or periodDate to accrue a future period",
      { code: "SPLIT_PERIOD_NOT_DUE" },
    );
  }
  const anchorDay = Number(sub.anchor_day);
  const anchorMonth =
    sub.anchor_month !== null && sub.anchor_month !== undefined
      ? Number(sub.anchor_month)
      : null;
  let activePeriod: Day = subNextDueOn;
  for (let i = 0; i < 10_000; i += 1) {
    const nextPeriod = advanceAnchoredDate(
      activePeriod,
      sub.cadence,
      anchorDay,
      anchorMonth,
    );
    if (nextPeriod <= activePeriod || nextPeriod > scopeToday) {
      break;
    }
    activePeriod = nextPeriod;
  }
  return activePeriod;
}

// =============================================================================
// 2. Idempotent Period Accrual Engine
// =============================================================================

async function loadExistingAccrualResponse(
  tx: Tx,
  scope: Scope,
  accrualRow: SplitAccrualRow,
): Promise<AccrueSubscriptionSplitResponseDto> {
  const itemsByAccrual = await loadAccrualItemsByAccrualIds(
    tx,
    [scope.scope_id],
    [accrualRow.id],
  );
  const items = itemsByAccrual.get(accrualRow.id) ?? [];
  const accrualDto = buildAccrualDto(accrualRow, items);

  const loanIds = items.map((i) => i.personal_loan_id);
  let claims: PersonalLoanDto[] = [];
  if (loanIds.length > 0) {
    const loansRes = await tx.client.query<PersonalLoanJoinedRow>(
      `SELECT
         pl.id,
         pl.workspace_id,
         pl.scope_id,
         pl.owner_user_id,
         pl.visibility,
         pl.party_id,
         lp.alias AS party_alias,
         pl.kind,
         pl.principal_minor::text AS principal_minor,
         pl.currency,
         pl.due_on::text AS due_on,
         pl.transaction_id,
         pl.split_id,
         pl.own_minor::text AS own_minor,
         pl.occurred_on::text AS occurred_on,
         pl.note,
         pl.created_at,
         pl.updated_at,
         pl.revision::text AS revision
       FROM public.personal_loans AS pl
       JOIN public.local_parties AS lp
         ON lp.workspace_id = pl.workspace_id
        AND lp.scope_id = pl.scope_id
        AND lp.id = pl.party_id
       WHERE pl.workspace_id = $1::uuid
         AND pl.scope_id = $2::uuid
         AND pl.id = ANY($3::uuid[])
       ORDER BY pl.created_at ASC, pl.id ASC`,
      [scope.workspace_id, scope.scope_id, loanIds],
    );
    claims = loansRes.rows.map(mapPersonalLoanDto);
  }

  return {
    created: false,
    accrued: false,
    alreadyAccrued: true,
    accrual: accrualDto,
    claims,
  };
}

export async function accrueSubscriptionSplitPeriod(
  tx: Tx,
  ctx: Ctx,
  subscriptionId: Id,
  input: AccrueSubscriptionSplitInput = {},
  auditOptions: SubscriptionSplitAuditOptions = {},
): Promise<AccrueSubscriptionSplitResponseDto> {
  assertWriterCtx(ctx);
  if (!isUuid(subscriptionId)) {
    throw new ValidationError("Invalid subscription id: expected UUID", {
      code: "INVALID_UUID",
    });
  }
  if (
    input.periodKey !== undefined &&
    input.periodDate !== undefined &&
    input.periodKey !== input.periodDate
  ) {
    throw new ValidationError(
      "periodKey and periodDate must match when both are provided",
      { code: "VALIDATION_ERROR" },
    );
  }

  // Deterministic lock order:
  // 1. public.subscriptions FOR UPDATE
  // 2. public.subscription_splits FOR UPDATE
  const subRes = await tx.client.query<
    SubscriptionRow & { readonly workspace_timezone: string | null }
  >(
    `SELECT
       s.id, s.workspace_id, s.scope_id, s.owner_user_id, s.visibility,
       s.payee, s.label, s.amount_minor::text AS amount_minor, s.currency,
       s.cadence, s.anchor_day, s.anchor_month,
       s.next_due_on::text AS next_due_on, s.status,
       w.timezone AS workspace_timezone
     FROM public.subscriptions AS s
     JOIN public.workspaces AS w
       ON w.id = s.workspace_id
     WHERE s.id = $1::uuid
     FOR UPDATE OF s`,
    [subscriptionId],
  );
  const sub = subRes.rows[0];
  if (!sub) {
    throw new NotFoundError("Subscription not found in active scope", {
      code: "SUBSCRIPTION_NOT_FOUND",
    });
  }
  if (sub.visibility === "private" && sub.owner_user_id !== ctx.user_id) {
    throw new NotFoundError("Subscription not found in writable scope", {
      code: "SUBSCRIPTION_NOT_FOUND",
    });
  }
  if (sub.status !== "active") {
    throw new ConflictError(
      "Cannot accrue a split for a paused or cancelled subscription",
      { code: "SUBSCRIPTION_NOT_ACTIVE" },
    );
  }

  const scope: Scope = {
    workspace_id: sub.workspace_id,
    scope_id: sub.scope_id,
    owner_user_id: sub.owner_user_id,
    visibility: sub.visibility,
  };

  const splitRes = await tx.client.query<SplitRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       subscription_id, split_mode, owner_included, owner_share_weight,
       due_offset_days, auto_accrue, enabled,
       next_accrual_on::text AS next_accrual_on,
       created_at, updated_at,
       revision::text AS revision
     FROM public.subscription_splits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND subscription_id = $3::uuid
     FOR UPDATE`,
    [scope.workspace_id, scope.scope_id, sub.id],
  );
  const split = splitRes.rows[0];
  if (!split) {
    throw new NotFoundError("Subscription split rule not found", {
      code: "SUBSCRIPTION_SPLIT_NOT_FOUND",
    });
  }

  const participantsRes = await tx.client.query<SplitParticipantJoinedRow>(
    `SELECT
       p.id,
       p.split_id,
       p.party_id,
       lp.alias AS party_alias,
       p.exact_minor::text AS exact_minor,
       p.share_weight,
       p.sort_order
     FROM public.subscription_split_participants AS p
     JOIN public.local_parties AS lp
       ON lp.workspace_id = p.workspace_id
      AND lp.scope_id = p.scope_id
      AND lp.id = p.party_id
     WHERE p.workspace_id = $1::uuid
       AND p.scope_id = $2::uuid
       AND p.split_id = $3::uuid
     ORDER BY p.sort_order ASC, p.id ASC`,
    [scope.workspace_id, scope.scope_id, split.id],
  );
  if (participantsRes.rows.length === 0) {
    throw new NotFoundError("Subscription split rule not found", {
      code: "SUBSCRIPTION_SPLIT_NOT_FOUND",
    });
  }
  if (!split.enabled) {
    throw new ConflictError("Subscription split rule is disabled", {
      code: "SUBSCRIPTION_SPLIT_DISABLED",
    });
  }

  const triggerSource: SubscriptionSplitTriggerSource =
    input.triggerSource ?? "manual";
  const currentNextAccrualOn =
    toIsoDayOrNull(split.next_accrual_on) ?? toIsoDay(sub.next_due_on);
  const explicitPeriodDay = input.periodKey ?? input.periodDate;
  const resolvedDefaultPeriodDay =
    explicitPeriodDay !== undefined
      ? explicitPeriodDay
      : triggerSource === "manual"
        ? resolveCurrentActiveBillingPeriod(
            sub,
            getTodayInTimeZone(sub.workspace_timezone?.trim() || "UTC"),
          )
        : currentNextAccrualOn;
  const periodKey = computeSubscriptionPeriodKey(resolvedDefaultPeriodDay);
  const occurredOn = input.occurredOn ? assertIsoDay(input.occurredOn) : periodKey;
  const dueOn = computeSubscriptionSplitDueOn(
    occurredOn,
    Number(split.due_offset_days),
  );

  const advanceCursorIfNeeded = async (): Promise<void> => {
    const nextAccrualOn = await computeEarliestUnaccruedPeriod(
      tx,
      scope,
      sub,
      currentNextAccrualOn,
    );
    if (toIsoDayOrNull(split.next_accrual_on) !== nextAccrualOn) {
      await tx.client.query(
        `UPDATE public.subscription_splits
         SET next_accrual_on = $4::date,
             updated_at = now()
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [scope.workspace_id, scope.scope_id, split.id, nextAccrualOn],
      );
    }
  };

  // Idempotency check under subscriptions + subscription_splits FOR UPDATE locks
  const existingAccrualRes = await tx.client.query<SplitAccrualRow>(
    `SELECT
       id,
       subscription_id,
       split_id,
       period_key,
       occurred_on::text AS occurred_on,
       due_on::text AS due_on,
       total_minor::text AS total_minor,
       own_minor::text AS own_minor,
       currency,
       trigger_source,
       created_at
     FROM public.subscription_split_accruals
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND subscription_id = $3::uuid
       AND period_key = $4::text
     LIMIT 1`,
    [scope.workspace_id, scope.scope_id, sub.id, periodKey],
  );
  if (existingAccrualRes.rows[0]) {
    await advanceCursorIfNeeded();
    return await loadExistingAccrualResponse(
      tx,
      scope,
      existingAccrualRes.rows[0],
    );
  }

  const totalMinor = assertPgBigInt(
    BigInt(sub.amount_minor),
    "subscriptions.amount_minor",
  );
  const currency = normalizeCurrency(sub.currency);

  const computed = computeSubscriptionSplitShares({
    totalMinor,
    splitMode: split.split_mode,
    ownerIncluded: split.owner_included,
    ownerShareWeight:
      split.split_mode === "shares" && split.owner_included
        ? split.owner_share_weight
        : null,
    participants: participantsRes.rows.map((p) => ({
      partyId: p.party_id,
      partyAlias: p.party_alias,
      exactMinor: p.exact_minor !== null ? BigInt(p.exact_minor) : null,
      shareWeight: p.share_weight,
    })),
  });

  if (computed.shares.some((s) => s.amountMinor <= 0n)) {
    throw new ValidationError(
      "Subscription amount is too small to allocate a positive share to every participant",
      { code: "SPLIT_SHARE_ZERO" },
    );
  }

  const rawNote = `${sub.label.trim()} (${periodKey})`.slice(0, 500);
  assertNoCardSecretsInText(rawNote, "note");

  // Insert personal_loans via createPersonalLoans so standard own-cost perspective
  // (`ownMinor`) and wealth recalculation match the rest of Tresorium seamlessly.
  const createdLoansRes = await createPersonalLoans(
    tx,
    ctx,
    {
      kind: "expense",
      visibility: sub.visibility,
      currency,
      occurredOn,
      dueOn,
      note: rawNote,
      splitMode: "exact",
      totalMinor: computed.totalMinor.toString(10),
      includeOwnShare: computed.ownMinor > 0n,
      ...(computed.ownMinor > 0n
        ? { ownExactMinor: computed.ownMinor.toString(10) }
        : {}),
      participants: computed.shares.map((s) => ({
        partyId: s.partyId,
        exactMinor: s.amountMinor.toString(10),
      })),
    },
    auditOptions,
  );

  // Record accrual ledger row with ON CONFLICT DO NOTHING as defense-in-depth
  const insertAccrualRes = await tx.client.query<SplitAccrualRow>(
    `INSERT INTO public.subscription_split_accruals (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       subscription_id,
       split_id,
       period_key,
       occurred_on,
       due_on,
       total_minor,
       own_minor,
       currency,
       trigger_source
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::uuid, $6::uuid, $7::text, $8::date, $9::date,
       $10::bigint, $11::bigint, $12::text, $13::text
     )
     ON CONFLICT (workspace_id, scope_id, subscription_id, period_key) DO NOTHING
     RETURNING
       id,
       subscription_id,
       split_id,
       period_key,
       occurred_on::text AS occurred_on,
       due_on::text AS due_on,
       total_minor::text AS total_minor,
       own_minor::text AS own_minor,
       currency,
       trigger_source,
       created_at`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      sub.id,
      split.id,
      periodKey,
      occurredOn,
      dueOn,
      computed.totalMinor.toString(10),
      computed.ownMinor.toString(10),
      currency,
      triggerSource,
    ],
  );
  const accrualRow = insertAccrualRes.rows[0];
  if (!accrualRow) {
    throw new ConflictError("Subscription split period was concurrently accrued", {
      code: "ALREADY_ACCRUED",
    });
  }

  for (const claim of createdLoansRes.claims) {
    await tx.client.query(
      `INSERT INTO public.subscription_split_accrual_items (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         accrual_id,
         personal_loan_id
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid)`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        accrualRow.id,
        claim.id,
      ],
    );
  }

  await advanceCursorIfNeeded();

  scheduleSplitAudit(tx, auditOptions, {
    actor: ctx.user_id,
    action: AUDIT_ACTIONS.SUBSCRIPTION_SPLIT_ACCRUE,
    result: "success",
    scope,
  });

  const accrualItems: SubscriptionSplitAccrualItemDto[] =
    createdLoansRes.claims.map((claim) => ({
      personalLoanId: claim.id,
      partyId: claim.partyId,
      partyAlias: claim.partyAlias,
      principalMinor: claim.principalMinor,
    }));

  return {
    created: true,
    accrued: true,
    alreadyAccrued: false,
    accrual: {
      id: accrualRow.id,
      subscriptionId: accrualRow.subscription_id,
      splitId: accrualRow.split_id,
      periodKey: toIsoDay(accrualRow.period_key),
      occurredOn: toIsoDay(accrualRow.occurred_on),
      dueOn: toIsoDay(accrualRow.due_on),
      totalMinor: BigInt(accrualRow.total_minor).toString(10),
      ownMinor: BigInt(accrualRow.own_minor).toString(10),
      currency: normalizeCurrency(accrualRow.currency),
      triggerSource: accrualRow.trigger_source,
      createdAt: toIsoInstant(accrualRow.created_at),
      items: accrualItems,
    },
    claims: createdLoansRes.claims,
  };
}

// =============================================================================
// 3. Personal Loan Due-Date Reminders & 1-Click Composer Feed
// =============================================================================

export async function listPersonalLoanReminders(
  tx: Tx,
  query: PersonalLoanRemindersQueryDto = {},
): Promise<PersonalLoanRemindersResponseDto> {
  const view: View = parseViewParam(query.view, "all");
  const windowDays =
    query.windowDays !== undefined
      ? Math.max(0, Math.min(90, Math.trunc(query.windowDays)))
      : DEFAULT_REMINDER_WINDOW_DAYS;

  const wsRes = await tx.client.query<{
    timezone: string;
    ui_preferences: unknown;
  }>(
    `SELECT timezone, ui_preferences
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const wsRow = wsRes.rows[0];
  if (!wsRow) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const userPrefRes = await tx.client.query<{
    blik_phone: string | null;
    locale_override: string | null;
  }>(
    `SELECT blik_phone, locale_override
     FROM public.user_ui_preferences
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND user_id = app_rls.ctx_user_id()
     LIMIT 1`,
  );
  const userPref = userPrefRes.rows[0];
  const blikPhone = userPref?.blik_phone ?? null;

  const wsUi =
    wsRow.ui_preferences &&
    typeof wsRow.ui_preferences === "object" &&
    !Array.isArray(wsRow.ui_preferences)
      ? (wsRow.ui_preferences as Record<string, unknown>)
      : {};
  const wsLocale =
    typeof wsUi.locale === "string" && wsUi.locale.trim().length > 0
      ? wsUi.locale.trim()
      : "en";
  const effectiveLocale = userPref?.locale_override?.trim() || wsLocale;

  const timezone = wsRow.timezone?.trim() || "UTC";
  const asOf: Day = query.asOf
    ? assertIsoDay(query.asOf)
    : getTodayInTimeZone(timezone);
  const maxDueOn: Day = addCalendarDays(asOf, windowDays);

  const scopeIds = await visibleScopes(tx, view);
  if (scopeIds.length === 0) {
    return {
      view,
      asOf,
      windowDays,
      blikPhone,
      items: [],
      overdue: [],
      upcoming: [],
      overdueCount: 0,
      upcomingCount: 0,
    };
  }

  const claimParams: unknown[] = [scopeIds, maxDueOn];
  let partyFilter = "";
  if (query.partyId) {
    claimParams.push(query.partyId);
    partyFilter = ` AND pl.party_id = $${claimParams.length}::uuid`;
  }

  const claimsRes = await tx.client.query<{
    id: Id;
    party_id: Id;
    party_alias: string;
    principal_minor: string;
    currency: string;
    due_on: string;
    note: string | null;
    subscription_id: Id | null;
    subscription_label: string | null;
  }>(
    `SELECT
       pl.id,
       pl.party_id,
       lp.alias AS party_alias,
       pl.principal_minor::text AS principal_minor,
       pl.currency,
       pl.due_on::text AS due_on,
       pl.note,
       a.subscription_id,
       s.label AS subscription_label
     FROM public.personal_loans AS pl
     JOIN public.local_parties AS lp
       ON lp.workspace_id = pl.workspace_id
      AND lp.scope_id = pl.scope_id
      AND lp.id = pl.party_id
     LEFT JOIN public.subscription_split_accrual_items AS ai
       ON ai.workspace_id = pl.workspace_id
      AND ai.scope_id = pl.scope_id
      AND ai.personal_loan_id = pl.id
     LEFT JOIN public.subscription_split_accruals AS a
       ON a.workspace_id = ai.workspace_id
      AND a.scope_id = ai.scope_id
      AND a.id = ai.accrual_id
     LEFT JOIN public.subscriptions AS s
       ON s.workspace_id = a.workspace_id
      AND s.scope_id = a.scope_id
      AND s.id = a.subscription_id
     WHERE pl.scope_id = ANY($1::uuid[])
       AND pl.kind IN ('expense', 'lent')
       AND pl.due_on IS NOT NULL
       AND pl.due_on <= $2::date
       ${partyFilter}
     ORDER BY pl.due_on ASC, pl.id ASC`,
    claimParams,
  );

  if (claimsRes.rows.length === 0) {
    return {
      view,
      asOf,
      windowDays,
      blikPhone,
      items: [],
      overdue: [],
      upcoming: [],
      overdueCount: 0,
      upcomingCount: 0,
    };
  }

  // Strictly sequential query for settlements <= asOf (matches listPersonalLoans & getPersonalSettlements)
  const settlementsRes = await tx.client.query<{
    claim_id: Id;
    counter_claim_id: Id | null;
    settled_claim_minor: string;
    amount_minor: string;
  }>(
    `SELECT
       claim_id,
       counter_claim_id,
       settled_claim_minor::text AS settled_claim_minor,
       amount_minor::text AS amount_minor
     FROM public.personal_settlements
     WHERE scope_id = ANY($1::uuid[])
       AND settled_on <= $2::date`,
    [scopeIds, asOf],
  );

  const settledTotalByClaim = new Map<Id, bigint>();
  for (const s of settlementsRes.rows) {
    const claimSettled = assertPgBigInt(
      BigInt(s.settled_claim_minor),
      "settlement.settled_claim_minor",
    );
    settledTotalByClaim.set(
      s.claim_id,
      assertPgBigInt(
        (settledTotalByClaim.get(s.claim_id) ?? 0n) + claimSettled,
        "claim settled sum",
      ),
    );
    if (s.counter_claim_id !== null) {
      const counterSettled = assertPgBigInt(
        BigInt(s.amount_minor),
        "offset.amount_minor",
      );
      settledTotalByClaim.set(
        s.counter_claim_id,
        assertPgBigInt(
          (settledTotalByClaim.get(s.counter_claim_id) ?? 0n) + counterSettled,
          "counter claim settled sum",
        ),
      );
    }
  }

  const overdue: PersonalLoanReminderItemDto[] = [];
  const upcoming: PersonalLoanReminderItemDto[] = [];

  for (const row of claimsRes.rows) {
    const principalMinor = assertPgBigInt(
      BigInt(row.principal_minor),
      "personal_loans.principal_minor",
    );
    const settledMinor = settledTotalByClaim.get(row.id) ?? 0n;
    const openMinor =
      principalMinor > settledMinor ? principalMinor - settledMinor : 0n;
    if (openMinor <= 0n) {
      continue;
    }

    const dueOn = toIsoDay(row.due_on);
    const isOverdue = dueOn < asOf;
    const overdueDays = isOverdue ? Math.max(0, diffCalendarDays(dueOn, asOf)) : 0;
    const currency = normalizeCurrency(row.currency);
    const rawLabel = row.subscription_label ?? row.note ?? null;
    const trimmedLabel = rawLabel?.trim() ?? "";
    let clampedLabel = "";
    for (const ch of trimmedLabel) {
      if (clampedLabel.length + ch.length > 120) break;
      clampedLabel += ch;
    }
    const label = clampedLabel.length > 0 ? clampedLabel : null;

    const message = buildPersonalLoanReminderMessage({
      partyAlias: row.party_alias,
      amountMinor: openMinor,
      currency,
      dueOn,
      today: asOf,
      label,
      blikPhone,
      locale: effectiveLocale,
    });
    const links = buildReminderLinks(message);

    const item: PersonalLoanReminderItemDto = {
      claimId: row.id,
      partyId: row.party_id,
      partyAlias: row.party_alias,
      openMinor: openMinor.toString(10),
      currency,
      dueOn,
      overdueDays,
      subscriptionId: row.subscription_id ?? null,
      label,
      note: row.note,
      subject: message.subject,
      body: message.body,
      whatsappUrl: links.whatsappUrl,
      smsUrl: links.smsUrl,
      mailtoUrl: links.mailtoUrl,
    };

    if (isOverdue) {
      overdue.push(item);
    } else {
      upcoming.push(item);
    }
  }

  return {
    view,
    asOf,
    windowDays,
    blikPhone,
    items: [...overdue, ...upcoming],
    overdue,
    upcoming,
    overdueCount: overdue.length,
    upcomingCount: upcoming.length,
  };
}

// =============================================================================
// 4. Daily Least-Privilege Worker Accrual Pass (`tresorium_worker`)
// =============================================================================

async function withWorkerDiscoverySql<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    await client.query("SET LOCAL ROLE tresorium_worker");
    const result = await fn(client);
    await client.query("COMMIT");
    inTx = false;
    return result;
  } catch (err) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
        inTx = false;
      } catch {
        destroyClient = true;
      }
    } else {
      destroyClient = true;
    }
    throw err;
  } finally {
    client.release(destroyClient);
  }
}

export async function runDueSubscriptionSplitAccruals(
  workerPool: pg.Pool,
  options: RunDueSubscriptionSplitAccrualsOptions = {},
): Promise<RunDueSubscriptionSplitAccrualsResult> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 500);
  const maxPages = Math.min(
    Math.max(Math.trunc(options.maxPages ?? DEFAULT_WORKER_MAX_PAGES), 1),
    500,
  );
  const maxPeriodsPerSplit = Math.min(
    Math.max(
      Math.trunc(options.maxPeriodsPerSplit ?? MAX_PERIODS_PER_SPLIT_PER_RUN),
      1,
    ),
    60,
  );

  let scanned = 0;
  let accrued = 0;
  let skipped = 0;

  const initialCursor =
    options.startAfter !== undefined
      ? options.startAfter
      : lastWorkerCarryoverCursor;
  const startedMidTable = initialCursor !== null;
  let afterDueOn: Day | null = initialCursor?.dueOn ?? null;
  let afterId: Id | null = initialCursor?.splitId ?? null;
  let wrapped = false;
  let drained = false;
  const processedSplitIds = new Set<Id>();
  const nowIso = options.now ? options.now() : new Date().toISOString();

  for (let page = 0; page < maxPages; page += 1) {
    const discoveryRes = await withWorkerDiscoverySql(workerPool, (client) =>
      client.query<DueSplitDiscoveryRow>(
        `SELECT
           subscription_id,
           split_id,
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           due_on::text AS due_on,
           actor_user_id,
           actor_role,
           actor_epoch::text AS actor_epoch
         FROM app_worker.list_due_subscription_splits(
           $1::integer,
           $2::date,
           $3::uuid,
           $4::timestamptz
         )`,
        [limit, afterDueOn, afterId, nowIso],
      ),
    );

    if (discoveryRes.rows.length === 0) {
      if (startedMidTable && !wrapped && page + 1 < maxPages) {
        wrapped = true;
        afterDueOn = null;
        afterId = null;
        continue;
      }
      drained = true;
      break;
    }

    const lastRow = discoveryRes.rows[discoveryRes.rows.length - 1]!;
    afterDueOn = toIsoDay(lastRow.due_on);
    afterId = lastRow.split_id;

    for (const row of discoveryRes.rows) {
      if (processedSplitIds.has(row.split_id)) {
        continue;
      }
      processedSplitIds.add(row.split_id);
      scanned += 1;

      if (row.actor_role !== "owner" && row.actor_role !== "member") {
        skipped += 1;
        continue;
      }

      const actorCtx: Ctx = {
        workspace_id: row.workspace_id,
        user_id: row.actor_user_id,
        role: row.actor_role,
      };

      try {
        if (options.entitlementProvider) {
          const grant = await options.entitlementProvider.get(row.workspace_id);
          const pauseReason = getGrantPauseReason(
            grant,
            options.now ? new Date(options.now()) : undefined,
          );
          if (pauseReason !== null) {
            skipped += 1;
            continue;
          }
        }

        const createdInSplit = await withScope(
          actorCtx,
          async (tx) => {
            // Re-verify both modules are enabled inside active scoped transaction
            const subsEnabled = await enabled(tx, "subscriptions_cards");
            const loansEnabled = await enabled(tx, "personal_loans");
            if (!subsEnabled || !loansEnabled) {
              return 0;
            }

            // Re-check subscription active & schedule under FOR UPDATE lock
            const subRes = await tx.client.query<{
              id: Id;
              status: string;
              cadence: SubscriptionCadence;
              anchor_day: number;
              anchor_month: number | null;
              next_due_on: string;
              timezone: string;
            }>(
              `SELECT
                 s.id,
                 s.status,
                 s.cadence,
                 s.anchor_day,
                 s.anchor_month,
                 s.next_due_on::text AS next_due_on,
                 w.timezone
               FROM public.subscriptions AS s
               JOIN public.workspaces AS w
                 ON w.id = s.workspace_id
               WHERE s.id = $1::uuid
                 AND s.workspace_id = $2::uuid
                 AND s.scope_id = $3::uuid
               FOR UPDATE OF s`,
              [row.subscription_id, row.workspace_id, row.scope_id],
            );
            const sub = subRes.rows[0];
            if (!sub || sub.status !== "active") {
              return 0;
            }
            const today = getTodayInTimeZone(
              sub.timezone?.trim() || "UTC",
              options.now ? new Date(options.now()) : undefined,
            );

            // Re-check split rule still enabled & auto_accrue under FOR UPDATE lock
            const splitRes = await tx.client.query<{
              id: Id;
              enabled: boolean;
              auto_accrue: boolean;
              next_accrual_on: string | null;
            }>(
              `SELECT id, enabled, auto_accrue, next_accrual_on::text AS next_accrual_on
               FROM public.subscription_splits
               WHERE id = $1::uuid
                 AND workspace_id = $2::uuid
                 AND scope_id = $3::uuid
                 AND subscription_id = $4::uuid
               FOR UPDATE`,
              [
                row.split_id,
                row.workspace_id,
                row.scope_id,
                row.subscription_id,
              ],
            );
            const split = splitRes.rows[0];
            if (!split || !split.enabled || !split.auto_accrue) {
              return 0;
            }

            let periodDay: Day =
              toIsoDayOrNull(split.next_accrual_on) ??
              toIsoDay(sub.next_due_on);
            if (periodDay > today) {
              return 0;
            }

            let createdCount = 0;
            let iterations = 0;
            while (periodDay <= today && iterations < maxPeriodsPerSplit) {
              iterations += 1;
              const res = await accrueSubscriptionSplitPeriod(
                tx,
                actorCtx,
                row.subscription_id,
                {
                  periodKey: periodDay,
                  occurredOn: periodDay,
                  triggerSource: "scheduled",
                },
                options.auditOptions,
              );
              if (res.created) {
                createdCount += 1;
              }
              const nextDay = advanceAnchoredDate(
                periodDay,
                sub.cadence,
                Number(sub.anchor_day),
                sub.anchor_month !== null && sub.anchor_month !== undefined
                  ? Number(sub.anchor_month)
                  : null,
              );
              if (nextDay <= periodDay) {
                break;
              }
              periodDay = nextDay;
            }

            return createdCount;
          },
          {
            pool: workerPool,
            role: "tresorium_worker",
            expectedEpoch: BigInt(row.actor_epoch),
          },
        );

        if (createdInSplit > 0) {
          accrued += createdInSplit;
        } else {
          skipped += 1;
        }
      } catch (err) {
        skipped += 1;
        options.logger?.warn?.(
          {
            err,
            workspaceId: row.workspace_id,
            subscriptionId: row.subscription_id,
            splitId: row.split_id,
          },
          "Skipped due subscription split accrual",
        );
      }
    }

    if (discoveryRes.rows.length < limit) {
      if (startedMidTable && !wrapped && page + 1 < maxPages) {
        wrapped = true;
        afterDueOn = null;
        afterId = null;
        continue;
      }
      drained = true;
      break;
    }
  }

  const nextCursor: SubscriptionSplitWorkerCursor | null =
    !drained && afterDueOn !== null && afterId !== null
      ? { dueOn: afterDueOn, splitId: afterId }
      : null;

  if (options.startAfter === undefined) {
    lastWorkerCarryoverCursor = nextCursor;
  }

  return { scanned, accrued, skipped, nextCursor };
}

// =============================================================================
// 5. Fastify Route Registration
// =============================================================================

export function registerSubscriptionSplitRoutes(
  app: FastifyInstance,
  options: RegisterSubscriptionSplitRoutesOptions = {},
): void {
  const baseAudit = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route(app, {
    method: "GET",
    path: "/subscriptions/splits",
    scope: "read:accounts",
    additionalScopes: ["read:transactions"],
    moduleKey: "subscriptions_cards",
    summary:
      "List configured recurring subscription cost-split rules visible in the active scope view",
    tags: ["subscriptions", "personal-loans"],
    querySchema: ListSubscriptionSplitsQuerySchema,
    responseSchema: ListSubscriptionSplitsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped(async (tx) => {
        await assertSubscriptionSplitsModulesEnabled(tx);
        return await listSubscriptionSplits(tx, query);
      });
      return { statusCode: 200, body };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/subscriptions/:id/split",
    scope: "read:accounts",
    additionalScopes: ["read:transactions"],
    moduleKey: "subscriptions_cards",
    summary:
      "Read the recurring cost-split rule, computed per-participant shares, and recent period accruals for a subscription",
    tags: ["subscriptions", "personal-loans"],
    paramsSchema: SubscriptionIdParamsSchema,
    responseSchema: SubscriptionSplitResponseSchema,
    handler: async ({ params, withScope: runScoped }) => {
      const split = await runScoped(async (tx) => {
        await assertSubscriptionSplitsModulesEnabled(tx);
        return await getSubscriptionSplit(tx, params.id);
      });
      return { statusCode: 200, body: { split } };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/subscriptions/:id/split",
    scope: "write:accounts",
    additionalScopes: ["write:transactions"],
    moduleKey: "subscriptions_cards",
    idempotent: true,
    summary:
      "Create or update a recurring cost-split rule (equal, exact, or shares) bound strictly to same-scope local pseudonyms",
    tags: ["subscriptions", "personal-loans"],
    paramsSchema: SubscriptionIdParamsSchema,
    bodySchema: UpsertSubscriptionSplitBodySchema,
    responseSchema: SubscriptionSplitResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      await assertSubscriptionSplitsModulesEnabled(tx!);
      const split = await upsertSubscriptionSplit(tx!, ctx, params.id, body, {
        ...baseAudit,
        ...getRequestAuditMeta(request),
      });
      return { statusCode: 200, body: { split } };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/subscriptions/:id/split",
    scope: "write:accounts",
    additionalScopes: ["write:transactions"],
    moduleKey: "subscriptions_cards",
    idempotent: true,
    summary:
      "Remove a recurring subscription cost-split rule while preserving any previously accrued personal loan claims",
    tags: ["subscriptions", "personal-loans"],
    paramsSchema: SubscriptionIdParamsSchema,
    querySchema: DeleteSubscriptionSplitQuerySchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, params, query, tx }) => {
      await assertSubscriptionSplitsModulesEnabled(tx!);
      await deleteSubscriptionSplit(tx!, params.id, {
        ...baseAudit,
        ...getRequestAuditMeta(request),
        ...(query.expectedRevision !== undefined
          ? { expectedRevision: query.expectedRevision }
          : {}),
        ...(query.expectedSplitId !== undefined
          ? { expectedSplitId: query.expectedSplitId }
          : {}),
      });
      return { statusCode: 204 };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/subscriptions/:id/split/accrue",
    scope: "write:accounts",
    additionalScopes: ["write:transactions"],
    moduleKey: "subscriptions_cards",
    idempotent: true,
    summary:
      "Idempotently accrue one billing period of a subscription split into personal_loans expense receivables",
    tags: ["subscriptions", "personal-loans"],
    paramsSchema: SubscriptionIdParamsSchema,
    bodySchema: AccrueSubscriptionSplitBodySchema,
    responseSchema: AccrueSubscriptionSplitResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      await assertSubscriptionSplitsModulesEnabled(tx!);
      const result = await accrueSubscriptionSplitPeriod(
        tx!,
        ctx,
        params.id,
        {
          ...(body.periodKey !== undefined ? { periodKey: body.periodKey } : {}),
          ...(body.periodDate !== undefined
            ? { periodDate: body.periodDate }
            : {}),
          ...(body.occurredOn !== undefined
            ? { occurredOn: body.occurredOn }
            : {}),
          triggerSource: "manual",
        },
        {
          ...baseAudit,
          ...getRequestAuditMeta(request),
        },
      );
      return { statusCode: 200, body: result };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/personal-loans/reminders",
    scope: "read:transactions",
    moduleKey: "personal_loans",
    summary:
      "List overdue and upcoming open personal loan receivables with localized 1-click Copy, WhatsApp, SMS, and mailto reminder links",
    tags: ["personal-loans"],
    querySchema: PersonalLoanRemindersQuerySchema,
    responseSchema: PersonalLoanRemindersResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        listPersonalLoanReminders(tx, query),
      );
      return { statusCode: 200, body };
    },
  });
}
