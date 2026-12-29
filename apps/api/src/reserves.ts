import {
  BusinessInvoiceDocumentIdParamsSchema,
  type BusinessCostAllocationDto,
  type BusinessCostPerspectivesDto,
  type BusinessEstimateBreakdownDto,
  type BusinessEstimateReportDto,
  type BusinessInvoiceDto,
  type BusinessInvoiceResponseDto,
  BusinessInvoiceResponseSchema,
  BusinessPeriodParamsSchema,
  type BusinessProfileCatalogItemDto,
  type BusinessProfileDto,
  type BusinessProfileResponseDto,
  BusinessProfileResponseSchema,
  type BusinessReserveDto,
  BusinessReserveIdParamsSchema,
  type BusinessReservesResponseDto,
  BusinessReservesResponseSchema,
  type CreateBusinessCostBodyDto,
  CreateBusinessCostBodySchema,
  type CreateBusinessCostResponseDto,
  CreateBusinessCostResponseSchema,
  type CreateReservePaymentBodyDto,
  CreateReservePaymentBodySchema,
  type GetBusinessReservesQueryDto,
  GetBusinessReservesQuerySchema,
  type PendingBusinessDocumentDto,
  type PutBusinessInvoiceBodyDto,
  PutBusinessInvoiceBodySchema,
  type PutBusinessProfileBodyDto,
  PutBusinessProfileBodySchema,
  type PutBusinessReservesBodyDto,
  PutBusinessReservesBodySchema,
  type ReservePaymentDto,
  type ReservePaymentResponseDto,
  ReservePaymentResponseSchema,
  type ReservesCalculationReportDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  BUSINESS_RESERVES_CALC_VERSION,
  type BusinessEstimateBreakdown,
  type BusinessInput,
  type CalculationReport,
  type CalculationReportSource,
  computeBusinessReserves,
  ConflictError,
  type Ctx,
  type Currency,
  type Day,
  ForbiddenError,
  type Id,
  isReserveKind,
  isRole,
  isUuid,
  NotFoundError,
  normalizeCurrency,
  parseBusinessPeriodParam,
  type Period,
  type ReserveKind,
  type Reserves,
  type Role,
  roundRatio,
  type Scope,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import { getPack } from "@tresorium/country-packs";
import {
  buildVehicleCostPerspectives,
  estimateBusinessWithBreakdown,
  evaluateMixedVehicleProfile,
  isTestOnlyPlBusinessProfile,
  listPlBusinessProfiles,
  registerPlCountryPack,
} from "@tresorium/country-packs/pl";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone, resolveTargetScope } from "./accounts.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { getAuthRuntime } from "./auth.js";
import { loadDueWithMeta } from "./occurrences.js";
import { registerV1Route } from "./routes.js";
import { createTransaction } from "./transactions.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

const BUSINESS_MANUAL_PROFILE_VERSION = "manual-v1";

export interface ReservesAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface RegisterBusinessReservesRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

export interface GetBusinessReservesOptions {
  readonly view?: View;
  readonly asOf?: Day;
  readonly excludeTransactionIds?: readonly Id[];
  readonly excludeDocumentIds?: readonly Id[];
}

interface WorkspaceMetaRow {
  readonly id: string;
  readonly kind: string;
  readonly base_currency: string;
  readonly timezone: string;
  readonly country: string;
}

interface BusinessProfileDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly period_start: string;
  readonly period_end: string;
  readonly mode: "manual" | "calculated";
  readonly form: string | null;
  readonly vat_status: "exempt" | "monthly" | "quarterly" | "unknown" | null;
  readonly parameters: Record<string, unknown>;
  readonly version: string;
  readonly confirmed_at: Date | string | null;
  readonly revision: string;
}

interface BusinessReserveDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly profile_id: string;
  readonly kind: ReserveKind;
  readonly due_on: string;
  readonly amount_minor: string;
  readonly paid_minor: string;
  readonly currency: string;
  readonly source: "manual" | "calculated";
  readonly revision: string;
}

interface ReservePaymentDbRow {
  readonly id: string;
  readonly reserve_id: string;
  readonly transaction_id: string;
  readonly allocated_minor: string;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface BusinessInvoiceJoinedRow {
  readonly id: string;
  readonly document_id: string;
  readonly scope_id: string;
  readonly visibility: Visibility;
  readonly direction: "sale" | "purchase";
  readonly invoice_number: string | null;
  readonly issued_on: string | null;
  readonly corrects_id: string | null;
  readonly confirmed_at: Date | string | null;
  readonly original_filename: string | null;
  readonly currency: string | null;
  readonly net_minor: string | null;
  readonly vat_minor: string | null;
  readonly total_minor: string | null;
  readonly counterparty_tax_id: string | null;
  readonly revision: string;
}

function toIsoInstant(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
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

function scheduleReservesAudit(
  tx: Tx,
  options: ReservesAuditOptions | undefined,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  const auditDb = options?.auditDb ?? getAuthRuntime()?.auditDb;
  if (!auditDb && !options?.auditEnabled) return;
  registerAfterCommit(tx, async () => {
    try {
      await audit(
        {
          actor: params.actor,
          action: params.action,
          result: params.result,
          ip: sanitizeAuditIp(options?.auditIp),
          userAgent: sanitizeAuditUserAgent(options?.auditUserAgent),
          at: new Date().toISOString(),
          scope: params.scope ?? null,
        },
        auditDb ? { db: auditDb } : {},
      );
    } catch {
      // Post-commit audit must never break committed request
    }
  });
}

async function assertBusinessWorkspaceMeta(tx: Tx): Promise<WorkspaceMetaRow> {
  const res = await tx.client.query<WorkspaceMetaRow>(
    `SELECT id, kind, base_currency, timezone, country
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const ws = res.rows[0];
  if (!ws) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (ws.kind !== "business") {
    throw new ForbiddenError(
      "Business reserves and invoices are only available inside a business workspace",
      { code: "BUSINESS_WORKSPACE_REQUIRED" },
    );
  }
  return ws;
}

async function assertWriterRole(tx: Tx): Promise<{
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
    throw new ForbiddenError("Invalid active workspace context", {
      code: "FORBIDDEN_SCOPE_CONTEXT",
    });
  }
  if (row.role !== "owner" && row.role !== "member") {
    throw new ForbiddenError("Viewers cannot modify business reserves or invoices", {
      code: "FORBIDDEN",
    });
  }
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    role: row.role,
  };
}

function mapProfileDto(row: BusinessProfileDbRow): BusinessProfileDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    visibility: row.visibility,
    periodStart: assertIsoDay(String(row.period_start).slice(0, 10)),
    periodEnd: assertIsoDay(String(row.period_end).slice(0, 10)),
    mode: row.mode,
    form: row.form,
    vatStatus: row.vat_status,
    parameters:
      row.parameters && typeof row.parameters === "object" && !Array.isArray(row.parameters)
        ? row.parameters
        : {},
    version: row.version,
    confirmedAt: row.confirmed_at ? toIsoInstant(row.confirmed_at) : null,
    revision: BigInt(row.revision).toString(),
  };
}

function mapReserveDto(row: BusinessReserveDbRow): BusinessReserveDto {
  const amount = assertPgBigInt(BigInt(row.amount_minor), "business_reserves.amount_minor");
  const paid = assertPgBigInt(BigInt(row.paid_minor), "reserve_payments.paid_minor");
  const unpaid = amount > paid ? amount - paid : 0n;
  return {
    id: row.id,
    profileId: row.profile_id,
    scopeId: row.scope_id,
    visibility: row.visibility,
    kind: row.kind,
    dueOn: assertIsoDay(String(row.due_on).slice(0, 10)),
    amountMinor: amount.toString(),
    paidMinor: paid.toString(),
    unpaidMinor: unpaid.toString(),
    currency: normalizeCurrency(row.currency),
    source: row.source,
    revision: BigInt(row.revision).toString(),
  };
}

function mapPaymentDto(row: ReservePaymentDbRow): ReservePaymentDto {
  return {
    id: row.id,
    reserveId: row.reserve_id,
    transactionId: row.transaction_id,
    allocatedMinor: assertPgBigInt(
      BigInt(row.allocated_minor),
      "reserve_payments.allocated_minor",
    ).toString(),
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(),
  };
}

function mapInvoiceDto(row: BusinessInvoiceJoinedRow): BusinessInvoiceDto {
  return {
    id: row.id,
    documentId: row.document_id,
    scopeId: row.scope_id,
    visibility: row.visibility,
    direction: row.direction,
    invoiceNumber: row.invoice_number,
    issuedOn: row.issued_on ? assertIsoDay(String(row.issued_on).slice(0, 10)) : null,
    correctsId: row.corrects_id,
    confirmedAt: row.confirmed_at ? toIsoInstant(row.confirmed_at) : null,
    originalFilename: row.original_filename,
    currency: row.currency ? normalizeCurrency(row.currency) : null,
    netMinor: row.net_minor !== null ? BigInt(row.net_minor).toString() : null,
    vatMinor: row.vat_minor !== null ? BigInt(row.vat_minor).toString() : null,
    totalMinor: row.total_minor !== null ? BigInt(row.total_minor).toString() : null,
    counterpartyTaxId: row.counterparty_tax_id,
    revision: BigInt(row.revision).toString(),
  };
}

function serializeReportDto(
  report: CalculationReport<Reserves>,
): ReservesCalculationReportDto {
  return {
    value: report.value
      ? {
          balance: report.value.balance.toString(),
          unpaid: {
            zus: report.value.unpaid.zus.toString(),
            pit: report.value.unpaid.pit.toString(),
            vat: report.value.unpaid.vat.toString(),
          },
          known: report.value.known.toString(),
          available: report.value.available.toString(),
          pendingDocuments: report.value.pendingDocuments,
        }
      : null,
    period: report.period,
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
  };
}

function currentMonthPeriod(today: Day): Period {
  return parseBusinessPeriodParam(today.slice(0, 7));
}

function resolvePeriodFromQuery(
  query: GetBusinessReservesQueryDto,
  today: Day,
): Period {
  if (query.period) {
    return parseBusinessPeriodParam(query.period);
  }
  if (query.from && query.to) {
    const from = assertIsoDay(query.from);
    const to = assertIsoDay(query.to);
    if (from >= to) {
      throw new ValidationError("Query 'from' must strictly precede 'to'", {
        code: "INVALID_DATE_RANGE",
      });
    }
    return { from, to };
  }
  if (query.from || query.to) {
    throw new ValidationError("Provide both 'from' and 'to', or 'period'", {
      code: "INVALID_DATE_RANGE",
    });
  }
  return currentMonthPeriod(today);
}

async function syncReserveFlowOccurrence(
  tx: Tx,
  params: {
    readonly scope: Scope;
    readonly reserveId: Id;
    readonly dueOn: Day;
    readonly currency: Currency;
    readonly amountMinor: bigint;
    readonly paidMinor: bigint;
    readonly latestTransactionId: Id | null;
  },
): Promise<void> {
  const remaining =
    params.amountMinor > params.paidMinor
      ? params.amountMinor - params.paidMinor
      : 0n;
  const occurrenceKey = `business_reserve:${params.reserveId}`;

  const existingRes = await tx.client.query<{
    id: string;
    state: string;
    transaction_id: string | null;
  }>(
    `SELECT id, state, transaction_id
     FROM public.flow_occurrences
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND business_reserve_id = $3::uuid
     FOR UPDATE`,
    [params.scope.workspace_id, params.scope.scope_id, params.reserveId],
  );
  const existing = existingRes.rows[0];

  if (params.amountMinor === 0n) {
    if (existing && existing.state !== "paid") {
      await tx.client.query(
        `UPDATE public.flow_occurrences
         SET state = 'cancelled',
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid`,
        [existing.id],
      );
    }
    return;
  }

  if (remaining === 0n) {
    const paidAmountMinor = -params.amountMinor;
    if (existing) {
      await tx.client.query(
        `UPDATE public.flow_occurrences
         SET due_on = $2::date,
             amount_minor = $3::bigint,
             currency = $4::text,
             state = 'paid',
             transaction_id = COALESCE($5::uuid, transaction_id),
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid`,
        [
          existing.id,
          params.dueOn,
          paidAmountMinor.toString(),
          params.currency,
          params.latestTransactionId,
        ],
      );
    } else {
      await tx.client.query(
        `INSERT INTO public.flow_occurrences (
           workspace_id, scope_id, owner_user_id, visibility,
           occurrence_key, due_on, amount_minor, currency, state,
           business_reserve_id, transaction_id
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::text, $6::date, $7::bigint, $8::text, 'paid',
           $9::uuid, $10::uuid
         )`,
        [
          params.scope.workspace_id,
          params.scope.scope_id,
          params.scope.owner_user_id,
          params.scope.visibility,
          occurrenceKey,
          params.dueOn,
          paidAmountMinor.toString(),
          params.currency,
          params.reserveId,
          params.latestTransactionId,
        ],
      );
    }
    return;
  }

  const plannedOutflow = -remaining;
  if (existing) {
    await tx.client.query(
      `UPDATE public.flow_occurrences
       SET due_on = $2::date,
           amount_minor = $3::bigint,
           currency = $4::text,
           state = 'planned',
           transaction_id = NULL,
           updated_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid`,
      [existing.id, params.dueOn, plannedOutflow.toString(), params.currency],
    );
  } else {
    await tx.client.query(
      `INSERT INTO public.flow_occurrences (
         workspace_id, scope_id, owner_user_id, visibility,
         occurrence_key, due_on, amount_minor, currency, state,
         business_reserve_id
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::text, $6::date, $7::bigint, $8::text, 'planned',
         $9::uuid
       )`,
      [
        params.scope.workspace_id,
        params.scope.scope_id,
        params.scope.owner_user_id,
        params.scope.visibility,
        occurrenceKey,
        params.dueOn,
        plannedOutflow.toString(),
        params.currency,
        params.reserveId,
      ],
    );
  }
}

interface DesiredProfileReserve {
  readonly kind: ReserveKind;
  readonly dueOn: Day;
  readonly amountMinor: bigint;
  readonly currency: Currency;
  readonly source: "manual" | "calculated";
}

interface LockedProfileReserveRow {
  readonly id: string;
  readonly kind: ReserveKind;
  readonly due_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly source: "manual" | "calculated";
}

/**
 * Atomically reconciles all reserves on a single `business_profiles` row:
 * - updates exact `(kind, due_on)` matches in place,
 * - moves unpaid unmatched same-`kind` rows when `due_on` changes (no duplicates!),
 * - retires obsolete unmatched rows (deletes unpaid rows & their unpaid `flow_occurrences`;
 *   clamps paid rows to `paid_minor` and marks their `flow_occurrences` `'paid'` so paid history is preserved).
 */
async function reconcileProfileReserves(
  tx: Tx,
  scope: Scope,
  profileId: Id,
  desiredItems: readonly DesiredProfileReserve[],
  options: { readonly retireOnlySource?: "calculated" } = {},
): Promise<void> {
  // Step 1: Acquire FOR UPDATE locks on all profile reserves FIRST in deterministic order.
  // Do NOT aggregate reserve_payments in the same statement — under PostgreSQL READ COMMITTED,
  // waiting on FOR UPDATE re-evaluates only the target row via EPQ, not correlated subqueries.
  const lockedRes = await tx.client.query<LockedProfileReserveRow>(
    `SELECT
       br.id,
       br.kind,
       br.due_on::text AS due_on,
       br.amount_minor::text AS amount_minor,
       br.currency,
       br.source
     FROM public.business_reserves AS br
     WHERE br.workspace_id = $1::uuid
       AND br.scope_id = $2::uuid
       AND br.profile_id = $3::uuid
     ORDER BY br.kind ASC, br.due_on ASC, br.id ASC
     FOR UPDATE`,
    [scope.workspace_id, scope.scope_id, profileId],
  );

  // Step 2: Now that every reserve row is exclusively locked (so any concurrent payment has
  // already committed or is blocked behind our FOR UPDATE), aggregate paid_minor in a fresh query.
  const paidByReserveId = new Map<string, bigint>();
  if (lockedRes.rows.length > 0) {
    const paidRes = await tx.client.query<{
      reserve_id: string;
      paid_minor: string;
    }>(
      `SELECT
         rp.reserve_id,
         COALESCE(SUM(rp.allocated_minor), 0)::text AS paid_minor
       FROM public.reserve_payments AS rp
       WHERE rp.workspace_id = $1::uuid
         AND rp.scope_id = $2::uuid
         AND rp.reserve_id = ANY($3::uuid[])
       GROUP BY rp.reserve_id`,
      [scope.workspace_id, scope.scope_id, lockedRes.rows.map((r) => r.id)],
    );
    for (const row of paidRes.rows) {
      paidByReserveId.set(row.reserve_id, BigInt(row.paid_minor));
    }
  }

  const existingRows = lockedRes.rows.map((r) => ({
    ...r,
    dueOn: assertIsoDay(r.due_on.slice(0, 10)),
    paidMinor: paidByReserveId.get(r.id) ?? 0n,
  }));
  const consumedExistingIds = new Set<string>();
  const matchedDesiredIndexes = new Set<number>();

  // Pass 1: exact (kind, dueOn) matches
  for (let i = 0; i < desiredItems.length; i += 1) {
    const item = desiredItems[i]!;
    const exact = existingRows.find(
      (r) =>
        !consumedExistingIds.has(r.id) &&
        r.kind === item.kind &&
        r.dueOn === item.dueOn,
    );
    if (!exact) continue;
    consumedExistingIds.add(exact.id);
    matchedDesiredIndexes.add(i);
    try {
      await tx.client.query(
        `UPDATE public.business_reserves
         SET amount_minor = $2::bigint,
             currency = $3::text,
             source = $4::text,
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid`,
        [exact.id, item.amountMinor.toString(), item.currency, item.source],
      );
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: unknown }).code === "23P01"
      ) {
        throw new ConflictError(
          "Cannot reduce business reserve below already allocated payments",
          { code: "RESERVE_PAID_EXCEEDS_AMOUNT" },
        );
      }
      throw err;
    }
    await syncReserveFlowOccurrence(tx, {
      scope,
      reserveId: exact.id,
      dueOn: item.dueOn,
      currency: item.currency,
      amountMinor: item.amountMinor,
      paidMinor: exact.paidMinor,
      latestTransactionId: null,
    });
  }

  // Pass 2: move unmatched unpaid same-kind rows in place, or insert new reserve rows
  for (let i = 0; i < desiredItems.length; i += 1) {
    if (matchedDesiredIndexes.has(i)) continue;
    const item = desiredItems[i]!;
    const movableUnpaid = existingRows.find(
      (r) =>
        !consumedExistingIds.has(r.id) &&
        r.kind === item.kind &&
        r.paidMinor === 0n,
    );
    if (movableUnpaid) {
      consumedExistingIds.add(movableUnpaid.id);
      matchedDesiredIndexes.add(i);
      await tx.client.query(
        `UPDATE public.business_reserves
         SET due_on = $2::date,
             amount_minor = $3::bigint,
             currency = $4::text,
             source = $5::text,
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid`,
        [
          movableUnpaid.id,
          item.dueOn,
          item.amountMinor.toString(),
          item.currency,
          item.source,
        ],
      );
      await syncReserveFlowOccurrence(tx, {
        scope,
        reserveId: movableUnpaid.id,
        dueOn: item.dueOn,
        currency: item.currency,
        amountMinor: item.amountMinor,
        paidMinor: 0n,
        latestTransactionId: null,
      });
      continue;
    }

    // Check if caller attempted to shift due_on on an already-paid calculated reserve of same kind
    const paidSameKind = existingRows.find(
      (r) =>
        !consumedExistingIds.has(r.id) &&
        r.kind === item.kind &&
        r.paidMinor > 0n &&
        r.source === item.source,
    );
    if (paidSameKind && item.source === "calculated") {
      throw new ConflictError(
        "Cannot change due date of a calculated business reserve that already has allocated payments",
        { code: "RESERVE_DUE_DATE_LOCKED_BY_PAYMENTS" },
      );
    }

    const ins = await tx.client.query<{ id: string }>(
      `INSERT INTO public.business_reserves (
         workspace_id, scope_id, owner_user_id, visibility,
         profile_id, kind, due_on, amount_minor, currency, source
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::text, $7::date, $8::bigint, $9::text, $10::text
       )
       RETURNING id`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        profileId,
        item.kind,
        item.dueOn,
        item.amountMinor.toString(),
        item.currency,
        item.source,
      ],
    );
    const newId = ins.rows[0]!.id;
    await syncReserveFlowOccurrence(tx, {
      scope,
      reserveId: newId,
      dueOn: item.dueOn,
      currency: item.currency,
      amountMinor: item.amountMinor,
      paidMinor: 0n,
      latestTransactionId: null,
    });
  }

  // Pass 3: retire obsolete unmatched reserves while preserving paid history
  for (const stale of existingRows) {
    if (consumedExistingIds.has(stale.id)) continue;
    if (
      options.retireOnlySource !== undefined &&
      stale.source !== options.retireOnlySource
    ) {
      continue;
    }
    if (stale.paidMinor === 0n) {
      await tx.client.query(
        `DELETE FROM public.flow_occurrences
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND business_reserve_id = $3::uuid
           AND transaction_id IS NULL`,
        [scope.workspace_id, scope.scope_id, stale.id],
      );
      await tx.client.query(
        `DELETE FROM public.business_reserves
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [scope.workspace_id, scope.scope_id, stale.id],
      );
    } else {
      // Preserve paid history: clamp reserve to paidMinor (0 unpaid) and close its flow occurrence
      await tx.client.query(
        `UPDATE public.business_reserves
         SET amount_minor = $2::bigint,
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid`,
        [stale.id, stale.paidMinor.toString()],
      );
      await syncReserveFlowOccurrence(tx, {
        scope,
        reserveId: stale.id,
        dueOn: stale.dueOn,
        currency: normalizeCurrency(stale.currency),
        amountMinor: stale.paidMinor,
        paidMinor: stale.paidMinor,
        latestTransactionId: null,
      });
    }
  }
}

interface LoadedBusinessReservesBundle {
  readonly report: CalculationReport<Reserves>;
  readonly profile: BusinessProfileDto | null;
  readonly reserves: BusinessReserveDto[];
  readonly payments: ReservePaymentDto[];
  readonly invoices: BusinessInvoiceDto[];
  readonly pendingDocuments: PendingBusinessDocumentDto[];
}

async function loadBusinessReservesBundle(
  tx: Tx,
  period: Period,
  options: GetBusinessReservesOptions = {},
): Promise<LoadedBusinessReservesBundle> {
  const ws = await assertBusinessWorkspaceMeta(tx);
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError("Period 'from' must strictly precede 'to'", {
      code: "INVALID_DATE_RANGE",
    });
  }
  const baseCurrency = normalizeCurrency(ws.base_currency);
  const today = getTodayInTimeZone(ws.timezone);
  const effectiveAsOf = options.asOf
    ? assertIsoDay(options.asOf)
    : today >= to
      ? today
      : to;
  const view = options.view ?? "all";
  const scopeIds = await visibleScopes(tx, view);

  const missing: string[] = [];
  const sources: CalculationReportSource[] = [];
  const assumptions: string[] = [
    "Reserves isolate estimated ZUS/PIT/VAT funds analytically without altering ledger balances.",
    "Available = business account balance - unpaid reserves - separate planned obligations.",
  ];

  if (scopeIds.length === 0) {
    const emptyValue = computeBusinessReserves({
      balance: 0n,
      reserves: [],
      known: 0n,
      pendingDocuments: 0,
    });
    return {
      report: {
        value: emptyValue,
        period: { from, to },
        currency: baseCurrency,
        complete: true,
        missing,
        sources,
        asOf: effectiveAsOf,
        version: BUSINESS_RESERVES_CALC_VERSION,
        assumptions,
      },
      profile: null,
      reserves: [],
      payments: [],
      invoices: [],
      pendingDocuments: [],
    };
  }

  // 1-3. Fetch business account balances, overlapping/due reserves, and payment allocations
  // in ONE single SQL statement (single consistent MVCC snapshot even under READ COMMITTED;
  // GET /business/reserves additionally wraps the entire transaction in REPEATABLE READ).
  interface AccountBalanceSnapshotRow {
    readonly id: string;
    readonly currency: string;
    readonly opening_state: string;
    readonly balance_minor: string | null;
    readonly revision: string;
  }

  const excludedTxIds =
    options.excludeTransactionIds && options.excludeTransactionIds.length > 0
      ? [...new Set(options.excludeTransactionIds.filter((id) => isUuid(id)))]
      : [];
  const excludedDocIds =
    options.excludeDocumentIds && options.excludeDocumentIds.length > 0
      ? [...new Set(options.excludeDocumentIds.filter((id) => isUuid(id)))]
      : [];

  const snapshotRes = await tx.client.query<{
    accounts_json: AccountBalanceSnapshotRow[];
    reserves_json: BusinessReserveDbRow[];
    payments_json: ReservePaymentDbRow[];
  }>(
    `WITH accs AS MATERIALIZED (
       SELECT
         a.id,
         a.currency,
         a.opening_state,
         a.revision::text AS revision,
         CASE
           WHEN a.opening_state = 'unknown' THEN NULL
           WHEN $4::date < a.opening_balance_on THEN 0::bigint
           ELSE a.opening_balance_minor + COALESCE(
             (
               SELECT SUM(t.amount_minor)
               FROM public.transactions AS t
               WHERE t.workspace_id = a.workspace_id
                 AND t.scope_id = a.scope_id
                 AND t.account_id = a.id
                 AND t.status = 'posted'
                 AND t.voided_at IS NULL
                 AND t.booked_on >= a.opening_balance_on
                 AND t.booked_on <= $4::date${
                   excludedTxIds.length > 0
                     ? "\n                 AND NOT (t.id = ANY($5::uuid[]))"
                     : ""
                 }
             ),
             0::bigint
           )
         END::text AS balance_minor
       FROM public.accounts AS a
       WHERE a.archived_at IS NULL
         AND a.scope_id = ANY($1::uuid[])
       ORDER BY a.created_at ASC, a.id ASC
     ),
     reserves_cte AS MATERIALIZED (
       SELECT
         br.id,
         br.workspace_id,
         br.scope_id,
         br.owner_user_id,
         br.visibility,
         br.profile_id,
         br.kind,
         br.due_on::text AS due_on,
         br.amount_minor::text AS amount_minor,
         COALESCE(
           (
             SELECT SUM(rp.allocated_minor)
             FROM public.reserve_payments AS rp
             JOIN public.transactions AS t
               ON t.workspace_id = rp.workspace_id
              AND t.scope_id = rp.scope_id
              AND t.id = rp.transaction_id
             WHERE rp.workspace_id = br.workspace_id
               AND rp.scope_id = br.scope_id
               AND rp.reserve_id = br.id
               AND t.status = 'posted'
               AND t.voided_at IS NULL
               AND t.booked_on <= $4::date${
                 excludedTxIds.length > 0
                   ? "\n               AND NOT (t.id = ANY($5::uuid[]))"
                   : ""
               }
           ),
           0
         )::text AS paid_minor,
         br.currency,
         br.source,
         br.revision::text AS revision
       FROM public.business_reserves AS br
       JOIN public.business_profiles AS bp
         ON bp.workspace_id = br.workspace_id
        AND bp.scope_id = br.scope_id
        AND bp.id = br.profile_id
       WHERE br.scope_id = ANY($1::uuid[])
         AND (
           (bp.period_start < $3::date AND bp.period_end > $2::date)
           OR (br.due_on >= $2::date AND br.due_on < $3::date)
         )
       ORDER BY br.due_on ASC, br.kind ASC, br.id ASC
     ),
     payments_cte AS MATERIALIZED (
       SELECT
         rp.id,
         rp.reserve_id,
         rp.transaction_id,
         rp.allocated_minor::text AS allocated_minor,
         rp.created_at,
         rp.revision::text AS revision
       FROM public.reserve_payments AS rp
       JOIN reserves_cte AS r
         ON r.workspace_id = rp.workspace_id
        AND r.scope_id = rp.scope_id
        AND r.id = rp.reserve_id
       JOIN public.transactions AS t
         ON t.workspace_id = rp.workspace_id
        AND t.scope_id = rp.scope_id
        AND t.id = rp.transaction_id
       WHERE rp.scope_id = ANY($1::uuid[])
         AND t.status = 'posted'
         AND t.voided_at IS NULL
         AND t.booked_on <= $4::date${
           excludedTxIds.length > 0
             ? "\n         AND NOT (t.id = ANY($5::uuid[]))"
             : ""
         }
       ORDER BY rp.created_at ASC, rp.id ASC
     )
     SELECT
       COALESCE((SELECT json_agg(row_to_json(accs)) FROM accs), '[]'::json) AS accounts_json,
       COALESCE((SELECT json_agg(row_to_json(reserves_cte)) FROM reserves_cte), '[]'::json) AS reserves_json,
       COALESCE((SELECT json_agg(row_to_json(payments_cte)) FROM payments_cte), '[]'::json) AS payments_json`,
    excludedTxIds.length > 0
      ? [[...scopeIds], from, to, effectiveAsOf, excludedTxIds]
      : [[...scopeIds], from, to, effectiveAsOf],
  );
  const snapRow = snapshotRes.rows[0];
  const accountRows = snapRow?.accounts_json ?? [];
  const reserveRows = snapRow?.reserves_json ?? [];
  const paymentRows = snapRow?.payments_json ?? [];

  let totalBalanceMinor = 0n;
  for (const acc of accountRows) {
    const accCurrency = normalizeCurrency(acc.currency);
    if (acc.opening_state === "unknown" || acc.balance_minor === null) {
      missing.push(`unknown_opening_balance:${acc.id}`);
      continue;
    }
    if (accCurrency !== baseCurrency) {
      missing.push(`foreign_account_currency:${acc.id}:${accCurrency}`);
      continue;
    }
    totalBalanceMinor += assertPgBigInt(
      BigInt(acc.balance_minor),
      "account.balance_minor",
    );
    sources.push({
      id: `account:${acc.id}`,
      day: effectiveAsOf,
      version: `rev:${acc.revision}`,
    });
  }

  // 2. Business profiles overlapping this period
  const profilesRes = await tx.client.query<BusinessProfileDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       period_start::text AS period_start,
       period_end::text AS period_end,
       mode, form, vat_status, parameters, version, confirmed_at,
       revision::text AS revision
     FROM public.business_profiles
     WHERE scope_id = ANY($1::uuid[])
       AND period_start < $3::date
       AND period_end > $2::date
     ORDER BY period_start ASC, created_at ASC, id ASC`,
    [[...scopeIds], from, to],
  );
  const profileRows = profilesRes.rows;
  for (const p of profileRows) {
    sources.push({
      id: `business_profile:${p.id}`,
      day: assertIsoDay(String(p.period_start).slice(0, 10)),
      version: `${p.version}:rev:${p.revision}`,
    });
  }

  const countedReserveIds = new Set<string>(reserveRows.map((r) => r.id));

  const reserveComponents: Array<{
    readonly kind: ReserveKind;
    readonly amountMinor: bigint;
    readonly paidMinor: bigint;
  }> = [];
  for (const r of reserveRows) {
    const resCurrency = normalizeCurrency(r.currency);
    if (resCurrency !== baseCurrency) {
      missing.push(`foreign_reserve_currency:${r.id}:${resCurrency}`);
      continue;
    }
    reserveComponents.push({
      kind: r.kind,
      amountMinor: BigInt(r.amount_minor),
      paidMinor: BigInt(r.paid_minor),
    });
    sources.push({
      id: `business_reserve:${r.id}`,
      day: assertIsoDay(String(r.due_on).slice(0, 10)),
      version: `${r.source}:rev:${r.revision}`,
    });
  }
  for (const p of paymentRows) {
    sources.push({
      id: `reserve_payment:${p.id}`,
      day: assertIsoDay(toIsoInstant(p.created_at).slice(0, 10)),
      version: `rev:${p.revision}`,
    });
  }

  // 4. Separate known obligations from Task 11 (`loadDueWithMeta`),
  // excluding reserve-backed occurrences ONLY when their reserve is already counted above.
  let knownMinor = 0n;
  for (const scopeId of scopeIds) {
    const dues = await loadDueWithMeta(
      tx,
      { workspace_id: ws.id, scope_id: scopeId },
      { from, to },
    );
    for (const item of dues) {
      if (
        item.businessReserveId !== null &&
        countedReserveIds.has(item.businessReserveId)
      ) {
        continue;
      }
      if (item.state !== "planned") continue;
      if (item.amount.minor >= 0n) continue;
      const itemCurrency = normalizeCurrency(item.amount.currency);
      if (itemCurrency !== baseCurrency) {
        missing.push(`foreign_known_obligation:${item.key}:${itemCurrency}`);
        continue;
      }
      knownMinor += -item.amount.minor;
      sources.push({
        id: `obligation:${item.source}:${item.sourceId}`,
        day: item.due,
        version: item.revision ? `rev:${item.revision}` : "projected",
      });
    }
  }

  // 5. Business invoices & pending/unconfirmed archive documents in period
  const invRes = await tx.client.query<BusinessInvoiceJoinedRow>(
    `SELECT
       bi.id,
       bi.document_id,
       bi.scope_id,
       bi.visibility,
       bi.direction,
       bi.invoice_number,
       bi.issued_on::text AS issued_on,
       bi.corrects_id,
       bi.confirmed_at,
       d.original_filename,
       d.currency,
       d.net_minor::text AS net_minor,
       d.vat_minor::text AS vat_minor,
       d.total_minor::text AS total_minor,
       d.counterparty_tax_id,
       bi.revision::text AS revision
     FROM public.business_invoices AS bi
     JOIN public.documents AS d
       ON d.workspace_id = bi.workspace_id
      AND d.scope_id = bi.scope_id
      AND d.id = bi.document_id
     WHERE bi.scope_id = ANY($1::uuid[])
       AND d.status = 'ready'
       AND (
         COALESCE(bi.issued_on, d.captured_on) IS NULL
         OR (
           COALESCE(bi.issued_on, d.captured_on) >= $2::date
           AND COALESCE(bi.issued_on, d.captured_on) < $3::date
         )
       )
     ORDER BY COALESCE(bi.issued_on, d.captured_on) ASC NULLS LAST, bi.created_at ASC, bi.id ASC`,
    [[...scopeIds], from, to],
  );
  const invoices = invRes.rows.map(mapInvoiceDto);

  const pendingRes = await tx.client.query<{
    id: string;
    doc_type: "receipt" | "invoice" | "bill";
    original_filename: string | null;
    captured_on: string | null;
    currency: string | null;
    total_minor: string | null;
  }>(
    `SELECT
       d.id,
       d.doc_type,
       d.original_filename,
       d.captured_on::text AS captured_on,
       d.currency,
       d.total_minor::text AS total_minor
     FROM public.documents AS d
     LEFT JOIN public.business_invoices AS bi
       ON bi.workspace_id = d.workspace_id
      AND bi.scope_id = d.scope_id
      AND bi.document_id = d.id
     WHERE d.scope_id = ANY($1::uuid[])
       AND d.status = 'ready'${
         excludedDocIds.length > 0
           ? "\n       AND NOT (d.id = ANY($4::uuid[]))"
           : ""
       }
       AND (
         d.captured_on IS NULL
         OR (d.captured_on >= $2::date AND d.captured_on < $3::date)
       )
       AND (
         (d.doc_type = 'invoice' AND (bi.id IS NULL OR bi.confirmed_at IS NULL))
         OR (
           d.doc_type IN ('receipt', 'bill')
           AND NOT EXISTS (
             SELECT 1
             FROM public.document_transaction_links AS dl
             WHERE dl.workspace_id = d.workspace_id
               AND dl.scope_id = d.scope_id
               AND dl.document_id = d.id
           )
         )
       )
     ORDER BY d.captured_on ASC NULLS LAST, d.created_at ASC, d.id ASC`,
    excludedDocIds.length > 0
      ? [[...scopeIds], from, to, excludedDocIds]
      : [[...scopeIds], from, to],
  );
  const pendingDocuments: PendingBusinessDocumentDto[] = pendingRes.rows.map(
    (d) => ({
      documentId: d.id,
      docType: d.doc_type,
      originalFilename: d.original_filename,
      capturedOn: d.captured_on
        ? assertIsoDay(String(d.captured_on).slice(0, 10))
        : null,
      currency: d.currency ? normalizeCurrency(d.currency) : null,
      totalMinor: d.total_minor !== null ? BigInt(d.total_minor).toString() : null,
    }),
  );

  const value = computeBusinessReserves({
    balance: totalBalanceMinor,
    reserves: reserveComponents,
    known: knownMinor,
    pendingDocuments: pendingDocuments.length,
  });

  return {
    report: {
      value,
      period: { from, to },
      currency: baseCurrency,
      complete: missing.length === 0,
      missing,
      sources,
      asOf: effectiveAsOf,
      version: BUSINESS_RESERVES_CALC_VERSION,
      assumptions,
    },
    profile: profileRows[0] ? mapProfileDto(profileRows[0]) : null,
    reserves: reserveRows.map(mapReserveDto),
    payments: paymentRows.map(mapPaymentDto),
    invoices,
    pendingDocuments,
  };
}

/**
 * Public M3v2-56 contract: calculates exact business reserves, unpaid ZUS/PIT/VAT,
 * separate known obligations, available funds, and pending documents count for `period`.
 */
export async function getBusinessReserves(
  tx: Tx,
  period: Period,
  options: GetBusinessReservesOptions = {},
): Promise<CalculationReport<Reserves>> {
  const bundle = await loadBusinessReservesBundle(tx, period, options);
  return bundle.report;
}

export async function upsertBusinessReservesForPeriod(
  tx: Tx,
  period: Period,
  input: PutBusinessReservesBodyDto,
  auditOptions?: ReservesAuditOptions,
): Promise<BusinessReservesResponseDto> {
  const ws = await assertBusinessWorkspaceMeta(tx);
  const caller = await assertWriterRole(tx);
  const callerCtx: Ctx = {
    workspace_id: caller.workspaceId,
    user_id: caller.userId,
    role: caller.role,
  };
  const visibility: Visibility = input.visibility ?? "shared";
  const scope = await resolveTargetScope(tx, callerCtx, visibility);
  const currency = normalizeCurrency(input.currency ?? ws.base_currency);
  const mode = input.mode ?? "manual";
  const parameters = input.parameters ?? {};
  const confirmed = input.confirmed ?? true;

  // Validate reserve items and compute manual amounts (either explicit amountMinor or rateBps * baseMinor / 10000)
  const resolvedItems: Array<{
    readonly kind: ReserveKind;
    readonly dueOn: Day;
    readonly amountMinor: bigint;
  }> = [];
  const seenKeys = new Set<string>();
  for (const item of input.reserves) {
    if (!isReserveKind(item.kind)) {
      throw new ValidationError(`Invalid reserve kind: ${String(item.kind)}`, {
        code: "INVALID_RESERVE_KIND",
      });
    }
    const dueOn = assertIsoDay(item.dueOn);
    const dedupKey = `${item.kind}:${dueOn}`;
    if (seenKeys.has(dedupKey)) {
      throw new ValidationError(
        `Duplicate reserve entry for ${item.kind} due on ${dueOn}`,
        { code: "DUPLICATE_RESERVE_ENTRY" },
      );
    }
    seenKeys.add(dedupKey);

    let amountMinor: bigint;
    if (item.amountMinor !== undefined) {
      amountMinor = assertPgBigInt(BigInt(item.amountMinor), "reserve.amountMinor");
    } else if (item.rateBps !== undefined && item.baseMinor !== undefined) {
      const base = assertPgBigInt(BigInt(item.baseMinor), "reserve.baseMinor");
      amountMinor = roundRatio(base * BigInt(item.rateBps), 10_000n);
    } else {
      throw new ValidationError(
        "Each reserve item must specify amountMinor or both rateBps and baseMinor",
        { code: "INVALID_RESERVE_AMOUNT" },
      );
    }
    if (amountMinor < 0n) {
      throw new ValidationError("Reserve amount cannot be negative", {
        code: "INVALID_RESERVE_AMOUNT",
      });
    }
    resolvedItems.push({ kind: item.kind, dueOn, amountMinor });
  }

  // Upsert profile for (scope, period.from, period.to)
  const profileRes = await tx.client.query<BusinessProfileDbRow>(
    `INSERT INTO public.business_profiles (
       workspace_id, scope_id, owner_user_id, visibility,
       period_start, period_end, mode, form, vat_status,
       parameters, version, confirmed_at
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::date, $6::date, $7::text, $8::text, $9::text,
       $10::jsonb, $11::text, CASE WHEN $12::boolean THEN now() ELSE NULL END
     )
     ON CONFLICT (workspace_id, scope_id, period_start, period_end)
     DO UPDATE SET
       mode = EXCLUDED.mode,
       form = COALESCE(EXCLUDED.form, public.business_profiles.form),
       vat_status = COALESCE(EXCLUDED.vat_status, public.business_profiles.vat_status),
       parameters = EXCLUDED.parameters,
       version = EXCLUDED.version,
       confirmed_at = CASE WHEN $12::boolean THEN COALESCE(public.business_profiles.confirmed_at, now()) ELSE NULL END,
       updated_at = now(),
       revision = public.business_profiles.revision + 1
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       period_start::text AS period_start,
       period_end::text AS period_end,
       mode, form, vat_status, parameters, version, confirmed_at,
       revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      period.from,
      period.to,
      mode,
      input.form ?? null,
      input.vatStatus ?? null,
      JSON.stringify(parameters),
      BUSINESS_MANUAL_PROFILE_VERSION,
      confirmed,
    ],
  );
  const profileRow = profileRes.rows[0]!;

  await reconcileProfileReserves(
    tx,
    scope,
    profileRow.id,
    resolvedItems.map((item) => ({
      kind: item.kind,
      dueOn: item.dueOn,
      amountMinor: item.amountMinor,
      currency,
      source: mode,
    })),
  );

  scheduleReservesAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.BUSINESS_RESERVES_UPSERT,
    result: "success",
    scope,
  });

  const bundle = await loadBusinessReservesBundle(tx, period);
  return {
    period,
    profile: bundle.profile,
    reserves: bundle.reserves,
    payments: bundle.payments,
    invoices: bundle.invoices,
    pendingDocuments: bundle.pendingDocuments,
    report: serializeReportDto(bundle.report),
  };
}

export async function recordReservePayment(
  tx: Tx,
  reserveId: Id,
  input: CreateReservePaymentBodyDto,
  auditOptions?: ReservesAuditOptions,
): Promise<ReservePaymentResponseDto> {
  if (!isUuid(reserveId)) {
    throw new ValidationError("Invalid reserve identifier", {
      code: "INVALID_RESERVE_ID",
    });
  }
  await assertBusinessWorkspaceMeta(tx);
  const caller = await assertWriterRole(tx);
  const allocatedMinor = assertPgBigInt(
    BigInt(input.allocatedMinor),
    "reserve_payments.allocated_minor",
  );
  if (allocatedMinor <= 0n) {
    throw new ValidationError("Allocated payment minor must be positive", {
      code: "INVALID_ALLOCATION_AMOUNT",
    });
  }

  // Consistent lock order with DB trigger (transactions -> business_reserves) when linking an existing transaction
  let prelockedTxRow: {
    id: string;
    scope_id: string;
    amount_minor: string;
    currency: string;
    status: string;
    voided_at: Date | string | null;
    posting_kind: string;
    owner_transfer: boolean;
  } | null = null;
  if (!input.bookTransaction) {
    const preTxRes = await tx.client.query<{
      id: string;
      scope_id: string;
      amount_minor: string;
      currency: string;
      status: string;
      voided_at: Date | string | null;
      posting_kind: string;
      owner_transfer: boolean;
    }>(
      `SELECT id, scope_id, amount_minor::text AS amount_minor, currency,
              status, voided_at, posting_kind, owner_transfer
       FROM public.transactions
       WHERE id = $1::uuid
       FOR UPDATE`,
      [input.transactionId!],
    );
    prelockedTxRow = preTxRes.rows[0] ?? null;
  }

  // Lock reserve FOR UPDATE
  const reserveRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    profile_id: string;
    kind: ReserveKind;
    due_on: string;
    amount_minor: string;
    currency: string;
    source: "manual" | "calculated";
    period_start: string;
    period_end: string;
    revision: string;
  }>(
    `SELECT
       br.id,
       br.workspace_id,
       br.scope_id,
       br.owner_user_id,
       br.visibility,
       br.profile_id,
       br.kind,
       br.due_on::text AS due_on,
       br.amount_minor::text AS amount_minor,
       br.currency,
       br.source,
       bp.period_start::text AS period_start,
       bp.period_end::text AS period_end,
       br.revision::text AS revision
     FROM public.business_reserves AS br
     JOIN public.business_profiles AS bp
       ON bp.workspace_id = br.workspace_id
      AND bp.scope_id = br.scope_id
      AND bp.id = br.profile_id
     WHERE br.id = $1::uuid
     FOR UPDATE OF br`,
    [reserveId],
  );
  const reserve = reserveRes.rows[0];
  if (!reserve) {
    throw new NotFoundError("Business reserve not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const scope: Scope = {
    workspace_id: reserve.workspace_id,
    scope_id: reserve.scope_id,
    owner_user_id: reserve.owner_user_id,
    visibility: reserve.visibility,
  };
  const reserveAmount = BigInt(reserve.amount_minor);
  const reserveCurrency = normalizeCurrency(reserve.currency);

  // Check remaining unpaid on reserve before booking a new transaction
  const paidRes = await tx.client.query<{ paid_minor: string }>(
    `SELECT COALESCE(SUM(allocated_minor), 0)::text AS paid_minor
     FROM public.reserve_payments
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND reserve_id = $3::uuid`,
    [reserve.workspace_id, reserve.scope_id, reserve.id],
  );
  const alreadyPaid = BigInt(paidRes.rows[0]?.paid_minor ?? "0");
  if (alreadyPaid + allocatedMinor > reserveAmount) {
    throw new ConflictError(
      "Reserve payment allocation exceeds remaining unpaid reserve balance",
      {
        code: "RESERVE_PAYMENT_EXCEEDS_RESERVE",
        details: {
          reserveId: reserve.id,
          remainingMinor: (reserveAmount - alreadyPaid).toString(),
          requestedMinor: allocatedMinor.toString(),
        },
      },
    );
  }

  let transactionId: Id;
  if (input.bookTransaction) {
    assertNoCardSecretsInText(input.bookTransaction.payee, "bookTransaction.payee");
    assertNoCardSecretsInText(
      input.bookTransaction.title ?? null,
      "bookTransaction.title",
    );
    const callerCtx: Ctx = {
      workspace_id: caller.workspaceId,
      user_id: caller.userId,
      role: caller.role,
    };
    const createdTx = await createTransaction(tx, callerCtx, {
      accountId: input.bookTransaction.accountId,
      bookedOn: assertIsoDay(input.bookTransaction.bookedOn),
      amountMinor: (-allocatedMinor).toString(),
      payee: input.bookTransaction.payee,
      ...(input.bookTransaction.title !== undefined
        ? { title: input.bookTransaction.title }
        : {}),
      ...(input.bookTransaction.categoryId !== undefined
        ? { categoryId: input.bookTransaction.categoryId }
        : {}),
      source: "business_reserve_payment",
    });
    if (createdTx.scopeId !== reserve.scope_id) {
      throw new ConflictError(
        "Booked payment account must belong to the same scope as the business reserve",
        { code: "SCOPE_MISMATCH" },
      );
    }
    if (normalizeCurrency(createdTx.currency) !== reserveCurrency) {
      throw new ConflictError(
        "Booked payment account currency must match business reserve currency",
        { code: "CURRENCY_MISMATCH" },
      );
    }
    transactionId = createdTx.id;
  } else {
    transactionId = input.transactionId!;
    const txRow = prelockedTxRow;
    if (!txRow || txRow.scope_id !== reserve.scope_id) {
      throw new NotFoundError("Transaction not found in reserve scope", {
        code: "NOT_FOUND",
      });
    }
    if (txRow.status !== "posted" || txRow.voided_at !== null) {
      throw new ConflictError("Cannot allocate a voided transaction to a reserve", {
        code: "TRANSACTION_VOIDED",
      });
    }
    if (txRow.posting_kind !== "ordinary" || txRow.owner_transfer) {
      throw new ConflictError(
        "Only ordinary non-owner-transfer outflows can be allocated to a business reserve",
        { code: "INVALID_RESERVE_PAYMENT_TRANSACTION" },
      );
    }
    const txAmount = BigInt(txRow.amount_minor);
    if (txAmount >= 0n) {
      throw new ConflictError(
        "Reserve payment transaction must be an outflow (negative amount)",
        { code: "INVALID_RESERVE_PAYMENT_TRANSACTION" },
      );
    }
    if (normalizeCurrency(txRow.currency) !== reserveCurrency) {
      throw new ConflictError(
        "Transaction currency does not match business reserve currency",
        { code: "CURRENCY_MISMATCH" },
      );
    }

    const linkedCostRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.business_cost_allocations
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
       LIMIT 1`,
      [reserve.workspace_id, reserve.scope_id, transactionId],
    );
    if (linkedCostRes.rows.length > 0) {
      throw new ConflictError(
        "Transaction is already allocated to a business cost and cannot also settle a business reserve",
        { code: "LINKED_BUSINESS_COST_ALLOCATION" },
      );
    }

    const linkedPairRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.transfer_pairs
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND status = 'confirmed'
         AND (left_transaction_id = $3::uuid OR right_transaction_id = $3::uuid)
       LIMIT 1`,
      [reserve.workspace_id, reserve.scope_id, transactionId],
    );
    if (linkedPairRes.rows.length > 0) {
      throw new ConflictError(
        "Confirmed internal transfer transactions cannot be allocated to a business reserve",
        { code: "TRANSFER_PAIR_CONFLICT" },
      );
    }

    const dupRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.reserve_payments
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND reserve_id = $3::uuid
         AND transaction_id = $4::uuid
       LIMIT 1`,
      [reserve.workspace_id, reserve.scope_id, reserve.id, transactionId],
    );
    if (dupRes.rows.length > 0) {
      throw new ConflictError(
        "Transaction is already allocated to this business reserve",
        { code: "DUPLICATE_RESERVE_PAYMENT" },
      );
    }

    const txUsedRes = await tx.client.query<{ used_minor: string }>(
      `SELECT COALESCE(SUM(allocated_minor), 0)::text AS used_minor
       FROM public.reserve_payments
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid`,
      [reserve.workspace_id, reserve.scope_id, transactionId],
    );
    const txUsed = BigInt(txUsedRes.rows[0]?.used_minor ?? "0");
    if (txUsed + allocatedMinor > -txAmount) {
      throw new ConflictError(
        "Reserve payment allocation exceeds remaining transaction outflow amount",
        {
          code: "RESERVE_PAYMENT_EXCEEDS_TRANSACTION",
          details: {
            transactionId,
            availableMinor: (-txAmount - txUsed).toString(),
            requestedMinor: allocatedMinor.toString(),
          },
        },
      );
    }
  }

  let paymentRow: ReservePaymentDbRow;
  try {
    const ins = await tx.client.query<ReservePaymentDbRow>(
      `INSERT INTO public.reserve_payments (
         workspace_id, scope_id, owner_user_id, visibility,
         reserve_id, transaction_id, allocated_minor
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::uuid, $7::bigint
       )
       RETURNING
         id, reserve_id, transaction_id,
         allocated_minor::text AS allocated_minor,
         created_at, revision::text AS revision`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        reserve.id,
        transactionId,
        allocatedMinor.toString(),
      ],
    );
    paymentRow = ins.rows[0]!;
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? (err as { code?: unknown }).code
        : null;
    if (code === "23505" || code === "23P01") {
      throw new ConflictError(
        "Payment transaction cannot be allocated to this business reserve",
        { code: "RESERVE_PAYMENT_CONFLICT" },
      );
    }
    throw err;
  }

  const newPaid = alreadyPaid + allocatedMinor;
  await syncReserveFlowOccurrence(tx, {
    scope,
    reserveId: reserve.id,
    dueOn: assertIsoDay(String(reserve.due_on).slice(0, 10)),
    currency: reserveCurrency,
    amountMinor: reserveAmount,
    paidMinor: newPaid,
    latestTransactionId: transactionId,
  });

  scheduleReservesAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.BUSINESS_RESERVE_PAYMENT_CREATE,
    result: "success",
    scope,
  });

  const period: Period = {
    from: assertIsoDay(String(reserve.period_start).slice(0, 10)),
    to: assertIsoDay(String(reserve.period_end).slice(0, 10)),
  };
  const bundle = await loadBusinessReservesBundle(tx, period);
  const updatedReserve = bundle.reserves.find((r) => r.id === reserve.id) ?? {
    id: reserve.id,
    profileId: reserve.profile_id,
    scopeId: reserve.scope_id,
    visibility: reserve.visibility,
    kind: reserve.kind,
    dueOn: assertIsoDay(String(reserve.due_on).slice(0, 10)),
    amountMinor: reserveAmount.toString(),
    paidMinor: newPaid.toString(),
    unpaidMinor: (reserveAmount - newPaid).toString(),
    currency: reserveCurrency,
    source: reserve.source,
    revision: reserve.revision,
  };

  return {
    payment: mapPaymentDto(paymentRow),
    reserve: updatedReserve,
    report: serializeReportDto(bundle.report),
  };
}

export async function confirmBusinessInvoice(
  tx: Tx,
  documentId: Id,
  input: PutBusinessInvoiceBodyDto,
  auditOptions?: ReservesAuditOptions,
): Promise<BusinessInvoiceResponseDto> {
  if (!isUuid(documentId)) {
    throw new ValidationError("Invalid document identifier", {
      code: "INVALID_DOCUMENT_ID",
    });
  }
  await assertBusinessWorkspaceMeta(tx);
  const caller = await assertWriterRole(tx);

  assertNoCardSecretsInText(input.invoiceNumber ?? null, "invoiceNumber");
  assertNoCardSecretsInText(input.counterpartyTaxId ?? null, "counterpartyTaxId");

  const docRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    doc_type: string;
    status: string;
    original_filename: string | null;
    currency: string | null;
    net_minor: string | null;
    vat_minor: string | null;
    vat_rate_bps: number | null;
    total_minor: string | null;
    counterparty_tax_id: string | null;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            doc_type, status, original_filename, currency,
            net_minor::text AS net_minor,
            vat_minor::text AS vat_minor,
            vat_rate_bps,
            total_minor::text AS total_minor,
            counterparty_tax_id
     FROM public.documents
     WHERE id = $1::uuid
     FOR UPDATE`,
    [documentId],
  );
  const doc = docRes.rows[0];
  if (!doc || doc.status !== "ready") {
    throw new NotFoundError("Ready document not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (doc.doc_type !== "invoice") {
    throw new ValidationError(
      "Business invoice classification requires a document with doc_type = 'invoice'",
      { code: "DOCUMENT_NOT_INVOICE" },
    );
  }

  const scope: Scope = {
    workspace_id: doc.workspace_id,
    scope_id: doc.scope_id,
    owner_user_id: doc.owner_user_id,
    visibility: doc.visibility,
  };

  // Check existing business_invoices row and protect original invoices referenced by a correction
  const existingRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.business_invoices
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid
     FOR UPDATE`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );
  const existingInv = existingRes.rows[0];
  if (existingInv) {
    const childCorrRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.business_invoices
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND corrects_id = $3::uuid
       LIMIT 1`,
      [doc.workspace_id, doc.scope_id, existingInv.id],
    );
    if (childCorrRes.rows.length > 0) {
      throw new ConflictError(
        "Original invoice already has a linked correction and cannot be overwritten",
        {
          code: "INVOICE_LOCKED_BY_CORRECTION",
          details: {
            invoiceId: existingInv.id,
            correctionId: childCorrRes.rows[0]!.id,
          },
        },
      );
    }
  }

  if (input.correctsId) {
    if (existingInv && existingInv.id === input.correctsId) {
      throw new ConflictError("An invoice cannot correct itself", {
        code: "INVOICE_SELF_CORRECTION",
      });
    }
    const parentRes = await tx.client.query<{
      id: string;
      direction: string;
    }>(
      `SELECT id, direction
       FROM public.business_invoices
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       FOR SHARE`,
      [doc.workspace_id, doc.scope_id, input.correctsId],
    );
    const parent = parentRes.rows[0];
    if (!parent) {
      throw new NotFoundError("Corrected parent invoice not found in scope", {
        code: "NOT_FOUND",
      });
    }
    if (parent.direction !== input.direction) {
      throw new ConflictError(
        "Correction invoice direction must match the corrected original invoice",
        { code: "INVOICE_DIRECTION_MISMATCH" },
      );
    }
  }

  // Optionally synchronize confirmed monetary/tax fields onto the underlying archive document
  const shouldSyncDoc =
    input.netMinor !== undefined ||
    input.vatMinor !== undefined ||
    input.vatRateBps !== undefined ||
    input.totalMinor !== undefined ||
    input.counterpartyTaxId !== undefined ||
    input.currency !== undefined;
  if (shouldSyncDoc) {
    const nextNet =
      input.netMinor !== undefined
        ? input.netMinor === null
          ? null
          : assertPgBigInt(BigInt(input.netMinor), "netMinor").toString()
        : doc.net_minor;
    const nextVat =
      input.vatMinor !== undefined
        ? input.vatMinor === null
          ? null
          : assertPgBigInt(BigInt(input.vatMinor), "vatMinor").toString()
        : doc.vat_minor;
    const nextVatRateBps =
      input.vatRateBps !== undefined ? input.vatRateBps : doc.vat_rate_bps;
    const nextTotal =
      input.totalMinor !== undefined
        ? input.totalMinor === null
          ? null
          : assertPgBigInt(BigInt(input.totalMinor), "totalMinor").toString()
        : doc.total_minor;
    const nextCounterpartyTaxId =
      input.counterpartyTaxId !== undefined
        ? input.counterpartyTaxId
        : doc.counterparty_tax_id;
    const nextCurrency =
      input.currency !== undefined
        ? input.currency === null
          ? null
          : normalizeCurrency(input.currency)
        : doc.currency;

    await tx.client.query(
      `UPDATE public.documents
       SET net_minor = $2::bigint,
           vat_minor = $3::bigint,
           vat_rate_bps = $4::integer,
           total_minor = $5::bigint,
           counterparty_tax_id = $6::text,
           currency = $7::char(3),
           updated_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid`,
      [
        doc.id,
        nextNet,
        nextVat,
        nextVatRateBps,
        nextTotal,
        nextCounterpartyTaxId,
        nextCurrency,
      ],
    );
  }

  const confirmed = input.confirmed ?? true;
  if (input.direction !== "purchase" || !confirmed) {
    const linkedAllocRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.business_cost_allocations
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND document_id = $3::uuid
       LIMIT 1`,
      [doc.workspace_id, doc.scope_id, doc.id],
    );
    if (linkedAllocRes.rows.length > 0) {
      throw new ConflictError(
        "Business invoice linked to business cost allocations must remain a confirmed purchase invoice",
        {
          code: "LINKED_BUSINESS_COST_ALLOCATION",
          details: { documentId: doc.id, allocationId: linkedAllocRes.rows[0]!.id },
        },
      );
    }
  }

  const issuedOn = input.issuedOn ? assertIsoDay(input.issuedOn) : null;
  let savedId: string;
  try {
    const upsertRes = await tx.client.query<{ id: string }>(
      `INSERT INTO public.business_invoices (
         workspace_id, scope_id, owner_user_id, visibility,
         document_id, direction, invoice_number, issued_on,
         corrects_id, confirmed_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::text, $7::text, $8::date,
         $9::uuid, CASE WHEN $10::boolean THEN now() ELSE NULL END
       )
       ON CONFLICT (workspace_id, scope_id, document_id)
       DO UPDATE SET
         direction = EXCLUDED.direction,
         invoice_number = EXCLUDED.invoice_number,
         issued_on = EXCLUDED.issued_on,
         corrects_id = EXCLUDED.corrects_id,
         confirmed_at = CASE WHEN $10::boolean THEN COALESCE(public.business_invoices.confirmed_at, now()) ELSE NULL END,
         updated_at = now(),
         revision = public.business_invoices.revision + 1
       RETURNING id`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        doc.id,
        input.direction,
        input.invoiceNumber ?? null,
        issuedOn,
        input.correctsId ?? null,
        confirmed,
      ],
    );
    savedId = upsertRes.rows[0]!.id;
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "23P01"
    ) {
      throw new ConflictError(
        "Invoice update conflicts with correction or document invariants",
        { code: "INVOICE_CONFLICT" },
      );
    }
    throw err;
  }

  const joinedRes = await tx.client.query<BusinessInvoiceJoinedRow>(
    `SELECT
       bi.id,
       bi.document_id,
       bi.scope_id,
       bi.visibility,
       bi.direction,
       bi.invoice_number,
       bi.issued_on::text AS issued_on,
       bi.corrects_id,
       bi.confirmed_at,
       d.original_filename,
       d.currency,
       d.net_minor::text AS net_minor,
       d.vat_minor::text AS vat_minor,
       d.total_minor::text AS total_minor,
       d.counterparty_tax_id,
       bi.revision::text AS revision
     FROM public.business_invoices AS bi
     JOIN public.documents AS d
       ON d.workspace_id = bi.workspace_id
      AND d.scope_id = bi.scope_id
      AND d.id = bi.document_id
     WHERE bi.id = $1::uuid
     LIMIT 1`,
    [savedId],
  );

  scheduleReservesAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.BUSINESS_INVOICE_CONFIRM,
    result: "success",
    scope,
  });

  return {
    invoice: mapInvoiceDto(joinedRes.rows[0]!),
  };
}

function serializeEstimateReportDto(
  report: CalculationReport<Record<ReserveKind, bigint>>,
): BusinessEstimateReportDto {
  return {
    value: report.value
      ? {
          zus: report.value.zus.toString(),
          pit: report.value.pit.toString(),
          vat: report.value.vat.toString(),
        }
      : null,
    period: report.period,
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
  };
}

function serializeEstimateBreakdownDto(
  b: BusinessEstimateBreakdown,
): BusinessEstimateBreakdownDto {
  return {
    profileId: b.profileId,
    ruleVersion: b.ruleVersion,
    year: b.year,
    form: b.form,
    vatStatus: b.vatStatus,
    zusProfile: b.zusProfile,
    socialTotalMinor: b.socialTotalMinor.toString(),
    deductibleSocialMinor: b.deductibleSocialMinor.toString(),
    nonDeductibleFpFsMinor: b.nonDeductibleFpFsMinor.toString(),
    healthMinor: b.healthMinor.toString(),
    deductibleHealthMinor: b.deductibleHealthMinor.toString(),
    cumulativeRevenueMinor: b.cumulativeRevenueMinor.toString(),
    taxableBaseRawMinor: b.taxableBaseRawMinor.toString(),
    taxableBaseMinor: b.taxableBaseMinor.toString(),
    cumulativePitMinor: b.cumulativePitMinor.toString(),
    priorAdvancesMinor: b.priorAdvancesMinor.toString(),
    pitCorrectionMinor: b.pitCorrectionMinor.toString(),
    outputVatMinor: b.outputVatMinor.toString(),
    inputVatMinor: b.inputVatMinor.toString(),
    vatCarryInMinor: b.vatCarryInMinor.toString(),
    vatCorrectionMinor: b.vatCorrectionMinor.toString(),
    vatDueMinor: b.vatDueMinor.toString(),
    vatCarryForwardMinor: b.vatCarryForwardMinor.toString(),
    settledPayments: {
      zus: b.settledPayments.zus.toString(),
      pit: b.settledPayments.pit.toString(),
      vat: b.settledPayments.vat.toString(),
    },
    legalSources: b.legalSources.map((s) => ({
      id: s.id,
      title: s.title,
      url: s.url,
      publishedOn: s.publishedOn,
      verifiedOn: s.verifiedOn,
    })),
  };
}

function defaultPolishDueDate(periodEnd: Day, dayOfMonth: number): Day {
  const ym = periodEnd.slice(0, 7);
  const dd = String(dayOfMonth).padStart(2, "0");
  return assertIsoDay(`${ym}-${dd}`);
}

export async function upsertVerifiedBusinessProfile(
  tx: Tx,
  input: PutBusinessProfileBodyDto,
  auditOptions?: ReservesAuditOptions,
): Promise<BusinessProfileResponseDto> {
  registerPlCountryPack();
  const ws = await assertBusinessWorkspaceMeta(tx);
  const caller = await assertWriterRole(tx);
  const callerCtx: Ctx = {
    workspace_id: caller.workspaceId,
    user_id: caller.userId,
    role: caller.role,
  };
  const visibility: Visibility = input.visibility ?? "shared";
  const scope = await resolveTargetScope(tx, callerCtx, visibility);
  const period = parseBusinessPeriodParam(input.period);
  const countryLower = ws.country.trim().toLowerCase();

  if (isTestOnlyPlBusinessProfile(input.profile)) {
    throw new ValidationError(
      "Synthetic test business profiles are not available in API requests",
      { code: "TEST_PROFILE_FORBIDDEN" },
    );
  }

  if (input.mode === "calculated" && input.confirmed !== true) {
    throw new ValidationError(
      "Calculated business profile requires explicit confirmation of profile parameters",
      { code: "PROFILE_CONFIRMATION_REQUIRED" },
    );
  }

  const availableProfiles: BusinessProfileCatalogItemDto[] =
    countryLower === "pl"
      ? listPlBusinessProfiles({ includeTestOnly: false }).map((p) => ({
          id: p.id,
          version: p.version,
          year: p.year,
          form: p.form,
          vatStatus: p.vatStatus,
          periodicity: p.periodicity,
          zusProfile: p.zusProfile,
          currency: p.currency,
          rateBps: p.rateBps,
          verified: p.verified,
          legalSources: p.legalSources.map((s) => ({
            id: s.id,
            title: s.title,
            url: s.url,
            publishedOn: s.publishedOn,
            verifiedOn: s.verifiedOn,
          })),
        }))
      : [];

  const pack = getPack(countryLower);
  const plBusinessExt = pack?.businessExtensions?.find(
    (ext) => ext.id === "pl-business",
  );

  const businessInput: BusinessInput = {
    period,
    profile: input.profile,
    version: input.version,
    revenue: assertPgBigInt(BigInt(input.revenueMinor), "revenueMinor"),
    cost: assertPgBigInt(BigInt(input.costMinor ?? "0"), "costMinor"),
    outputVat: assertPgBigInt(
      BigInt(input.outputVatMinor ?? "0"),
      "outputVatMinor",
    ),
    inputVat: assertPgBigInt(
      BigInt(input.inputVatMinor ?? "0"),
      "inputVatMinor",
    ),
    social: assertPgBigInt(BigInt(input.socialMinor ?? "0"), "socialMinor"),
    health: assertPgBigInt(BigInt(input.healthMinor ?? "0"), "healthMinor"),
    advances: assertPgBigInt(
      BigInt(input.advancesMinor ?? "0"),
      "advancesMinor",
    ),
    corrections: {
      zus: assertPgBigInt(
        BigInt(input.corrections?.zus ?? "0"),
        "corrections.zus",
      ),
      pit: assertPgBigInt(
        BigInt(input.corrections?.pit ?? "0"),
        "corrections.pit",
      ),
      vat: assertPgBigInt(
        BigInt(input.corrections?.vat ?? "0"),
        "corrections.vat",
      ),
    },
    ...(input.ytdRevenueMinor !== undefined
      ? {
          ytdRevenue: assertPgBigInt(
            BigInt(input.ytdRevenueMinor),
            "ytdRevenueMinor",
          ),
        }
      : {}),
    ...(input.ytdSocialMinor !== undefined
      ? {
          ytdSocial: assertPgBigInt(
            BigInt(input.ytdSocialMinor),
            "ytdSocialMinor",
          ),
        }
      : {}),
    ...(input.ytdHealthMinor !== undefined
      ? {
          ytdHealth: assertPgBigInt(
            BigInt(input.ytdHealthMinor),
            "ytdHealthMinor",
          ),
        }
      : {}),
    ...(input.vatCarryInMinor !== undefined
      ? {
          vatCarryIn: assertPgBigInt(
            BigInt(input.vatCarryInMinor),
            "vatCarryInMinor",
          ),
        }
      : {}),
    ...(input.deriveZusFromProfile !== undefined
      ? { deriveZusFromProfile: input.deriveZusFromProfile }
      : {}),
    ...(input.includeSickness !== undefined
      ? { includeSickness: input.includeSickness }
      : {}),
    ...(input.accidentRateBps !== undefined
      ? { accidentRateBps: BigInt(input.accidentRateBps) }
      : {}),
    ...(input.priorAnnualSocialBaseMinor !== undefined
      ? {
          priorAnnualSocialBase: assertPgBigInt(
            BigInt(input.priorAnnualSocialBaseMinor),
            "priorAnnualSocialBaseMinor",
          ),
        }
      : {}),
    ...(input.confirmedFpFsMinor !== undefined
      ? {
          confirmedFpFsMinor: assertPgBigInt(
            BigInt(input.confirmedFpFsMinor),
            "confirmedFpFsMinor",
          ),
        }
      : {}),
    environment: "production",
  };

  let calcReportDto: BusinessEstimateReportDto;
  let breakdownDto: BusinessEstimateBreakdownDto | null = null;
  let fallbackToManual = input.mode !== "calculated";

  if (input.mode === "manual" || !plBusinessExt) {
    const missing =
      input.mode === "manual"
        ? []
        : [`unsupported_country_business_pack:${ws.country}`];
    calcReportDto = {
      value: null,
      period,
      currency: normalizeCurrency(ws.base_currency),
      complete: false,
      missing,
      sources: [],
      asOf: getTodayInTimeZone(ws.timezone),
      version: BUSINESS_MANUAL_PROFILE_VERSION,
      assumptions: [
        "Manual reserve mode active; no automatic tax rates applied.",
      ],
    };
    fallbackToManual = true;

    const manualProfileRes = await tx.client.query<{ id: string }>(
      `INSERT INTO public.business_profiles (
         workspace_id, scope_id, owner_user_id, visibility,
         period_start, period_end, mode, form, vat_status,
         parameters, version, confirmed_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::date, $6::date, 'manual', NULL, NULL,
         $7::jsonb, $8::text, CASE WHEN $9::boolean THEN now() ELSE NULL END
       )
       ON CONFLICT (workspace_id, scope_id, period_start, period_end)
       DO UPDATE SET
         mode = 'manual',
         parameters = EXCLUDED.parameters,
         version = EXCLUDED.version,
         confirmed_at = CASE WHEN $9::boolean THEN COALESCE(public.business_profiles.confirmed_at, now()) ELSE NULL END,
         updated_at = now(),
         revision = public.business_profiles.revision + 1
       RETURNING id`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        period.from,
        period.to,
        JSON.stringify({
          requestedProfile: input.profile,
          requestedVersion: input.version,
          fallbackReason: missing,
        }),
        BUSINESS_MANUAL_PROFILE_VERSION,
        input.mode === "manual" ? input.confirmed : false,
      ],
    );
    // Retire any superseded calculated reserves when switching to manual mode while preserving paid history
    await reconcileProfileReserves(tx, scope, manualProfileRes.rows[0]!.id, [], {
      retireOnlySource: "calculated",
    });
  } else {
    // Validate through the CountryPack.businessExtensions adapter and compute detailed breakdown
    plBusinessExt.run(businessInput);
    const detailed = estimateBusinessWithBreakdown(businessInput);
    calcReportDto = serializeEstimateReportDto(detailed.report);

    if (detailed.report.complete && detailed.report.value && detailed.breakdown) {
      fallbackToManual = false;
      breakdownDto = serializeEstimateBreakdownDto(detailed.breakdown);

      const profileRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.business_profiles (
           workspace_id, scope_id, owner_user_id, visibility,
           period_start, period_end, mode, form, vat_status,
           parameters, version, confirmed_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::date, $6::date, 'calculated', $7::text, $8::text,
           $9::jsonb, $10::text, now()
         )
         ON CONFLICT (workspace_id, scope_id, period_start, period_end)
         DO UPDATE SET
           mode = 'calculated',
           form = EXCLUDED.form,
           vat_status = EXCLUDED.vat_status,
           parameters = EXCLUDED.parameters,
           version = EXCLUDED.version,
           confirmed_at = now(),
           updated_at = now(),
           revision = public.business_profiles.revision + 1
         RETURNING id`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          period.from,
          period.to,
          detailed.breakdown.form,
          detailed.breakdown.vatStatus,
          JSON.stringify({
            profileId: detailed.breakdown.profileId,
            version: detailed.report.version,
            revenueMinor: input.revenueMinor,
            costMinor: input.costMinor ?? "0",
            outputVatMinor: input.outputVatMinor ?? "0",
            inputVatMinor: input.inputVatMinor ?? "0",
            socialMinor: detailed.breakdown.socialTotalMinor.toString(),
            healthMinor: detailed.breakdown.healthMinor.toString(),
            advancesMinor: input.advancesMinor ?? "0",
            vatCarryInMinor: input.vatCarryInMinor ?? "0",
            vatCarryForwardMinor:
              detailed.breakdown.vatCarryForwardMinor.toString(),
            breakdown: breakdownDto,
          }),
          detailed.report.version,
        ],
      );
      const profileId = profileRes.rows[0]!.id;
      const currency = normalizeCurrency(detailed.report.currency);
      const dueDates: Record<ReserveKind, Day> = {
        zus: input.dueDates?.zus ?? defaultPolishDueDate(period.to, 20),
        pit: input.dueDates?.pit ?? defaultPolishDueDate(period.to, 20),
        vat: input.dueDates?.vat ?? defaultPolishDueDate(period.to, 25),
      };

      await reconcileProfileReserves(
        tx,
        scope,
        profileId,
        (["zus", "pit", "vat"] as const).map((kind) => ({
          kind,
          dueOn: dueDates[kind],
          amountMinor: detailed.report.value![kind],
          currency,
          source: "calculated",
        })),
      );
    } else {
      // Partial / unverified year / unsupported form / missing health -> remain in manual mode, never guess!
      fallbackToManual = true;
      const fallbackProfileRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.business_profiles (
           workspace_id, scope_id, owner_user_id, visibility,
           period_start, period_end, mode, form, vat_status,
           parameters, version, confirmed_at
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::date, $6::date, 'manual', NULL, NULL,
           $7::jsonb, $8::text, NULL
         )
         ON CONFLICT (workspace_id, scope_id, period_start, period_end)
         DO UPDATE SET
           mode = 'manual',
           parameters = EXCLUDED.parameters,
           version = EXCLUDED.version,
           confirmed_at = NULL,
           updated_at = now(),
           revision = public.business_profiles.revision + 1
         RETURNING id`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          period.from,
          period.to,
          JSON.stringify({
            requestedProfile: input.profile,
            requestedVersion: input.version,
            fallbackReason: detailed.report.missing,
          }),
          BUSINESS_MANUAL_PROFILE_VERSION,
        ],
      );
      // Retire obsolete calculated reserves when calculation falls back to manual while keeping manual rows & paid history
      await reconcileProfileReserves(
        tx,
        scope,
        fallbackProfileRes.rows[0]!.id,
        [],
        { retireOnlySource: "calculated" },
      );
    }
  }

  // Audit profile configuration change WITHOUT workspace tax_id
  scheduleReservesAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.BUSINESS_PROFILE_UPDATE,
    result: "success",
    scope,
  });

  const bundle = await loadBusinessReservesBundle(tx, period);
  return {
    period,
    profile: bundle.profile,
    reserves: bundle.reserves,
    payments: bundle.payments,
    invoices: bundle.invoices,
    pendingDocuments: bundle.pendingDocuments,
    report: serializeReportDto(bundle.report),
    calculation: {
      complete: calcReportDto.complete,
      fallbackToManual,
      report: calcReportDto,
      breakdown: breakdownDto,
    },
    availableProfiles,
  };
}

export async function createBusinessCostAllocation(
  tx: Tx,
  input: CreateBusinessCostBodyDto,
  auditOptions?: ReservesAuditOptions,
): Promise<CreateBusinessCostResponseDto> {
  registerPlCountryPack();
  const ws = await assertBusinessWorkspaceMeta(tx);
  const caller = await assertWriterRole(tx);

  if (!input.confirmed) {
    throw new ValidationError(
      "Business cost allocation profile requires explicit confirmation",
      { code: "PROFILE_CONFIRMATION_REQUIRED" },
    );
  }

  const netMinor = assertPgBigInt(BigInt(input.netMinor), "netMinor");
  const vatMinor = assertPgBigInt(BigInt(input.vatMinor), "vatMinor");
  if (netMinor + vatMinor <= 0n) {
    throw new ValidationError("Gross cost amount (net + VAT) must be positive", {
      code: "INVALID_COST_AMOUNT",
    });
  }
  const grossMinor = assertPgBigInt(netMinor + vatMinor, "grossMinor");

  if (input.costCenter) {
    assertNoCardSecretsInText(input.costCenter, "costCenter");
  }

  // Lock & verify target transaction in visible scope
  const txRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    amount_minor: string;
    currency: string;
    status: string;
    voided_at: Date | string | null;
    posting_kind: string;
    owner_transfer: boolean;
    booked_on: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       amount_minor::text AS amount_minor,
       currency,
       status, voided_at, posting_kind, owner_transfer,
       booked_on::text AS booked_on
     FROM public.transactions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [input.transactionId],
  );
  const txRow = txRes.rows[0];
  if (!txRow) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const txCurrency = normalizeCurrency(txRow.currency);
  if (txRow.status !== "posted" || txRow.voided_at !== null) {
    throw new ConflictError(
      "Business cost allocation requires a posted, non-voided transaction",
      { code: "INVALID_COST_TRANSACTION" },
    );
  }
  if (txRow.posting_kind !== "ordinary" || txRow.owner_transfer) {
    throw new ConflictError(
      "Business cost allocation requires an ordinary non-owner-transfer transaction",
      { code: "INVALID_COST_TRANSACTION" },
    );
  }
  if (BigInt(txRow.amount_minor) >= 0n) {
    throw new ValidationError(
      "Business cost allocation requires an outflow transaction",
      { code: "INVALID_COST_TRANSACTION" },
    );
  }

  // Mutual exclusivity with business reserve payments and confirmed internal transfers
  const linkedReserveRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.reserve_payments
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
     LIMIT 1`,
    [txRow.workspace_id, txRow.scope_id, txRow.id],
  );
  if (linkedReserveRes.rows.length > 0) {
    throw new ConflictError(
      "Transaction is already allocated to a business reserve payment and cannot also be counted as a business cost",
      { code: "LINKED_RESERVE_PAYMENT" },
    );
  }

  const linkedPairRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.transfer_pairs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND status = 'confirmed'
       AND (left_transaction_id = $3::uuid OR right_transaction_id = $3::uuid)
     LIMIT 1`,
    [txRow.workspace_id, txRow.scope_id, txRow.id],
  );
  if (linkedPairRes.rows.length > 0) {
    throw new ConflictError(
      "Confirmed internal transfer transactions cannot be allocated as business costs",
      { code: "TRANSFER_PAIR_CONFLICT" },
    );
  }

  // Verify split belongs to same transaction & scope when provided
  if (input.splitId) {
    const splitRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.splits
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
         AND id = $4::uuid
       FOR UPDATE`,
      [txRow.workspace_id, txRow.scope_id, txRow.id, input.splitId],
    );
    if (!splitRes.rows[0]) {
      throw new NotFoundError("Split not found for transaction in scope", {
        code: "NOT_FOUND",
      });
    }
  }

  // Verify document belongs to same scope & is ready when provided
  if (input.documentId) {
    const docRes = await tx.client.query<{
      id: string;
      status: string;
      doc_type: string;
      currency: string | null;
    }>(
      `SELECT id, status, doc_type, currency
       FROM public.documents
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       FOR UPDATE`,
      [txRow.workspace_id, txRow.scope_id, input.documentId],
    );
    const docRow = docRes.rows[0];
    if (!docRow) {
      throw new NotFoundError("Document not found in transaction scope", {
        code: "NOT_FOUND",
      });
    }
    if (docRow.status !== "ready") {
      throw new ConflictError("Document must be in ready state", {
        code: "DOCUMENT_NOT_READY",
      });
    }
    if (
      docRow.currency !== null &&
      normalizeCurrency(docRow.currency) !== txCurrency
    ) {
      throw new ValidationError(
        "Document currency does not match transaction currency",
        { code: "CURRENCY_MISMATCH" },
      );
    }
    if (docRow.doc_type === "invoice") {
      const invCheckRes = await tx.client.query<{
        id: string;
        direction: string;
        confirmed_at: Date | string | null;
      }>(
        `SELECT id, direction, confirmed_at
         FROM public.business_invoices
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND document_id = $3::uuid
         FOR SHARE`,
        [txRow.workspace_id, txRow.scope_id, docRow.id],
      );
      const invRow = invCheckRes.rows[0];
      if (!invRow || invRow.direction !== "purchase" || invRow.confirmed_at === null) {
        throw new ValidationError(
          "Business cost allocation linked to an invoice requires a confirmed purchase invoice classification",
          { code: "UNCONFIRMED_PURCHASE_INVOICE" },
        );
      }
    }
  }

  // Verify asset belongs to same scope when provided
  let assetKind: string | null = null;
  if (input.assetId) {
    const assetRes = await tx.client.query<{
      id: string;
      asset_kind: string;
      archived_at: Date | string | null;
    }>(
      `SELECT id, asset_kind, archived_at
       FROM public.properties
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       FOR UPDATE`,
      [txRow.workspace_id, txRow.scope_id, input.assetId],
    );
    const assetRow = assetRes.rows[0];
    if (!assetRow) {
      throw new NotFoundError("Asset not found in transaction scope", {
        code: "NOT_FOUND",
      });
    }
    if (assetRow.archived_at !== null) {
      throw new ConflictError("Cannot allocate business cost to an archived asset", {
        code: "ASSET_ARCHIVED",
      });
    }
    assetKind = assetRow.asset_kind;
  }

  let profileVersion = "manual-v1";
  let deductibleVatMinor: bigint;
  let kupMinor: bigint;
  let perspectives: BusinessCostPerspectivesDto;
  let legalSources: Array<{
    id: string;
    title: string;
    url: string;
    publishedOn: Day;
    verifiedOn: Day;
  }> = [];
  let effectiveTaxDeductiblePctBps: number | null =
    input.taxDeductiblePctBps ?? null;

  if (input.profileMode === "pl_vehicle_mixed_50_75") {
    if (ws.country.trim().toLowerCase() !== "pl") {
      throw new ValidationError(
        "Polish mixed-use vehicle profile is only available for PL workspaces",
        { code: "UNSUPPORTED_COUNTRY_VEHICLE_PROFILE" },
      );
    }
    if (txCurrency !== "PLN") {
      throw new ValidationError(
        "Polish mixed-use vehicle deduction profile only supports PLN transactions",
        { code: "FOREIGN_CURRENCY_VEHICLE_PROFILE_UNSUPPORTED" },
      );
    }
    if (!input.assetId || assetKind !== "vehicle") {
      throw new ValidationError(
        "Mixed-use vehicle deduction requires a linked vehicle asset",
        { code: "VEHICLE_ASSET_REQUIRED" },
      );
    }
    if (
      !input.vehicleOwnership ||
      !input.expenseKind ||
      !input.vatPayerStatus ||
      !input.pitForm
    ) {
      throw new ValidationError(
        "Mixed-use vehicle profile requires vehicleOwnership, expenseKind, vatPayerStatus, and pitForm",
        { code: "INELIGIBLE_MIXED_VEHICLE_PROFILE" },
      );
    }
    const authoritativeYear = Number(txRow.booked_on.slice(0, 4));
    if (input.year !== undefined && input.year !== authoritativeYear) {
      throw new ValidationError(
        `Cost allocation year (${input.year}) must match transaction booking year (${authoritativeYear})`,
        { code: "YEAR_MISMATCH" },
      );
    }
    const year = authoritativeYear;
    const pack = getPack("pl");
    const ext = pack?.businessExtensions?.find(
      (e) => e.id === "pl-vehicle-mixed-cost",
    );
    const evalInput = {
      year,
      netMinor,
      vatMinor,
      vehicleOwnership: input.vehicleOwnership,
      expenseKind: input.expenseKind,
      vatPayerStatus: input.vatPayerStatus,
      pitForm: input.pitForm,
      confirmed: input.confirmed,
    };
    ext?.run(evalInput);
    const evaluated = evaluateMixedVehicleProfile(evalInput);
    if (!evaluated.eligible || !evaluated.tax || !evaluated.perspectives) {
      throw new ValidationError(
        "Expense does not meet Polish mixed-use vehicle 50% VAT / 75% KUP profile conditions",
        {
          code: "INELIGIBLE_MIXED_VEHICLE_PROFILE",
          details: { reasons: evaluated.reasons },
        },
      );
    }
    profileVersion = evaluated.profileVersion;
    deductibleVatMinor = evaluated.tax.deductibleVat;
    kupMinor = evaluated.tax.kup;
    perspectives = {
      cashflowMinor: evaluated.perspectives.cashflowMinor.toString(),
      deductibleVatMinor: evaluated.perspectives.deductibleVatMinor.toString(),
      costBaseMinor: evaluated.perspectives.costBaseMinor.toString(),
      kupMinor: evaluated.perspectives.kupMinor.toString(),
      economicAfterRecoveredVatMinor:
        evaluated.perspectives.economicAfterRecoveredVatMinor.toString(),
    };
    legalSources = evaluated.legalSources.map((s) => ({
      id: s.id,
      title: s.title,
      url: s.url,
      publishedOn: s.publishedOn,
      verifiedOn: s.verifiedOn,
    }));
    effectiveTaxDeductiblePctBps = evaluated.kupDeductionBps;
  } else {
    deductibleVatMinor = assertPgBigInt(
      BigInt(input.deductibleVatMinor ?? "0"),
      "deductibleVatMinor",
    );
    if (deductibleVatMinor > vatMinor) {
      throw new ValidationError(
        "Deductible VAT cannot exceed total VAT",
        { code: "INVALID_COST_AMOUNT" },
      );
    }
    const costBaseMinor = netMinor + (vatMinor - deductibleVatMinor);
    kupMinor = assertPgBigInt(BigInt(input.kupMinor ?? "0"), "kupMinor");
    if (kupMinor > costBaseMinor) {
      throw new ValidationError(
        "KUP cannot exceed cost base (net + non-deductible VAT)",
        { code: "INVALID_COST_AMOUNT" },
      );
    }
    const built = buildVehicleCostPerspectives({
      gross: grossMinor,
      deductibleVat: deductibleVatMinor,
      costBase: costBaseMinor,
      kup: kupMinor,
    });
    perspectives = {
      cashflowMinor: built.cashflowMinor.toString(),
      deductibleVatMinor: built.deductibleVatMinor.toString(),
      costBaseMinor: built.costBaseMinor.toString(),
      kupMinor: built.kupMinor.toString(),
      economicAfterRecoveredVatMinor:
        built.economicAfterRecoveredVatMinor.toString(),
    };
  }

  let savedRow: {
    id: string;
    scope_id: string;
    visibility: Visibility;
    document_id: string | null;
    transaction_id: string;
    split_id: string | null;
    asset_id: string | null;
    profile_version: string;
    net_minor: string;
    vat_minor: string;
    deductible_vat_minor: string;
    kup_minor: string;
    confirmed_at: Date | string;
    revision: string;
  };
  try {
    const ins = await tx.client.query<typeof savedRow>(
      `INSERT INTO public.business_cost_allocations (
         workspace_id, scope_id, owner_user_id, visibility,
         document_id, transaction_id, split_id, asset_id,
         profile_version, net_minor, vat_minor, deductible_vat_minor, kup_minor,
         confirmed_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::uuid, $7::uuid, $8::uuid,
         $9::text, $10::bigint, $11::bigint, $12::bigint, $13::bigint,
         now()
       )
       RETURNING
         id, scope_id, visibility, document_id, transaction_id, split_id, asset_id,
         profile_version,
         net_minor::text AS net_minor,
         vat_minor::text AS vat_minor,
         deductible_vat_minor::text AS deductible_vat_minor,
         kup_minor::text AS kup_minor,
         confirmed_at,
         revision::text AS revision`,
      [
        txRow.workspace_id,
        txRow.scope_id,
        txRow.owner_user_id,
        txRow.visibility,
        input.documentId ?? null,
        txRow.id,
        input.splitId ?? null,
        input.assetId ?? null,
        profileVersion,
        netMinor.toString(),
        vatMinor.toString(),
        deductibleVatMinor.toString(),
        kupMinor.toString(),
      ],
    );
    savedRow = ins.rows[0]!;
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "23P01"
    ) {
      throw new ConflictError(
        "Business cost allocation exceeds document or transaction outflow limits",
        { code: "BUSINESS_COST_ALLOCATION_CONFLICT" },
      );
    }
    throw err;
  }

  // Record M3v2 transaction cost-deduction metadata (`tax_deductible_pct_bps`, `cost_center`)
  if (
    effectiveTaxDeductiblePctBps !== null ||
    input.costCenter !== undefined
  ) {
    await tx.client.query(
      `UPDATE public.transactions
       SET tax_deductible_pct_bps = COALESCE($4::integer, tax_deductible_pct_bps),
           cost_center = COALESCE($5::text, cost_center),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [
        txRow.workspace_id,
        txRow.scope_id,
        txRow.id,
        effectiveTaxDeductiblePctBps,
        input.costCenter ?? null,
      ],
    );
  }

  const scope: Scope = {
    workspace_id: txRow.workspace_id,
    scope_id: txRow.scope_id,
    owner_user_id: txRow.owner_user_id,
    visibility: txRow.visibility,
  };
  scheduleReservesAudit(tx, auditOptions, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.BUSINESS_COST_ALLOCATION_CREATE,
    result: "success",
    scope,
  });

  const allocation: BusinessCostAllocationDto = {
    id: savedRow.id,
    scopeId: savedRow.scope_id,
    visibility: savedRow.visibility,
    documentId: savedRow.document_id,
    transactionId: savedRow.transaction_id,
    splitId: savedRow.split_id,
    assetId: savedRow.asset_id,
    profileVersion: savedRow.profile_version,
    netMinor: savedRow.net_minor,
    vatMinor: savedRow.vat_minor,
    deductibleVatMinor: savedRow.deductible_vat_minor,
    kupMinor: savedRow.kup_minor,
    confirmedAt: toIsoInstant(savedRow.confirmed_at),
    revision: savedRow.revision,
  };

  return {
    allocation,
    perspectives,
    legalSources,
  };
}

export function registerBusinessReservesRoutes(
  app: FastifyInstance,
  options: RegisterBusinessReservesRoutesOptions = {},
): void {
  const resolveAuditDb = (): AuditDb | undefined =>
    options.auditDb ?? getAuthRuntime(app)?.auditDb;

  registerV1Route(app, {
    method: "PUT",
    path: "/business/reserves/:period",
    scope: "write:finance",
    additionalScopes: ["read:receipts"],
    moduleKey: "business",
    idempotent: true,
    summary:
      "Create or update manual business tax/ZUS reserves for a period without modifying ledger balances",
    tags: ["business"],
    paramsSchema: BusinessPeriodParamsSchema,
    bodySchema: PutBusinessReservesBodySchema,
    responseSchema: BusinessReservesResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      const period = parseBusinessPeriodParam(params.period);
      const meta = getRequestAuditMeta(request);
      const result = await upsertBusinessReservesForPeriod(tx!, period, body, {
        ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/business/reserves",
    scope: "read:finance",
    additionalScopes: ["read:receipts"],
    moduleKey: "business",
    idempotent: false,
    summary:
      "Calculate business available funds, unpaid ZUS/PIT/VAT reserves, separate known obligations, and pending documents",
    tags: ["business"],
    querySchema: GetBusinessReservesQuerySchema,
    responseSchema: BusinessReservesResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped(
        async (tx) => {
          const ws = await assertBusinessWorkspaceMeta(tx);
          const today = getTodayInTimeZone(ws.timezone);
          const period = resolvePeriodFromQuery(query, today);
          const view = parseViewParam(query.view, "all");
          const bundle = await loadBusinessReservesBundle(tx, period, { view });
          return {
            period,
            profile: bundle.profile,
            reserves: bundle.reserves,
            payments: bundle.payments,
            invoices: bundle.invoices,
            pendingDocuments: bundle.pendingDocuments,
            report: serializeReportDto(bundle.report),
          };
        },
        { isolationLevel: "repeatable read" },
      );
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/business/reserves/:id/payments",
    scope: "write:finance",
    additionalScopes: ["write:transactions"],
    moduleKey: "business",
    idempotent: true,
    summary:
      "Atomically link an existing outflow or book a new outflow transaction and release the corresponding business reserve",
    tags: ["business"],
    paramsSchema: BusinessReserveIdParamsSchema,
    bodySchema: CreateReservePaymentBodySchema,
    responseSchema: ReservePaymentResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const result = await recordReservePayment(tx!, params.id, body, {
        ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return {
        statusCode: 201,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/business/profile",
    scope: "write:finance",
    additionalScopes: ["read:receipts"],
    moduleKey: "business",
    idempotent: true,
    summary:
      "Configure and calculate a verified business tax/ZUS profile (e.g. pl-business) with explicit confirmation and manual fallback for unsupported cases",
    tags: ["business"],
    bodySchema: PutBusinessProfileBodySchema,
    responseSchema: BusinessProfileResponseSchema,
    handler: async ({ request, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const result = await upsertVerifiedBusinessProfile(tx!, body, {
        ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/business/costs",
    scope: "write:finance",
    additionalScopes: ["write:transactions", "read:receipts"],
    moduleKey: "business",
    idempotent: true,
    summary:
      "Record a confirmed business cost or conditional Polish mixed-use vehicle deduction (50% VAT / 75% KUP) with document and expense sum controls",
    tags: ["business", "assets"],
    bodySchema: CreateBusinessCostBodySchema,
    responseSchema: CreateBusinessCostResponseSchema,
    handler: async ({ request, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const result = await createBusinessCostAllocation(tx!, body, {
        ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return {
        statusCode: 201,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/business/invoices/:id",
    scope: "write:finance",
    additionalScopes: ["write:receipts"],
    moduleKey: "business",
    idempotent: true,
    summary:
      "Confirm archive invoice classification (sale/purchase/correction) alongside documents.doc_type='invoice' without overwriting corrected originals",
    tags: ["business", "documents"],
    paramsSchema: BusinessInvoiceDocumentIdParamsSchema,
    bodySchema: PutBusinessInvoiceBodySchema,
    responseSchema: BusinessInvoiceResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      const meta = getRequestAuditMeta(request);
      const result = await confirmBusinessInvoice(tx!, params.id, body, {
        ...(resolveAuditDb() ? { auditDb: resolveAuditDb() } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
      });
      return {
        statusCode: 200,
        body: result,
      };
    },
  });
}
