import crypto from "node:crypto";
import {
  type AcceptInboxEventBodyDto,
  AcceptInboxEventBodySchema,
  AcceptInboxEventResponseSchema,
  type InboxBankReviewCandidateDto,
  type InboxBankReviewItemDto,
  type InboxBookingReconciliationStateDto,
  type InboxBookingSummaryDto,
  InboxEventIdParamsSchema,
  type InboxEventItemDto,
  InboxEventResponseSchema,
  type InboxExistingMatchDto,
  InboxReviewIdParamsSchema,
  type ListInboxQueryDto,
  ListInboxQuerySchema,
  ListInboxResponseSchema,
  type MatchInboxEventBodyDto,
  MatchInboxEventBodySchema,
  MatchInboxEventResponseSchema,
  type PatchInboxEventBodyDto,
  PatchInboxEventBodySchema,
  RejectInboxEventBodySchema,
  RejectInboxEventResponseSchema,
  type ResolveInboxReviewBodyDto,
  ResolveInboxReviewBodySchema,
  type ResolveInboxReviewResponseDto,
  ResolveInboxReviewResponseSchema,
} from "@tresorium/contracts";
import {
  allocateLargestRemainder,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  type BankRow,
  computeTransactionFingerprint,
  ConflictError,
  convertMoney,
  type Ctx,
  type Day,
  enabled,
  ForbiddenError,
  type Id,
  INBOX_PROPOSAL_WINDOW_DAYS,
  type InboxCandidate,
  isUuid,
  matchInboxDetailed,
  merchantsMatchForInboxCore,
  NotFoundError,
  normalizeCurrency,
  post,
  type Quote,
  reducePositiveRatio,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import {
  classifyWithOrigin,
  loadActiveScopeRules,
  recordCategoryOrigin,
} from "@tresorium/core/rules";
import type { Tx } from "@tresorium/db";
import type { FixOptions } from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  type AuditDb,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  recalculateScopeWealthFromDay,
  recalculateScopeWealthFromDays,
} from "./backfill.js";
import { refreshScopeBudgetsAfterRollback } from "./budgets.js";
import type { DocumentStorageBackend } from "./documents/store.js";
import { registerV1Route } from "./routes.js";
import {
  findSharedSettlementIdForTransaction,
  findSharedSettlementIdsByTransactionIds,
  type ShareSettlementOptions,
  share,
} from "./settlements.js";
import {
  buildIdentityQuote,
  type PreparedFxQuote,
  resolveFxOutsideTx,
} from "./transactions.js";
import type { KekKeyring } from "./vault.js";

export type InboxState =
  | "pending"
  | "accepted"
  | "matched"
  | "review_required"
  | "rejected"
  | "expired";

export interface AcceptInboxOptions {
  readonly bookedOn?: Day;
  readonly occurredOn?: Day | null;
  readonly amountMinor?: string;
  readonly merchant?: string;
  readonly title?: string;
  readonly categoryId?: Id | null;
  readonly paymentMethodId?: Id | null;
  readonly taxDeductiblePctBps?: number | null;
  readonly costCenter?: string | null;
  readonly shareToHousehold?: boolean;
  readonly shareLabel?: string;
  readonly shareIncludeReceipt?: boolean;
  readonly shareSourceDocumentId?: Id;
  readonly settlementOptions?: Omit<
    ShareSettlementOptions,
    "label" | "sourceDocumentId"
  >;
  readonly linkExistingTransactionId?: Id;
  readonly expectedTransactionRevision?: bigint;
  readonly forcePostNew?: boolean;
  /** Test-only hook invoked right before FOR UPDATE re-verification of an auto-matched bank tx. */
  readonly onBeforeVerifyBankMatch?: () => Promise<void> | void;
  /**
   * Optional route-prepared FX quote validated inside the write transaction.
   * - `PreparedFxQuote`: validated against locked accountCurrency, baseCurrency, and effectiveBookedOn.
   * - `null`: route intentionally skipped external FX in prepare(); requires `accountCurrency === baseCurrency` if posting.
   * - `undefined`: direct domain caller (`acceptInbox(...)`) supplied `fx` explicitly.
   */
  readonly preparedFx?: PreparedFxQuote | null;
}

export interface AcceptInboxResult {
  readonly state: InboxState;
  readonly transactionId: Id | null;
}

export interface AcceptInboxDetailedResult extends AcceptInboxResult {
  readonly bookingId: Id | null;
  readonly bookingRef: Id | null;
  readonly reconciliationState: InboxBookingReconciliationStateDto | null;
  readonly sharedSettlementId: Id | null;
  readonly alreadyAccepted: boolean;
  readonly ambiguousMatches: readonly InboxExistingMatchDto[];
  readonly eventRevision: bigint;
}

export interface RegisterInboxBookingRoutesOptions {
  readonly fxOptions?: FixOptions;
  readonly keyring?: KekKeyring;
  readonly storage?: DocumentStorageBackend;
  readonly bufferDir?: string;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

interface WorkspaceMetaRow {
  readonly base_currency: string;
  readonly timezone: string;
  readonly country: string;
}

interface InboxEventJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: "private";
  readonly alias_id: string;
  readonly account_alias: string;
  readonly default_account_id: string;
  readonly default_account_name: string;
  readonly default_account_currency: string;
  readonly source: string;
  readonly external_event_id: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly occurred_at: Date | string;
  readonly merchant: string;
  readonly state: InboxState;
  readonly booking_ref: string | null;
  readonly expires_at: Date | string;
  readonly is_expired: boolean;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface TargetAccountRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly currency: string;
  readonly archived_at: Date | string | null;
}

interface InboxBookingJoinRow {
  readonly id: string;
  readonly transaction_id: string;
  readonly account_id: string;
  readonly visibility: Visibility;
  readonly booking_ref: string;
  readonly reconciliation_state: InboxBookingReconciliationStateDto;
  readonly settled_on: string | null;
}

interface CandidateBankTxRow {
  readonly id: string;
  readonly account_id: string;
  readonly booked_on: string;
  readonly occurred_on: string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly source: string;
  readonly source_id: string | null;
  readonly revision: string;
}

interface CandidateBankTxWithRevision extends InboxExistingMatchDto {
  readonly revision: bigint;
}

function toIsoInstant(value: Date | string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function instantToDayInTimeZone(value: Date | string, timeZone: string): Day {
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) {
    throw new Error(`Invalid timestamp value: ${String(value)}`);
  }
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(dt);
    const year = parts.find((p) => p.type === "year")?.value;
    const month = parts.find((p) => p.type === "month")?.value;
    const day = parts.find((p) => p.type === "day")?.value;
    if (year && month && day) {
      return assertIsoDay(`${year}-${month}-${day}`);
    }
  } catch {
    // Fall back to UTC day if timezone formatting fails
  }
  return assertIsoDay(dt.toISOString().slice(0, 10));
}

function generateDistinctUuid(forbidden: readonly string[]): Id {
  const forbiddenSet = new Set(forbidden.map((id) => id.toLowerCase()));
  let candidate = crypto.randomUUID();
  while (forbiddenSet.has(candidate.toLowerCase())) {
    candidate = crypto.randomUUID();
  }
  return candidate;
}

function getHeaderSingle(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(
      getHeaderSingle(request.headers["user-agent"]),
    ),
  };
}

async function getWorkspaceMeta(tx: Tx): Promise<{
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
  readonly country: string;
}> {
  const res = await tx.client.query<WorkspaceMetaRow>(
    `SELECT base_currency, timezone, country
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
    timezone: row.timezone,
    country: row.country,
  };
}

async function assertLiveInboxWriter(tx: Tx, ctx: Ctx): Promise<void> {
  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(
      "Only active workspace owners and members may manage inbox bookings",
      { code: "FORBIDDEN" },
    );
  }
  const verifyRes = await tx.client.query<{ ok: boolean | null }>(
    "SELECT app_rls.verify_context(ARRAY['owner', 'member']) AS ok",
  );
  if (verifyRes.rows[0]?.ok !== true) {
    throw new ForbiddenError(
      "Write access is denied for the active workspace membership",
      { code: "FORBIDDEN" },
    );
  }
}

async function assertInboxModuleEnabled(tx: Tx): Promise<void> {
  const isOn = await enabled(tx, "inbox");
  if (!isOn) {
    throw new ForbiddenError("Module 'inbox' is disabled for this workspace", {
      code: "MODULE_DISABLED",
    });
  }
}

export function merchantsMatchForInbox(
  inboxMerchant: string,
  txPayee: string,
  txTitle: string,
): boolean {
  const placeholderDay = "1970-01-01";
  const placeholderMoney = { minor: -1n, currency: "PLN" };
  return merchantsMatchForInboxCore(
    {
      sourceId: null,
      booked: placeholderDay,
      occurred: placeholderDay,
      amount: placeholderMoney,
      payee: inboxMerchant,
      title: "",
    },
    {
      sourceId: null,
      booked: placeholderDay,
      occurred: placeholderDay,
      amount: placeholderMoney,
      payee: txPayee,
      title: txTitle,
    },
  );
}

function mapCandidateBankTxRow(
  row: CandidateBankTxRow,
): CandidateBankTxWithRevision {
  return {
    transactionId: row.id,
    accountId: row.account_id,
    bookedOn: assertIsoDay(String(row.booked_on).slice(0, 10)),
    occurredOn: row.occurred_on
      ? assertIsoDay(String(row.occurred_on).slice(0, 10))
      : null,
    amountMinor: assertPgBigInt(
      BigInt(row.amount_minor),
      "transactions.amount_minor",
    ).toString(10),
    currency: normalizeCurrency(row.currency),
    payee: row.payee,
    title: row.title,
    source: row.source,
    sourceId: row.source_id,
    revision: assertPgBigInt(BigInt(row.revision), "transactions.revision"),
  };
}

function stripRevisionFromCandidate(
  cand: CandidateBankTxWithRevision,
): InboxExistingMatchDto {
  return {
    transactionId: cand.transactionId,
    accountId: cand.accountId,
    bookedOn: cand.bookedOn,
    occurredOn: cand.occurredOn,
    amountMinor: cand.amountMinor,
    currency: cand.currency,
    payee: cand.payee,
    title: cand.title,
    source: cand.source,
    sourceId: cand.sourceId,
  };
}

/**
 * Fetches ALL unbooked posted ordinary bank transactions on `accountId` within
 * ±INBOX_PROPOSAL_WINDOW_DAYS WITHOUT pre-filtering exact amount, sign, or currency
 * so `matchInboxDetailed` sees changed tips, partial settlements, FX differences,
 * and opposite-sign reversals and never silently double-books discrepancies.
 */
async function findPreExistingBankCandidatesInWindow(
  tx: Tx,
  params: {
    readonly workspaceId: Id;
    readonly scopeId: Id;
    readonly accountId: Id;
    readonly day: Day;
  },
): Promise<CandidateBankTxWithRevision[]> {
  const res = await tx.client.query<CandidateBankTxRow>(
    `SELECT
       t.id,
       t.account_id,
       t.booked_on::text AS booked_on,
       t.occurred_on::text AS occurred_on,
       t.amount_minor::text AS amount_minor,
       t.currency,
       t.payee,
       t.title,
       t.source,
       t.source_id,
       t.revision::text AS revision
     FROM public.transactions AS t
     WHERE t.workspace_id = $1::uuid
       AND t.scope_id = $2::uuid
       AND t.account_id = $3::uuid
       AND t.status = 'posted'
       AND t.posting_kind = 'ordinary'
       AND (
         t.source NOT IN ('inbox', 'manual')
         OR EXISTS (
           SELECT 1
           FROM public.booking_confirmations AS bc
           WHERE bc.workspace_id = t.workspace_id
             AND bc.scope_id = t.scope_id
             AND bc.transaction_id = t.id
             AND bc.state = 'confirmed'
         )
       )
       AND (
         (t.booked_on >= ($4::date - $5::integer) AND t.booked_on <= ($4::date + $5::integer))
         OR (
           t.occurred_on IS NOT NULL
           AND t.occurred_on >= ($4::date - $5::integer)
           AND t.occurred_on <= ($4::date + $5::integer)
         )
       )
       AND NOT EXISTS (
         SELECT 1
         FROM public.inbox_bookings AS ib
         WHERE ib.workspace_id = t.workspace_id
           AND ib.scope_id = t.scope_id
           AND ib.transaction_id = t.id
       )
     ORDER BY ABS(t.booked_on - $4::date) ASC, t.booked_on DESC, t.id ASC`,
    [
      params.workspaceId,
      params.scopeId,
      params.accountId,
      params.day,
      INBOX_PROPOSAL_WINDOW_DAYS,
    ],
  );
  return res.rows.map(mapCandidateBankTxRow);
}

async function findPreExistingBankMatches(
  tx: Tx,
  params: {
    readonly workspaceId: Id;
    readonly scopeId: Id;
    readonly accountId: Id;
    readonly currency: SupportedCurrency;
    readonly amountMinor: bigint;
    readonly day: Day;
    readonly merchant: string;
    readonly limit?: number;
  },
): Promise<InboxExistingMatchDto[]> {
  const windowRows = await findPreExistingBankCandidatesInWindow(tx, {
    workspaceId: params.workspaceId,
    scopeId: params.scopeId,
    accountId: params.accountId,
    day: params.day,
  });
  if (windowRows.length === 0) {
    return [];
  }

  const probeEventId = "00000000-0000-0000-0000-000000000001";
  const eventCand: InboxCandidate = {
    id: probeEventId,
    accountId: params.accountId,
    scopeId: params.scopeId,
    reference: null,
    uncertain: false,
    row: {
      sourceId: null,
      booked: params.day,
      occurred: params.day,
      amount: { minor: params.amountMinor, currency: params.currency },
      payee: params.merchant,
      title: "",
    },
  };
  const bankCands: InboxCandidate[] = windowRows.map((m) => ({
    id: m.transactionId,
    accountId: m.accountId,
    scopeId: params.scopeId,
    reference: m.sourceId,
    uncertain: false,
    row: {
      sourceId: m.sourceId,
      booked: m.bookedOn,
      occurred: m.occurredOn,
      amount: { minor: BigInt(m.amountMinor), currency: m.currency },
      payee: m.payee,
      title: m.title,
    },
  }));
  const detail = matchInboxDetailed([eventCand], bankCands);
  const outcome = detail.matches.get(probeEventId);
  if (outcome === undefined) {
    return [];
  }

  const relevantIds = new Set<Id>();
  if (outcome !== "review_required") {
    relevantIds.add(outcome);
  }
  for (const cid of detail.eventReviews.get(probeEventId)?.candidateIds ?? []) {
    relevantIds.add(cid);
  }

  const maxItems = params.limit ?? 5;
  const matched: InboxExistingMatchDto[] = [];
  for (const row of windowRows) {
    if (!relevantIds.has(row.transactionId)) {
      continue;
    }
    matched.push(stripRevisionFromCandidate(row));
    if (matched.length >= maxItems) {
      break;
    }
  }
  return matched;
}

async function loadExistingBookingForEvent(
  tx: Tx,
  event: Pick<InboxEventJoinedRow, "id" | "workspace_id" | "scope_id" | "booking_ref">,
): Promise<InboxBookingJoinRow | null> {
  if (event.booking_ref === null) {
    const privRes = await tx.client.query<InboxBookingJoinRow>(
      `SELECT
         ib.id,
         ib.transaction_id,
         t.account_id,
         ib.visibility,
         ib.booking_ref,
         ib.reconciliation_state,
         ib.settled_on::text AS settled_on
       FROM public.inbox_bookings AS ib
       JOIN public.transactions AS t
         ON t.workspace_id = ib.workspace_id
        AND t.scope_id = ib.scope_id
        AND t.id = ib.transaction_id
       WHERE ib.workspace_id = $1::uuid
         AND ib.scope_id = $2::uuid
         AND ib.event_id = $3::uuid
       LIMIT 1`,
      [event.workspace_id, event.scope_id, event.id],
    );
    return privRes.rows[0] ?? null;
  }

  const res = await tx.client.query<InboxBookingJoinRow>(
    `SELECT
       ib.id,
       ib.transaction_id,
       t.account_id,
       ib.visibility,
       ib.booking_ref,
       ib.reconciliation_state,
       ib.settled_on::text AS settled_on
     FROM public.inbox_bookings AS ib
     JOIN public.transactions AS t
       ON t.workspace_id = ib.workspace_id
      AND t.scope_id = ib.scope_id
      AND t.id = ib.transaction_id
     WHERE ib.workspace_id = $1::uuid
       AND ib.booking_ref = $2::uuid
     LIMIT 1`,
    [event.workspace_id, event.booking_ref],
  );
  return res.rows[0] ?? null;
}

async function hydrateInboxEventItems(
  tx: Tx,
  rows: readonly InboxEventJoinedRow[],
  timezone: string,
): Promise<InboxEventItemDto[]> {
  if (rows.length === 0) {
    return [];
  }

  const first = rows[0]!;
  const workspaceId = first.workspace_id;
  const privateScopeId = first.scope_id;

  // Load active private rules + category names sequentially on single tx.client
  const scopeRules = await loadActiveScopeRules(tx, workspaceId, privateScopeId);
  const categoriesRes = await tx.client.query<{ id: string; name: string }>(
    `SELECT id, name
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid`,
    [workspaceId, privateScopeId],
  );
  const categoryNameById = new Map<Id, string>();
  for (const c of categoriesRes.rows) {
    categoryNameById.set(c.id, c.name);
  }

  // Load other writable accounts (e.g. shared accounts) once if any unbooked review_required rows exist
  const hasUnbookedReviewRequired = rows.some(
    (r) => r.state === "review_required" && r.booking_ref === null,
  );
  const writableAccounts: Array<{
    id: string;
    scope_id: string;
    currency: string;
  }> = [];
  if (hasUnbookedReviewRequired) {
    const accListRes = await tx.client.query<{
      id: string;
      scope_id: string;
      currency: string;
    }>(
      `SELECT id, scope_id, currency
       FROM public.accounts
       WHERE workspace_id = $1::uuid
         AND archived_at IS NULL
         AND app_rls.can_write_row(workspace_id, owner_user_id, visibility)
       ORDER BY visibility ASC, id ASC`,
      [workspaceId],
    );
    writableAccounts.push(...accListRes.rows);
  }

  // Batch load bookings by booking_ref across visible scopes (private + shared)
  const bookingRefs = rows
    .map((r) => r.booking_ref)
    .filter((ref): ref is string => ref !== null);
  const bookingByRef = new Map<string, InboxBookingJoinRow>();
  if (bookingRefs.length > 0) {
    const bookingsRes = await tx.client.query<InboxBookingJoinRow>(
      `SELECT
         ib.id,
         ib.transaction_id,
         t.account_id,
         ib.visibility,
         ib.booking_ref,
         ib.reconciliation_state,
         ib.settled_on::text AS settled_on
       FROM public.inbox_bookings AS ib
       JOIN public.transactions AS t
         ON t.workspace_id = ib.workspace_id
        AND t.scope_id = ib.scope_id
        AND t.id = ib.transaction_id
       WHERE ib.workspace_id = $1::uuid
         AND ib.booking_ref = ANY($2::uuid[])`,
      [workspaceId, bookingRefs],
    );
    for (const b of bookingsRes.rows) {
      bookingByRef.set(b.booking_ref.toLowerCase(), b);
    }
  }

  const bookedTxIds = [...bookingByRef.values()].map((b) => b.transaction_id);
  const settlementByTxId =
    bookedTxIds.length > 0
      ? await findSharedSettlementIdsByTransactionIds(tx, bookedTxIds)
      : new Map<Id, Id>();

  const items: InboxEventItemDto[] = [];
  for (const row of rows) {
    const bookedOn = instantToDayInTimeZone(row.occurred_at, timezone);
    const amountMinor = assertPgBigInt(
      BigInt(row.amount_minor),
      "inbox_events.amount_minor",
    );
    const currency = normalizeCurrency(row.currency);

    let suggestedCategoryId: Id | null = null;
    let suggestedCategoryName: string | null = null;
    let suggestedRuleId: Id | null = null;
    if (scopeRules.length > 0) {
      const hit = classifyWithOrigin(
        {
          sourceId: null,
          booked: bookedOn,
          occurred: bookedOn,
          amount: { minor: amountMinor, currency },
          payee: row.merchant,
          title: "",
        },
        row.default_account_id,
        scopeRules,
      );
      if (hit !== null) {
        suggestedCategoryId = hit.categoryId;
        suggestedCategoryName = categoryNameById.get(hit.categoryId) ?? null;
        suggestedRuleId = hit.ruleId;
      }
    }

    const bookingRow =
      row.booking_ref !== null
        ? (bookingByRef.get(row.booking_ref.toLowerCase()) ?? null)
        : null;
    const booking: InboxBookingSummaryDto | null = bookingRow
      ? {
          id: bookingRow.id,
          transactionId: bookingRow.transaction_id,
          accountId: bookingRow.account_id,
          visibility: bookingRow.visibility,
          reconciliationState: bookingRow.reconciliation_state,
          settledOn: bookingRow.settled_on
            ? assertIsoDay(String(bookingRow.settled_on).slice(0, 10))
            : null,
          sharedSettlementId:
            settlementByTxId.get(bookingRow.transaction_id) ?? null,
        }
      : null;

    const effectiveState: InboxState =
      row.state === "pending" && row.is_expired ? "expired" : row.state;

    let existingMatches: InboxExistingMatchDto[] = [];
    if (
      effectiveState === "pending" ||
      (effectiveState === "review_required" && row.booking_ref === null)
    ) {
      existingMatches = await findPreExistingBankMatches(tx, {
        workspaceId,
        scopeId: privateScopeId,
        accountId: row.default_account_id,
        currency,
        amountMinor,
        day: bookedOn,
        merchant: row.merchant,
        limit: 5,
      });

      // For unbooked review_required rows (e.g. ambiguity triggered on a shared account),
      // also surface matching candidates across other writable accounts of the same currency
      // so users can disambiguate or link cleanly even after a reload.
      if (
        row.state === "review_required" &&
        row.booking_ref === null &&
        existingMatches.length < 5
      ) {
        const seenTxIds = new Set(existingMatches.map((m) => m.transactionId));
        for (const acc of writableAccounts) {
          if (existingMatches.length >= 5) break;
          if (acc.id === row.default_account_id) continue;
          if (normalizeCurrency(acc.currency) !== currency) continue;
          const extraMatches = await findPreExistingBankMatches(tx, {
            workspaceId,
            scopeId: acc.scope_id,
            accountId: acc.id,
            currency,
            amountMinor,
            day: bookedOn,
            merchant: row.merchant,
            limit: 5 - existingMatches.length,
          });
          for (const m of extraMatches) {
            if (!seenTxIds.has(m.transactionId)) {
              seenTxIds.add(m.transactionId);
              existingMatches.push(m);
            }
          }
        }
      }
    }

    items.push({
      id: row.id,
      aliasId: row.alias_id,
      accountAlias: row.account_alias,
      defaultAccountId: row.default_account_id,
      defaultAccountName: row.default_account_name,
      defaultAccountCurrency: normalizeCurrency(row.default_account_currency),
      source: row.source,
      externalEventId: row.external_event_id,
      amountMinor: amountMinor.toString(10),
      currency,
      occurredAt: toIsoInstant(row.occurred_at),
      bookedOn,
      merchant: row.merchant,
      state: effectiveState,
      expiresAt: toIsoInstant(row.expires_at),
      createdAt: toIsoInstant(row.created_at),
      updatedAt: toIsoInstant(row.updated_at),
      revision: BigInt(row.revision).toString(10),
      suggestedCategoryId,
      suggestedCategoryName,
      suggestedRuleId,
      booking,
      existingMatches,
    });
  }

  return items;
}

async function loadSingleEventDto(
  tx: Tx,
  eventId: Id,
  timezone: string,
): Promise<InboxEventItemDto> {
  const res = await tx.client.query<InboxEventJoinedRow>(
    `SELECT
       ie.id,
       ie.workspace_id,
       ie.scope_id,
       ie.owner_user_id,
       ie.visibility,
       ie.alias_id,
       ia.alias AS account_alias,
       ia.account_id AS default_account_id,
       a.name AS default_account_name,
       a.currency AS default_account_currency,
       ie.source,
       ie.external_event_id,
       ie.amount_minor::text AS amount_minor,
       ie.currency,
       ie.occurred_at,
       ie.merchant,
       ie.state,
       ie.booking_ref,
       ie.expires_at,
       (ie.expires_at <= now()) AS is_expired,
       ie.created_at,
       ie.updated_at,
       ie.revision::text AS revision
     FROM public.inbox_events AS ie
     JOIN public.inbox_aliases AS ia
       ON ia.workspace_id = ie.workspace_id
      AND ia.scope_id = ie.scope_id
      AND ia.id = ie.alias_id
     JOIN public.accounts AS a
       ON a.workspace_id = ia.workspace_id
      AND a.scope_id = ia.scope_id
      AND a.id = ia.account_id
     WHERE ie.id = $1::uuid
       AND ie.workspace_id = app_rls.ctx_workspace_id()
       AND ie.visibility = 'private'
       AND ie.owner_user_id = app_rls.ctx_user_id()
     LIMIT 1`,
    [eventId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Inbox event not found", { code: "NOT_FOUND" });
  }
  const hydrated = await hydrateInboxEventItems(tx, [row], timezone);
  return hydrated[0]!;
}

interface UnresolvedBankReviewDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly account_id: string;
  readonly account_name: string;
  readonly source: string;
  readonly source_ref: string;
  readonly row_ref: string;
  readonly bank_row_payload: Record<string, unknown>;
  readonly confirmed_at: Date | string;
}

interface CandidateReviewBookingDbRow {
  readonly booking_id: string;
  readonly transaction_id: string;
  readonly account_id: string;
  readonly scope_id: string;
  readonly visibility: Visibility;
  readonly booked_on: string;
  readonly occurred_on: string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly payee: string;
  readonly reconciliation_state: InboxBookingReconciliationStateDto;
}

function parseBankRowPayload(
  payload: Record<string, unknown>,
): {
  readonly bookedOn: Day;
  readonly occurredOn: Day | null;
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly payee: string;
  readonly title: string;
  readonly sourceId: string | null;
  readonly fingerprint: string | null;
} {
  const bookedRaw = typeof payload.booked === "string" ? payload.booked : "";
  const bookedOn = assertIsoDay(bookedRaw);
  const occurredOn =
    typeof payload.occurred === "string" && payload.occurred.trim().length > 0
      ? assertIsoDay(payload.occurred)
      : null;
  const amountRaw =
    typeof payload.amountMinor === "string"
      ? payload.amountMinor
      : typeof payload.amountMinor === "number"
        ? String(payload.amountMinor)
        : "";
  const amountMinor = assertPgBigInt(
    BigInt(amountRaw),
    "bank_row_payload.amountMinor",
  );
  const currency = normalizeCurrency(String(payload.currency ?? ""));
  const payee = typeof payload.payee === "string" ? payload.payee : "";
  const title = typeof payload.title === "string" ? payload.title : "";
  const sourceId =
    typeof payload.sourceId === "string" && payload.sourceId.trim().length > 0
      ? payload.sourceId.trim()
      : null;
  const fingerprint =
    typeof payload.fingerprint === "string" &&
    payload.fingerprint.trim().length > 0
      ? payload.fingerprint.trim()
      : null;
  return {
    bookedOn,
    occurredOn,
    amountMinor,
    currency,
    payee,
    title,
    sourceId,
    fingerprint,
  };
}

async function listPendingBankReviews(
  tx: Tx,
): Promise<InboxBankReviewItemDto[]> {
  const res = await tx.client.query<UnresolvedBankReviewDbRow>(
    `SELECT
       bc.id,
       bc.workspace_id,
       bc.scope_id,
       bc.owner_user_id,
       bc.visibility,
       bc.account_id,
       a.name AS account_name,
       bc.source,
       bc.source_ref,
       bc.row_ref,
       bc.bank_row_payload,
       bc.confirmed_at
     FROM public.booking_confirmations AS bc
     JOIN public.accounts AS a
       ON a.workspace_id = bc.workspace_id
      AND a.scope_id = bc.scope_id
      AND a.id = bc.account_id
     WHERE bc.workspace_id = app_rls.ctx_workspace_id()
       AND bc.state = 'review_required'
       AND bc.account_id IS NOT NULL
       AND bc.row_ref IS NOT NULL
       AND bc.bank_row_payload IS NOT NULL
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
     ORDER BY bc.confirmed_at DESC, bc.id DESC
     LIMIT 100`,
  );
  if (res.rows.length === 0) {
    return [];
  }

  const accountIds = [...new Set(res.rows.map((r) => r.account_id))];
  const candRes = await tx.client.query<CandidateReviewBookingDbRow>(
    `SELECT
       ib.id AS booking_id,
       ib.transaction_id,
       t.account_id,
       ib.scope_id,
       ib.visibility,
       t.booked_on::text AS booked_on,
       t.occurred_on::text AS occurred_on,
       t.amount_minor::text AS amount_minor,
       t.currency,
       t.payee,
       ib.reconciliation_state
     FROM public.inbox_bookings AS ib
     JOIN public.transactions AS t
       ON t.workspace_id = ib.workspace_id
      AND t.scope_id = ib.scope_id
      AND t.id = ib.transaction_id
     WHERE ib.workspace_id = app_rls.ctx_workspace_id()
       AND ib.reconciliation_state IN ('awaiting_bank', 'review_required')
       AND t.status = 'posted'
       AND t.posting_kind = 'ordinary'
       AND t.account_id = ANY($1::uuid[])
     ORDER BY t.booked_on DESC, ib.id DESC`,
    [accountIds],
  );
  const bookingsByAccount = new Map<Id, CandidateReviewBookingDbRow[]>();
  for (const row of candRes.rows) {
    const list = bookingsByAccount.get(row.account_id) ?? [];
    list.push(row);
    bookingsByAccount.set(row.account_id, list);
  }

  const out: InboxBankReviewItemDto[] = [];
  for (const row of res.rows) {
    const parsed = parseBankRowPayload(row.bank_row_payload);
    const accBookings = (bookingsByAccount.get(row.account_id) ?? []).filter(
      (bk) => {
        if (bk.scope_id !== row.scope_id) return false;
        const bkDay = assertIsoDay(String(bk.booked_on).slice(0, 10));
        const gap = Math.abs(
          Math.round(
            (Date.parse(`${parsed.bookedOn}T00:00:00Z`) -
              Date.parse(`${bkDay}T00:00:00Z`)) /
              86_400_000,
          ),
        );
        if (gap > INBOX_PROPOSAL_WINDOW_DAYS) return false;
        return (
          merchantsMatchForInbox(bk.payee, parsed.payee, parsed.title) ||
          BigInt(bk.amount_minor) === parsed.amountMinor ||
          BigInt(bk.amount_minor) === -parsed.amountMinor
        );
      },
    );

    const candidateBookings: InboxBankReviewCandidateDto[] = accBookings.map(
      (bk) => ({
        bookingId: bk.booking_id,
        transactionId: bk.transaction_id,
        accountId: bk.account_id,
        visibility: bk.visibility,
        bookedOn: assertIsoDay(String(bk.booked_on).slice(0, 10)),
        occurredOn: bk.occurred_on
          ? assertIsoDay(String(bk.occurred_on).slice(0, 10))
          : null,
        amountMinor: bk.amount_minor,
        currency: normalizeCurrency(bk.currency),
        payee: bk.payee,
        reconciliationState: bk.reconciliation_state,
      }),
    );

    out.push({
      confirmationId: row.id,
      accountId: row.account_id,
      accountName: row.account_name,
      visibility: row.visibility,
      source: row.source,
      sourceRef: row.source_ref,
      rowRef: row.row_ref,
      bookedOn: parsed.bookedOn,
      occurredOn: parsed.occurredOn,
      amountMinor: parsed.amountMinor.toString(10),
      currency: parsed.currency,
      payee: parsed.payee,
      title: parsed.title,
      confirmedAt: toIsoInstant(row.confirmed_at),
      candidateBookings,
    });
  }
  return out;
}

/**
 * Lists the caller's private inbox events with rule-suggested categories,
 * pre-existing bank match candidates, and unresolved bank-side review confirmations.
 */
export async function listInboxEvents(
  tx: Tx,
  query: ListInboxQueryDto = {},
): Promise<{
  readonly events: InboxEventItemDto[];
  readonly pendingCount: number;
  readonly reviewRequiredCount: number;
  readonly pendingReviews: InboxBankReviewItemDto[];
}> {
  await assertInboxModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);
  const stateFilter = query.state ?? "pending";
  const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;

  const countsRes = await tx.client.query<{
    pending_count: string;
    review_required_count: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE state = 'pending' AND expires_at > now())::text AS pending_count,
       COUNT(*) FILTER (WHERE state = 'review_required')::text AS review_required_count
     FROM public.inbox_events
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND visibility = 'private'
       AND owner_user_id = app_rls.ctx_user_id()`,
  );
  const rowsRes = await tx.client.query<InboxEventJoinedRow>(
    `SELECT
       ie.id,
       ie.workspace_id,
       ie.scope_id,
       ie.owner_user_id,
       ie.visibility,
       ie.alias_id,
       ia.alias AS account_alias,
       ia.account_id AS default_account_id,
       a.name AS default_account_name,
       a.currency AS default_account_currency,
       ie.source,
       ie.external_event_id,
       ie.amount_minor::text AS amount_minor,
       ie.currency,
       ie.occurred_at,
       ie.merchant,
       ie.state,
       ie.booking_ref,
       ie.expires_at,
       (ie.expires_at <= now()) AS is_expired,
       ie.created_at,
       ie.updated_at,
       ie.revision::text AS revision
     FROM public.inbox_events AS ie
     JOIN public.inbox_aliases AS ia
       ON ia.workspace_id = ie.workspace_id
      AND ia.scope_id = ie.scope_id
      AND ia.id = ie.alias_id
     JOIN public.accounts AS a
       ON a.workspace_id = ia.workspace_id
      AND a.scope_id = ia.scope_id
      AND a.id = ia.account_id
     WHERE ie.workspace_id = app_rls.ctx_workspace_id()
       AND ie.visibility = 'private'
       AND ie.owner_user_id = app_rls.ctx_user_id()
       AND (
         $1::text = 'all'
         OR ($1::text = 'pending' AND ie.state = 'pending' AND ie.expires_at > now())
         OR ($1::text = 'expired' AND (ie.state = 'expired' OR (ie.state = 'pending' AND ie.expires_at <= now())))
         OR ($1::text NOT IN ('all', 'pending', 'expired') AND ie.state = $1::text)
       )
     ORDER BY ie.occurred_at DESC, ie.id DESC
     LIMIT $2::integer`,
    [stateFilter, limit],
  );

  const events = await hydrateInboxEventItems(tx, rowsRes.rows, meta.timezone);
  const pendingReviews = await listPendingBankReviews(tx);
  const counts = countsRes.rows[0];
  const eventReviewCount = Number.parseInt(
    counts?.review_required_count ?? "0",
    10,
  );
  return {
    events,
    pendingCount: Number.parseInt(counts?.pending_count ?? "0", 10),
    reviewRequiredCount: Math.max(eventReviewCount, pendingReviews.length),
    pendingReviews,
  };
}

/**
 * Updates editable fields on a pending (or unbooked review_required) private
 * inbox event without writing anything to the ledger.
 */
export async function patchInboxEvent(
  tx: Tx,
  ctx: Ctx,
  eventId: Id,
  input: PatchInboxEventBodyDto,
): Promise<InboxEventItemDto> {
  if (!isUuid(eventId)) {
    throw new ValidationError("Invalid inbox event ID: expected UUID", {
      code: "INVALID_UUID",
    });
  }
  await assertLiveInboxWriter(tx, ctx);
  await assertInboxModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);

  const lockedRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    alias_id: string;
    amount_minor: string;
    currency: string;
    occurred_at: Date | string;
    merchant: string;
    state: InboxState;
    booking_ref: string | null;
    revision: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, alias_id, amount_minor::text AS amount_minor,
       currency, occurred_at, merchant, state, booking_ref,
       revision::text AS revision
     FROM public.inbox_events
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
       AND visibility = 'private'
       AND owner_user_id = app_rls.ctx_user_id()
     FOR UPDATE`,
    [eventId],
  );
  const current = lockedRes.rows[0];
  if (!current) {
    throw new NotFoundError("Inbox event not found", { code: "NOT_FOUND" });
  }
  if (
    current.state !== "pending" &&
    !(current.state === "review_required" && current.booking_ref === null)
  ) {
    throw new ConflictError(
      "Only pending or unbooked review_required inbox events can be edited",
      { code: "INBOX_EVENT_NOT_EDITABLE" },
    );
  }
  if (BigInt(current.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Inbox event was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: current.revision,
      },
    });
  }

  let nextAliasId = current.alias_id;
  if (input.aliasId !== undefined) {
    const aliasCheck = await tx.client.query<{ id: string }>(
      `SELECT ia.id
       FROM public.inbox_aliases AS ia
       JOIN public.accounts AS a
         ON a.workspace_id = ia.workspace_id
        AND a.scope_id = ia.scope_id
        AND a.id = ia.account_id
       WHERE ia.workspace_id = $1::uuid
         AND ia.scope_id = $2::uuid
         AND ia.id = $3::uuid
         AND a.archived_at IS NULL
       LIMIT 1`,
      [current.workspace_id, current.scope_id, input.aliasId],
    );
    if (!aliasCheck.rows[0]) {
      throw new ValidationError("Invalid or unavailable inbox account alias", {
        code: "INBOX_ALIAS_INVALID",
      });
    }
    nextAliasId = input.aliasId;
  }

  const nextMerchant =
    input.merchant !== undefined ? input.merchant.trim() : current.merchant;
  assertNoCardSecretsInText(nextMerchant, "merchant");
  const nextAmountMinor =
    input.amountMinor !== undefined
      ? assertPgBigInt(BigInt(input.amountMinor), "amountMinor").toString(10)
      : current.amount_minor;
  if (BigInt(nextAmountMinor) === 0n) {
    throw new ValidationError("amountMinor must be non-zero", {
      code: "INVALID_AMOUNT",
    });
  }
  const nextCurrency =
    input.currency !== undefined
      ? normalizeCurrency(input.currency)
      : normalizeCurrency(current.currency);
  const nextOccurredAt =
    input.occurredAt !== undefined
      ? new Date(input.occurredAt).toISOString()
      : toIsoInstant(current.occurred_at);

  await tx.client.query(
    `UPDATE public.inbox_events
     SET alias_id = $2::uuid,
         merchant = $3::text,
         amount_minor = $4::bigint,
         currency = $5::text,
         occurred_at = $6::timestamptz,
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid`,
    [
      current.id,
      nextAliasId,
      nextMerchant,
      nextAmountMinor,
      nextCurrency,
      nextOccurredAt,
    ],
  );

  return loadSingleEventDto(tx, current.id, meta.timezone);
}

/**
 * Rejects a pending (or unbooked review_required) private inbox event with
 * strictly zero ledger writes.
 */
export async function rejectInboxEvent(
  tx: Tx,
  ctx: Ctx,
  eventId: Id,
  revision: bigint,
): Promise<{ readonly state: "rejected"; readonly event: InboxEventItemDto }> {
  if (!isUuid(eventId)) {
    throw new ValidationError("Invalid inbox event ID: expected UUID", {
      code: "INVALID_UUID",
    });
  }
  if (revision < 1n) {
    throw new ValidationError("Invalid revision: must be >= 1", {
      code: "INVALID_REVISION",
    });
  }
  await assertLiveInboxWriter(tx, ctx);
  await assertInboxModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);

  const lockedRes = await tx.client.query<{
    id: string;
    state: InboxState;
    booking_ref: string | null;
    revision: string;
  }>(
    `SELECT id, state, booking_ref, revision::text AS revision
     FROM public.inbox_events
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
       AND visibility = 'private'
       AND owner_user_id = app_rls.ctx_user_id()
     FOR UPDATE`,
    [eventId],
  );
  const current = lockedRes.rows[0];
  if (!current) {
    throw new NotFoundError("Inbox event not found", { code: "NOT_FOUND" });
  }

  if (current.state === "rejected") {
    const event = await loadSingleEventDto(tx, current.id, meta.timezone);
    return { state: "rejected", event };
  }

  if (
    current.state !== "pending" &&
    !(current.state === "review_required" && current.booking_ref === null)
  ) {
    throw new ConflictError(
      `Cannot reject inbox event in state '${current.state}'`,
      { code: "INBOX_EVENT_NOT_PENDING" },
    );
  }

  if (BigInt(current.revision) !== revision) {
    throw new ConflictError("Inbox event was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: revision.toString(10),
        currentRevision: current.revision,
      },
    });
  }

  await tx.client.query(
    `UPDATE public.inbox_events
     SET state = 'rejected',
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid`,
    [current.id],
  );

  const event = await loadSingleEventDto(tx, current.id, meta.timezone);
  return { state: "rejected", event };
}

/**
 * Detailed domain implementation of inbox event acceptance.
 *
 * Guarantees:
 * - Deterministic lock hierarchy matching `reconcile.ts`:
 *   `pg_advisory_xact_lock('tresorium:reconcile:' || accountId)` ->
 *   `accounts FOR SHARE` -> `inbox_events FOR UPDATE` ->
 *   existing `transactions` (if matching) / `post(...)`.
 * - Unauthorized or foreign target accounts (including foreign shared accounts) return 404.
 * - Checks for pre-existing bank postings on the target account BEFORE calling `post(...)`:
 *   unambiguous bank match links without duplicate posting (`matched`); ambiguous candidates
 *   escalate to `review_required` (`transactionId: null`) unless explicitly disambiguated.
 * - Posts strictly with `status='posted'`, `source='inbox'`, and a separate `inbox_bookings`
 *   record (`reconciliation_state='awaiting_bank'`), NEVER any `pending` status in `transactions`.
 * - Double-accepting (same transaction, retries, or concurrent requests) NEVER posts twice.
 * - When targeting a `shared` account, publishes ONLY a minimal `inbox_bookings` record
 *   (`event_id IS NULL`) linked by an unpredictable random `booking_ref` — zero notification
 *   fields and zero direct private->shared FK.
 * - Optional selective M2 settlement sharing (`share(...)`) when posting to a private account
 *   and the `household` module is enabled.
 */
export async function acceptInboxDetailed(
  tx: Tx,
  ctx: Ctx,
  eventId: Id,
  accountId: Id,
  revision: bigint,
  fx: Quote,
  options: AcceptInboxOptions = {},
): Promise<AcceptInboxDetailedResult> {
  if (!isUuid(eventId)) {
    throw new ValidationError("Invalid inbox event ID: expected UUID", {
      code: "INVALID_UUID",
    });
  }
  if (!isUuid(accountId)) {
    throw new ValidationError("Invalid account ID: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  if (revision < 1n) {
    throw new ValidationError("Invalid revision: must be >= 1", {
      code: "INVALID_REVISION",
    });
  }
  if (
    options.linkExistingTransactionId !== undefined &&
    !isUuid(options.linkExistingTransactionId)
  ) {
    throw new ValidationError("Invalid linkExistingTransactionId: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }
  if (options.linkExistingTransactionId !== undefined && options.forcePostNew === true) {
    throw new ValidationError(
      "Cannot specify both linkExistingTransactionId and forcePostNew",
      { code: "VALIDATION_ERROR" },
    );
  }
  assertNoCardSecretsInText(options.merchant, "merchant");
  assertNoCardSecretsInText(options.title, "title");
  assertNoCardSecretsInText(options.costCenter, "costCenter");
  assertNoCardSecretsInText(options.shareLabel, "shareLabel");

  await assertLiveInboxWriter(tx, ctx);
  await assertInboxModuleEnabled(tx);

  if (options.shareToHousehold === true) {
    const householdOn = await enabled(tx, "household");
    if (!householdOn) {
      throw new ForbiddenError(
        "Module 'household' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
  }

  // 1. Serialize target account writes with CSV/PSD2 reconcile() BEFORE row locks
  //    (strict lock hierarchy matching reconcile.ts: tresorium:reconcile:<accountId>
  //     -> accounts FOR SHARE -> inbox_events FOR UPDATE -> transactions/post).
  await tx.client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:reconcile:' || $1::text, 0)
     )`,
    [accountId.toLowerCase()],
  );

  // 2. Lock & verify target account (404 whenever account does not exist or caller lacks write permission, e.g. foreign shared!)
  const accRes = await tx.client.query<TargetAccountRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       currency,
       archived_at
     FROM public.accounts
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
       AND app_rls.can_write_row(workspace_id, owner_user_id, visibility)
     LIMIT 1
     FOR SHARE`,
    [accountId],
  );
  const targetAccount = accRes.rows[0];
  if (!targetAccount) {
    throw new NotFoundError("Target account not found or inaccessible", {
      code: "NOT_FOUND",
    });
  }

  // 3. Lock the caller's private inbox event row FOR UPDATE
  const eventRes = await tx.client.query<InboxEventJoinedRow>(
    `SELECT
       ie.id,
       ie.workspace_id,
       ie.scope_id,
       ie.owner_user_id,
       ie.visibility,
       ie.alias_id,
       ia.alias AS account_alias,
       ia.account_id AS default_account_id,
       a.name AS default_account_name,
       a.currency AS default_account_currency,
       ie.source,
       ie.external_event_id,
       ie.amount_minor::text AS amount_minor,
       ie.currency,
       ie.occurred_at,
       ie.merchant,
       ie.state,
       ie.booking_ref,
       ie.expires_at,
       (ie.expires_at <= now()) AS is_expired,
       ie.created_at,
       ie.updated_at,
       ie.revision::text AS revision
     FROM public.inbox_events AS ie
     JOIN public.inbox_aliases AS ia
       ON ia.workspace_id = ie.workspace_id
      AND ia.scope_id = ie.scope_id
      AND ia.id = ie.alias_id
     JOIN public.accounts AS a
       ON a.workspace_id = ia.workspace_id
      AND a.scope_id = ia.scope_id
      AND a.id = ia.account_id
     WHERE ie.id = $1::uuid
       AND ie.workspace_id = app_rls.ctx_workspace_id()
       AND ie.visibility = 'private'
       AND ie.owner_user_id = app_rls.ctx_user_id()
     FOR UPDATE OF ie`,
    [eventId],
  );
  const event = eventRes.rows[0];
  if (!event) {
    throw new NotFoundError("Inbox event not found", { code: "NOT_FOUND" });
  }

  if (targetAccount.archived_at !== null) {
    throw new ConflictError(
      "Cannot book inbox event onto an archived account",
      { code: "ACCOUNT_ARCHIVED" },
    );
  }
  if (
    options.shareToHousehold === true &&
    targetAccount.visibility !== "private"
  ) {
    throw new ValidationError(
      "Selective household settlement sharing is only available when booking to a private account",
      { code: "PRIVATE_ACCOUNT_REQUIRED" },
    );
  }

  // 4. Handle idempotent re-acceptance if already booked (accepted / matched / booked review_required)
  const existingBooking = await loadExistingBookingForEvent(tx, event);
  if (
    existingBooking !== null ||
    event.state === "accepted" ||
    event.state === "matched"
  ) {
    if (!existingBooking) {
      throw new ConflictError(
        "Inbox event was already accepted but its booking record is inaccessible",
        { code: "INBOX_EVENT_ALREADY_BOOKED" },
      );
    }
    if (existingBooking.account_id.toLowerCase() !== targetAccount.id.toLowerCase()) {
      throw new ConflictError(
        "Inbox event was already accepted onto a different account",
        { code: "INBOX_EVENT_ALREADY_BOOKED" },
      );
    }
    const existingShareId = await findSharedSettlementIdForTransaction(
      tx,
      existingBooking.transaction_id,
    );
    return {
      state: event.state,
      transactionId: existingBooking.transaction_id,
      bookingId: existingBooking.id,
      bookingRef: existingBooking.booking_ref,
      reconciliationState: existingBooking.reconciliation_state,
      sharedSettlementId: existingShareId,
      alreadyAccepted: true,
      ambiguousMatches: [],
      eventRevision: BigInt(event.revision),
    };
  }

  // 4. Reject terminal non-pending states and stale revisions
  if (event.state === "rejected") {
    throw new ConflictError("Rejected inbox event cannot be accepted", {
      code: "INBOX_EVENT_REJECTED",
    });
  }
  if (event.state === "expired" || (event.state === "pending" && event.is_expired)) {
    throw new ConflictError("Expired inbox event cannot be accepted", {
      code: "INBOX_EVENT_EXPIRED",
    });
  }
  if (
    event.state === "review_required" &&
    options.linkExistingTransactionId === undefined &&
    options.forcePostNew !== true
  ) {
    throw new ConflictError(
      "Inbox event requires explicit review disambiguation (linkExistingTransactionId or forcePostNew)",
      { code: "INBOX_REVIEW_REQUIRED" },
    );
  }
  if (BigInt(event.revision) !== revision) {
    throw new ConflictError("Inbox event was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: revision.toString(10),
        currentRevision: event.revision,
      },
    });
  }

  // 5. Resolve effective booking fields and validate currency match
  const meta = await getWorkspaceMeta(tx);
  const effectiveAmountMinor =
    options.amountMinor !== undefined
      ? assertPgBigInt(BigInt(options.amountMinor), "amountMinor")
      : assertPgBigInt(BigInt(event.amount_minor), "inbox_events.amount_minor");
  if (effectiveAmountMinor === 0n) {
    throw new ValidationError("Transaction amountMinor must be non-zero", {
      code: "INVALID_AMOUNT",
    });
  }

  const eventCurrency = normalizeCurrency(event.currency);
  const accountCurrency = normalizeCurrency(targetAccount.currency);
  if (eventCurrency !== accountCurrency) {
    throw new ValidationError(
      `Inbox event currency (${eventCurrency}) does not match target account currency (${accountCurrency})`,
      {
        code: "CURRENCY_MISMATCH",
        details: {
          accountCurrency,
          eventCurrency,
        },
      },
    );
  }

  const effectiveMerchant = (options.merchant ?? event.merchant).trim();
  if (effectiveMerchant.length === 0 || effectiveMerchant.length > 160) {
    throw new ValidationError("Merchant must be between 1 and 160 characters", {
      code: "INVALID_MERCHANT",
    });
  }
  const effectiveTitle = (options.title ?? "").trim();
  const defaultDay = instantToDayInTimeZone(event.occurred_at, meta.timezone);
  const effectiveBookedOn = options.bookedOn
    ? assertIsoDay(options.bookedOn)
    : defaultDay;
  const effectiveOccurredOn =
    options.occurredOn !== undefined
      ? options.occurredOn !== null
        ? assertIsoDay(options.occurredOn)
        : null
      : defaultDay;

  const maybeShareTransaction = async (txId: Id): Promise<Id | null> => {
    if (options.shareToHousehold !== true) {
      return null;
    }
    const existingShare = await findSharedSettlementIdForTransaction(tx, txId);
    if (existingShare !== null) {
      return existingShare;
    }
    return share(tx, txId, options.shareIncludeReceipt ?? false, {
      ...options.settlementOptions,
      ...(options.shareLabel !== undefined ? { label: options.shareLabel } : {}),
      ...(options.shareSourceDocumentId !== undefined
        ? { sourceDocumentId: options.shareSourceDocumentId }
        : {}),
    });
  };

  const linkToExistingTransaction = async (
    matchedTxId: Id,
    settledOn: Day,
    bankConfirmation?: {
      readonly source: string;
      readonly sourceRef: string;
      readonly bankRowPayloadJson?: string | null;
    },
  ): Promise<AcceptInboxDetailedResult> => {
    const bookingRef = generateDistinctUuid([event.id, matchedTxId]);
    const bookingId = generateDistinctUuid([event.id, matchedTxId, bookingRef]);

    await tx.client.query(
      `INSERT INTO public.inbox_bookings (
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         transaction_id,
         event_id,
         booking_ref,
         reconciliation_state,
         settled_on
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::uuid,
         $5::text,
         $6::uuid,
         $7::uuid,
         $8::uuid,
         'matched',
         $9::date
       )`,
      [
        bookingId,
        targetAccount.workspace_id,
        targetAccount.scope_id,
        targetAccount.owner_user_id,
        targetAccount.visibility,
        matchedTxId,
        targetAccount.visibility === "private" ? event.id : null,
        bookingRef,
        settledOn,
      ],
    );

    if (
      bankConfirmation &&
      bankConfirmation.source.trim().length > 0 &&
      bankConfirmation.sourceRef.trim().length > 0
    ) {
      const payloadJson = bankConfirmation.bankRowPayloadJson ?? null;
      await tx.client.query(
        `INSERT INTO public.booking_confirmations (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           transaction_id,
           booking_id,
           state,
           account_id,
           batch_id,
           source,
           source_ref,
           bank_row_version,
           bank_row_payload
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           $5::uuid,
           $6::uuid,
           'confirmed',
           $7::uuid,
           NULL::uuid,
           $8::text,
           $9::text,
           $10::integer,
           $11::jsonb
         )
         ON CONFLICT (workspace_id, scope_id, transaction_id, source, source_ref)
           WHERE batch_id IS NULL
           DO NOTHING`,
        [
          targetAccount.workspace_id,
          targetAccount.scope_id,
          targetAccount.owner_user_id,
          targetAccount.visibility,
          matchedTxId,
          bookingId,
          targetAccount.id,
          bankConfirmation.source.trim().slice(0, 64),
          bankConfirmation.sourceRef.trim().slice(0, 256),
          payloadJson !== null ? 1 : null,
          payloadJson,
        ],
      );
    }

    const updRes = await tx.client.query<{ revision: string }>(
      `UPDATE public.inbox_events
       SET state = 'matched',
           booking_ref = $2::uuid,
           merchant = $3::text,
           amount_minor = $4::bigint,
           updated_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid
       RETURNING revision::text AS revision`,
      [
        event.id,
        bookingRef,
        effectiveMerchant,
        effectiveAmountMinor.toString(10),
      ],
    );

    const sharedSettlementId = await maybeShareTransaction(matchedTxId);
    return {
      state: "matched",
      transactionId: matchedTxId,
      bookingId,
      bookingRef,
      reconciliationState: "matched",
      sharedSettlementId,
      alreadyAccepted: false,
      ambiguousMatches: [],
      eventRevision: BigInt(updRes.rows[0]!.revision),
    };
  };

  // 6. Check prior bank bookings BEFORE calling post(...)
  const resolveAnonymousBankPayloadJson = async (txRow: {
    readonly id: string;
    readonly booked_on: string;
    readonly occurred_on: string | null;
    readonly amount_minor: string;
    readonly currency: string;
    readonly payee: string;
    readonly title: string;
    readonly source_id: string | null;
    readonly fingerprint: string | null;
  }): Promise<string | null> => {
    if (txRow.source_id !== null) {
      return null;
    }

    // Prefer the original bank-row payload already preserved on an earlier
    // confirmed booking_confirmation (captured at CSV/PSD2 import time BEFORE
    // any user rename/edit!).
    const priorPayloadRes = await tx.client.query<{
      bank_row_payload: Record<string, unknown>;
    }>(
      `SELECT bank_row_payload
       FROM public.booking_confirmations
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
         AND state = 'confirmed'
         AND bank_row_payload IS NOT NULL
         AND (bank_row_payload->>'sourceId') IS NULL
       ORDER BY confirmed_at ASC, id ASC
       LIMIT 1`,
      [targetAccount.workspace_id, targetAccount.scope_id, txRow.id],
    );
    const preserved = priorPayloadRes.rows[0]?.bank_row_payload;
    if (preserved) {
      return JSON.stringify({ ...preserved, sourceId: null });
    }

    // Fallback for legacy committed CSV rows lacking an import-time confirmation:
    // recover the original bank payee/title from committed import_rows.
    const importRowRes = await tx.client.query<{
      booked_on: string;
      occurred_on: string | null;
      amount_minor: string;
      currency: string;
      payee: string;
      title: string;
      fingerprint: string | null;
    }>(
      `SELECT
         ir.booked_on::text AS booked_on,
         ir.occurred_on::text AS occurred_on,
         ir.amount_minor::text AS amount_minor,
         ir.currency,
         ir.payee,
         ir.title,
         ir.fingerprint
       FROM public.import_rows AS ir
       JOIN public.import_batches AS ib
         ON ib.workspace_id = ir.workspace_id
        AND ib.scope_id = ir.scope_id
        AND ib.id = ir.batch_id
       WHERE ir.workspace_id = $1::uuid
         AND ir.scope_id = $2::uuid
         AND ir.transaction_id = $3::uuid
         AND ir.decision = 'import'
         AND ir.source_id IS NULL
         AND ib.status = 'committed'
       ORDER BY ir.created_at ASC, ir.id ASC
       LIMIT 1`,
      [targetAccount.workspace_id, targetAccount.scope_id, txRow.id],
    );
    const origImportRow = importRowRes.rows[0];
    const sourceRow = origImportRow ?? txRow;

    const payload: Record<string, string | null> = {
      sourceId: null,
      booked: assertIsoDay(String(sourceRow.booked_on).slice(0, 10)),
      amountMinor: assertPgBigInt(
        BigInt(sourceRow.amount_minor),
        "transactions.amount_minor",
      ).toString(10),
      currency: normalizeCurrency(sourceRow.currency),
      payee: sourceRow.payee,
      title: sourceRow.title,
    };
    if (sourceRow.occurred_on !== null) {
      payload.occurred = assertIsoDay(String(sourceRow.occurred_on).slice(0, 10));
    }
    const fpCandidate = sourceRow.fingerprint ?? txRow.fingerprint;
    if (fpCandidate !== null && /^[0-9a-f]{64}$/.test(fpCandidate)) {
      payload.fingerprint = fpCandidate;
    }
    return JSON.stringify(payload);
  };

  if (options.linkExistingTransactionId !== undefined) {
    const txRes = await tx.client.query<{
      id: string;
      account_id: string;
      booked_on: string;
      occurred_on: string | null;
      amount_minor: string;
      currency: string;
      payee: string;
      title: string;
      source: string;
      source_id: string | null;
      fingerprint: string | null;
      status: "posted" | "voided";
      posting_kind: "ordinary" | "balance_adjustment";
      revision: string;
      already_booked: boolean;
    }>(
      `SELECT
         t.id,
         t.account_id,
         t.booked_on::text AS booked_on,
         t.occurred_on::text AS occurred_on,
         t.amount_minor::text AS amount_minor,
         t.currency,
         t.payee,
         t.title,
         t.source,
         t.source_id,
         t.fingerprint,
         t.status,
         t.posting_kind,
         t.revision::text AS revision,
         EXISTS (
           SELECT 1
           FROM public.inbox_bookings AS ib
           WHERE ib.workspace_id = t.workspace_id
             AND ib.scope_id = t.scope_id
             AND ib.transaction_id = t.id
         ) AS already_booked
       FROM public.transactions AS t
       WHERE t.workspace_id = $1::uuid
         AND t.scope_id = $2::uuid
         AND t.id = $3::uuid
         AND t.account_id = $4::uuid
       LIMIT 1
       FOR UPDATE`,
      [
        targetAccount.workspace_id,
        targetAccount.scope_id,
        options.linkExistingTransactionId,
        targetAccount.id,
      ],
    );
    const existingTx = txRes.rows[0];
    if (!existingTx) {
      throw new NotFoundError(
        "Target existing transaction not found on the selected account",
        { code: "NOT_FOUND" },
      );
    }
    if (
      existingTx.status !== "posted" ||
      existingTx.posting_kind !== "ordinary"
    ) {
      throw new ValidationError(
        "Only posted ordinary transactions can be linked to an inbox event",
        { code: "INVALID_LINK_TRANSACTION" },
      );
    }
    if (existingTx.already_booked) {
      throw new ConflictError(
        "Transaction is already linked to another inbox booking",
        { code: "TRANSACTION_ALREADY_BOOKED" },
      );
    }
    if (
      options.expectedTransactionRevision !== undefined &&
      BigInt(existingTx.revision) !== options.expectedTransactionRevision
    ) {
      throw new ConflictError(
        "Target transaction was modified concurrently; please retry",
        { code: "CONCURRENT_MODIFICATION" },
      );
    }
    if (
      normalizeCurrency(existingTx.currency) !== accountCurrency ||
      BigInt(existingTx.amount_minor) !== effectiveAmountMinor
    ) {
      throw new ValidationError(
        "Linked transaction currency and amount must match the inbox event",
        { code: "LINK_TRANSACTION_MISMATCH" },
      );
    }

    const bankSourceRef =
      existingTx.source_id ?? existingTx.fingerprint ?? existingTx.id;
    const bankRowPayloadJson = await resolveAnonymousBankPayloadJson(existingTx);
    return linkToExistingTransaction(
      existingTx.id,
      assertIsoDay(String(existingTx.booked_on).slice(0, 10)),
      {
        source: existingTx.source,
        sourceRef: bankSourceRef,
        bankRowPayloadJson,
      },
    );
  }

  if (options.forcePostNew !== true) {
    // Load ALL unbooked posted bank rows on targetAccount within ±INBOX_PROPOSAL_WINDOW_DAYS
    // (no exact amount/sign/currency pre-filter and no silent LIMIT truncation) so
    // matchInboxDetailed catches tips, partial settlements, FX differences, and reversals.
    const windowBankRows = await findPreExistingBankCandidatesInWindow(tx, {
      workspaceId: targetAccount.workspace_id,
      scopeId: targetAccount.scope_id,
      accountId: targetAccount.id,
      day: effectiveBookedOn,
    });

    if (windowBankRows.length > 0) {
      // Also load ALL competing sibling pending (unexpired) / review_required (unbooked) inbox
      // events targeting the same account within ±(2 * INBOX_PROPOSAL_WINDOW_DAYS) so two
      // competing notifications can never auto-match unambiguously to a single bank transaction.
      const siblingRes = await tx.client.query<{
        id: string;
        amount_minor: string;
        currency: string;
        occurred_at: Date | string;
        merchant: string;
        state: InboxState;
      }>(
        `SELECT
           ie.id,
           ie.amount_minor::text AS amount_minor,
           ie.currency,
           ie.occurred_at,
           ie.merchant,
           ie.state
         FROM public.inbox_events AS ie
         JOIN public.inbox_aliases AS ia
           ON ia.workspace_id = ie.workspace_id
          AND ia.scope_id = ie.scope_id
          AND ia.id = ie.alias_id
         WHERE ie.workspace_id = $1::uuid
           AND ie.scope_id = $2::uuid
           AND ie.visibility = 'private'
           AND ie.owner_user_id = $3::uuid
           AND ie.id <> $4::uuid
           AND ie.booking_ref IS NULL
           AND ia.account_id = $5::uuid
           AND (
             (ie.state = 'pending' AND ie.expires_at > now())
             OR ie.state = 'review_required'
           )
           AND ie.occurred_at >= ($6::date - ($7::integer * interval '1 day'))
           AND ie.occurred_at <= ($6::date + (($7::integer + 1) * interval '1 day'))
         ORDER BY ie.occurred_at ASC, ie.id ASC`,
        [
          event.workspace_id,
          event.scope_id,
          event.owner_user_id,
          event.id,
          targetAccount.id,
          effectiveBookedOn,
          INBOX_PROPOSAL_WINDOW_DAYS * 2,
        ],
      );

      const eventCand: InboxCandidate = {
        id: event.id,
        accountId: targetAccount.id,
        scopeId: targetAccount.scope_id,
        reference: null,
        uncertain: false,
        row: {
          sourceId: null,
          booked: effectiveBookedOn,
          occurred: effectiveOccurredOn,
          amount: { minor: effectiveAmountMinor, currency: accountCurrency },
          payee: effectiveMerchant,
          title: effectiveTitle,
        },
      };
      const siblingCands: InboxCandidate[] = siblingRes.rows.map((sib) => {
        const sibDay = instantToDayInTimeZone(sib.occurred_at, meta.timezone);
        return {
          id: sib.id,
          accountId: targetAccount.id,
          scopeId: targetAccount.scope_id,
          reference: null,
          uncertain: sib.state === "review_required",
          row: {
            sourceId: null,
            booked: sibDay,
            occurred: sibDay,
            amount: {
              minor: assertPgBigInt(
                BigInt(sib.amount_minor),
                "inbox_events.amount_minor",
              ),
              currency: normalizeCurrency(sib.currency),
            },
            payee: sib.merchant,
            title: "",
          },
        };
      });
      const bankCandById = new Map<Id, CandidateBankTxWithRevision>();
      const bankCands: InboxCandidate[] = windowBankRows.map((m) => {
        bankCandById.set(m.transactionId, m);
        return {
          id: m.transactionId,
          accountId: m.accountId,
          scopeId: targetAccount.scope_id,
          reference: m.sourceId,
          uncertain: false,
          row: {
            sourceId: m.sourceId,
            booked: m.bookedOn,
            occurred: m.occurredOn,
            amount: { minor: BigInt(m.amountMinor), currency: m.currency },
            payee: m.payee,
            title: m.title,
          },
        };
      });
      const allEventCands = [eventCand, ...siblingCands];
      const matchRes = matchInboxDetailed(allEventCands, bankCands);
      const matchOutcome = matchRes.matches.get(event.id);

      if (matchOutcome && matchOutcome !== "review_required") {
        const observedBank = bankCandById.get(matchOutcome);
        if (!observedBank) {
          throw new ConflictError(
            "Matched bank transaction could not be verified; please retry",
            { code: "CONCURRENT_MODIFICATION" },
          );
        }

        if (options.onBeforeVerifyBankMatch) {
          await options.onBeforeVerifyBankMatch();
        }

        // Re-read and lock the matched transaction FOR UPDATE, strictly verifying
        // observed revision AND full match predicate so concurrent edits can never
        // produce a stale automatic link or fall through into double-posting.
        const verifyMatchRes = await tx.client.query<{
          id: string;
          account_id: string;
          booked_on: string;
          occurred_on: string | null;
          amount_minor: string;
          currency: string;
          payee: string;
          title: string;
          source: string;
          source_id: string | null;
          fingerprint: string | null;
          status: "posted" | "voided";
          posting_kind: "ordinary" | "balance_adjustment";
          revision: string;
          already_booked: boolean;
        }>(
          `SELECT
             t.id,
             t.account_id,
             t.booked_on::text AS booked_on,
             t.occurred_on::text AS occurred_on,
             t.amount_minor::text AS amount_minor,
             t.currency,
             t.payee,
             t.title,
             t.source,
             t.source_id,
             t.fingerprint,
             t.status,
             t.posting_kind,
             t.revision::text AS revision,
             EXISTS (
               SELECT 1
               FROM public.inbox_bookings AS ib
               WHERE ib.workspace_id = t.workspace_id
                 AND ib.scope_id = t.scope_id
                 AND ib.transaction_id = t.id
             ) AS already_booked
           FROM public.transactions AS t
           WHERE t.workspace_id = $1::uuid
             AND t.scope_id = $2::uuid
             AND t.id = $3::uuid
           LIMIT 1
           FOR UPDATE`,
          [
            targetAccount.workspace_id,
            targetAccount.scope_id,
            matchOutcome,
          ],
        );
        const locked = verifyMatchRes.rows[0];
        if (
          !locked ||
          locked.account_id !== targetAccount.id ||
          locked.status !== "posted" ||
          locked.posting_kind !== "ordinary" ||
          locked.already_booked ||
          BigInt(locked.revision) !== observedBank.revision
        ) {
          throw new ConflictError(
            "Bank transaction was modified concurrently; please retry",
            {
              code: "CONCURRENT_MODIFICATION",
              details: { transactionId: matchOutcome },
            },
          );
        }

        const lockedBookedOn = assertIsoDay(String(locked.booked_on).slice(0, 10));
        const lockedOccurredOn = locked.occurred_on
          ? assertIsoDay(String(locked.occurred_on).slice(0, 10))
          : null;
        const lockedAmountMinor = assertPgBigInt(
          BigInt(locked.amount_minor),
          "transactions.amount_minor",
        );
        const lockedCurrency = normalizeCurrency(locked.currency);
        const lockedBankCand: InboxCandidate = {
          id: locked.id,
          accountId: locked.account_id,
          scopeId: targetAccount.scope_id,
          reference: locked.source_id,
          uncertain: false,
          row: {
            sourceId: locked.source_id,
            booked: lockedBookedOn,
            occurred: lockedOccurredOn,
            amount: { minor: lockedAmountMinor, currency: lockedCurrency },
            payee: locked.payee,
            title: locked.title,
          },
        };
        const lockedMatchCheck = matchInboxDetailed(allEventCands, [
          lockedBankCand,
        ]);
        if (lockedMatchCheck.matches.get(event.id) !== locked.id) {
          throw new ConflictError(
            "Bank transaction no longer satisfies automatic match predicate after concurrent edit",
            {
              code: "CONCURRENT_MODIFICATION",
              details: { transactionId: locked.id },
            },
          );
        }

        const lockedBankPayloadJson =
          await resolveAnonymousBankPayloadJson(locked);
        return linkToExistingTransaction(locked.id, lockedBookedOn, {
          source: locked.source,
          sourceRef: locked.source_id ?? locked.fingerprint ?? locked.id,
          bankRowPayloadJson: lockedBankPayloadJson,
        });
      }

      if (matchOutcome === "review_required") {
        const reviewCandIds = new Set(
          matchRes.eventReviews.get(event.id)?.candidateIds ?? [],
        );
        const ambiguousMatches = windowBankRows
          .filter((row) => reviewCandIds.has(row.transactionId))
          .slice(0, 10)
          .map(stripRevisionFromCandidate);

        const revRes = await tx.client.query<{ revision: string }>(
          `UPDATE public.inbox_events
           SET state = 'review_required',
               updated_at = now(),
               revision = revision + 1
           WHERE id = $1::uuid
           RETURNING revision::text AS revision`,
          [event.id],
        );
        return {
          state: "review_required",
          transactionId: null,
          bookingId: null,
          bookingRef: null,
          reconciliationState: null,
          sharedSettlementId: null,
          alreadyAccepted: false,
          ambiguousMatches,
          eventRevision: BigInt(revRes.rows[0]!.revision),
        };
      }
    }
  }

  // 7. Validate prepared FX quote against locked rows before posting (mirrors createTransaction)
  const baseCurrency = normalizeCurrency(meta.baseCurrency);
  let effectiveFx: Quote;
  if (options.preparedFx !== undefined) {
    if (options.preparedFx !== null) {
      if (
        options.preparedFx.fromCurrency !== accountCurrency ||
        options.preparedFx.toCurrency !== baseCurrency ||
        options.preparedFx.bookedOn !== effectiveBookedOn
      ) {
        throw new ConflictError(
          "Account currency, workspace base currency, or booking date changed concurrently; please retry",
          { code: "CURRENCY_CHANGED_CONCURRENTLY" },
        );
      }
      effectiveFx = options.preparedFx.quote;
    } else if (accountCurrency === baseCurrency) {
      effectiveFx = buildIdentityQuote(accountCurrency, effectiveBookedOn);
    } else {
      throw new ConflictError(
        "Account or workspace currency changed concurrently; please retry",
        { code: "CURRENCY_CHANGED_CONCURRENTLY" },
      );
    }
  } else {
    effectiveFx = fx;
  }

  // 8. No prior bank booking matched: post immediately with status='posted', source='inbox'
  const bankRow: BankRow = {
    sourceId: null,
    booked: effectiveBookedOn,
    occurred: effectiveOccurredOn,
    amount: { minor: effectiveAmountMinor, currency: accountCurrency },
    payee: effectiveMerchant,
    title: effectiveTitle,
  };

  const fingerprint = await computeTransactionFingerprint({
    accountId: targetAccount.id,
    currency: accountCurrency,
    amountMinor: effectiveAmountMinor,
    payee: effectiveMerchant,
    title: effectiveTitle,
  });

  // Explicit categoryId wins; otherwise apply existing rules engine in target account scope
  let resolvedCategoryId: Id | null = options.categoryId ?? null;
  let matchedRuleOrigin: {
    readonly categoryId: Id;
    readonly ruleId: Id;
    readonly packId: string | null;
    readonly packVersion: string | null;
  } | null = null;
  if (options.categoryId === undefined) {
    const scopeRules = await loadActiveScopeRules(
      tx,
      targetAccount.workspace_id,
      targetAccount.scope_id,
    );
    if (scopeRules.length > 0) {
      const hit = classifyWithOrigin(bankRow, targetAccount.id, scopeRules);
      if (hit !== null) {
        resolvedCategoryId = hit.categoryId;
        const matchedRule = scopeRules.find((r) => r.id === hit.ruleId);
        const activePack =
          matchedRule?.pack?.state === "active" ? matchedRule.pack : null;
        matchedRuleOrigin = {
          categoryId: hit.categoryId,
          ruleId: hit.ruleId,
          packId: activePack?.packId ?? null,
          packVersion: activePack?.packVersion ?? null,
        };
      }
    }
  }

  const transactionId = await post(tx, targetAccount.id, bankRow, effectiveFx, {
    categoryId: resolvedCategoryId,
    paymentMethodId: options.paymentMethodId ?? null,
    source: "inbox",
    fingerprint,
    fxMode: "ledger",
    taxDeductiblePctBps: options.taxDeductiblePctBps ?? null,
    costCenter: options.costCenter ?? null,
  });

  if (matchedRuleOrigin !== null) {
    await recordCategoryOrigin(tx, {
      workspaceId: targetAccount.workspace_id,
      scopeId: targetAccount.scope_id,
      transactionId,
      ruleId: matchedRuleOrigin.ruleId,
      categoryId: matchedRuleOrigin.categoryId,
      previousCategoryId: null,
      packId: matchedRuleOrigin.packId,
      packVersion: matchedRuleOrigin.packVersion,
    });
  }

  // Create minimal inbox_bookings record in target transaction's scope (private OR shared)
  const bookingRef = generateDistinctUuid([event.id, transactionId]);
  const bookingId = generateDistinctUuid([event.id, transactionId, bookingRef]);

  await tx.client.query(
    `INSERT INTO public.inbox_bookings (
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       transaction_id,
       event_id,
       booking_ref,
       reconciliation_state,
       settled_on
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::uuid,
       $5::text,
       $6::uuid,
       $7::uuid,
       $8::uuid,
       'awaiting_bank',
       NULL
     )`,
    [
      bookingId,
      targetAccount.workspace_id,
      targetAccount.scope_id,
      targetAccount.owner_user_id,
      targetAccount.visibility,
      transactionId,
      targetAccount.visibility === "private" ? event.id : null,
      bookingRef,
    ],
  );

  const updRes = await tx.client.query<{ revision: string }>(
    `UPDATE public.inbox_events
     SET state = 'accepted',
         booking_ref = $2::uuid,
         merchant = $3::text,
         amount_minor = $4::bigint,
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid
     RETURNING revision::text AS revision`,
    [
      event.id,
      bookingRef,
      effectiveMerchant,
      effectiveAmountMinor.toString(10),
    ],
  );

  const sharedSettlementId = await maybeShareTransaction(transactionId);

  const targetScope: Scope = {
    workspace_id: targetAccount.workspace_id,
    scope_id: targetAccount.scope_id,
    owner_user_id: targetAccount.owner_user_id,
    visibility: targetAccount.visibility,
  };
  await recalculateScopeWealthFromDay(tx, ctx, targetScope, effectiveBookedOn);

  return {
    state: "accepted",
    transactionId,
    bookingId,
    bookingRef,
    reconciliationState: "awaiting_bank",
    sharedSettlementId,
    alreadyAccepted: false,
    ambiguousMatches: [],
    eventRevision: BigInt(updRes.rows[0]!.revision),
  };
}

/**
 * Public domain contract: accepts a pending private inbox event once and
 * immediately updates the target account balance (or links a pre-existing bank
 * booking without double-counting).
 */
export async function acceptInbox(
  tx: Tx,
  ctx: Ctx,
  eventId: Id,
  accountId: Id,
  revision: bigint,
  fx: Quote,
  options?: AcceptInboxOptions,
): Promise<AcceptInboxResult> {
  const outcome = await acceptInboxDetailed(
    tx,
    ctx,
    eventId,
    accountId,
    revision,
    fx,
    options,
  );
  return {
    state: outcome.state,
    transactionId: outcome.transactionId,
  };
}

/**
 * Registers the session-only Inbox review, edit, accept, and reject routes:
 * - `GET /api/v1/inbox`
 * - `PATCH /api/v1/inbox/:id`
 * - `POST /api/v1/inbox/:id/accept`
 * - `POST /api/v1/inbox/:id/reject`
 */
export function registerInboxBookingRoutes(
  app: FastifyInstance,
  options: RegisterInboxBookingRoutesOptions = {},
): void {
  // 1. GET /api/v1/inbox (session-only)
  registerV1Route(app, {
    method: "GET",
    path: "/inbox",
    scope: "read:transactions",
    requireSessionOnly: true,
    moduleKey: "inbox",
    summary:
      "List the caller's private inbox events with rule category suggestions and pre-existing bank match candidates (session-only)",
    tags: ["inbox"],
    querySchema: ListInboxQuerySchema,
    responseSchema: ListInboxResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped((tx) => listInboxEvents(tx, query));
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  // 2. PATCH /api/v1/inbox/:id (session-only)
  registerV1Route(app, {
    method: "PATCH",
    path: "/inbox/:id",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "inbox",
    idempotent: true,
    summary:
      "Edit a pending private inbox event before acceptance without touching the ledger (session-only, optimistic concurrency)",
    tags: ["inbox"],
    paramsSchema: InboxEventIdParamsSchema,
    bodySchema: PatchInboxEventBodySchema,
    responseSchema: InboxEventResponseSchema,
    handler: async ({ ctx, params, body, tx }) => {
      const event = await patchInboxEvent(tx!, ctx, params.id, body);
      return {
        statusCode: 200,
        body: { event },
      };
    },
  });

  // 3. POST /api/v1/inbox/:id/accept (session-only; resolves FX strictly outside DB write transaction)
  registerV1Route(app, {
    method: "POST",
    path: "/inbox/:id/accept",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "inbox",
    idempotent: true,
    summary:
      "Accept a private inbox event, linking an unambiguous pre-existing bank booking or immediately posting once with status='posted', source='inbox', and separate awaiting_bank reconciliation state (session-only)",
    tags: ["inbox"],
    paramsSchema: InboxEventIdParamsSchema,
    bodySchema: AcceptInboxEventBodySchema,
    responseSchema: AcceptInboxEventResponseSchema,
    prepare: async ({ params, body, withScope: runScoped }) => {
      // Linking an existing transaction never posts or requires FX
      if (body.linkExistingTransactionId !== undefined) {
        return null;
      }

      const preRead = await runScoped(async (rtx) => {
        const meta = await getWorkspaceMeta(rtx);
        const evtRes = await rtx.client.query<{
          id: string;
          occurred_at: Date | string;
          state: InboxState;
          currency: string;
          booking_ref: string | null;
          is_expired: boolean;
        }>(
          `SELECT
             id,
             occurred_at,
             state,
             currency,
             booking_ref,
             (expires_at <= now()) AS is_expired
           FROM public.inbox_events
           WHERE id = $1::uuid
             AND workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'private'
             AND owner_user_id = app_rls.ctx_user_id()
           LIMIT 1`,
          [params.id],
        );
        const evt = evtRes.rows[0];
        if (!evt) {
          return null;
        }
        // Skip external FX when the event will not post (already booked, terminal, expired, or unconfirmed review_required)
        if (
          evt.booking_ref !== null ||
          (evt.state !== "pending" && evt.state !== "review_required") ||
          (evt.state === "pending" && evt.is_expired) ||
          (evt.state === "review_required" && body.forcePostNew !== true)
        ) {
          return null;
        }

        const accRes = await rtx.client.query<{
          id: string;
          currency: string;
          archived_at: Date | string | null;
        }>(
          `SELECT id, currency, archived_at
           FROM public.accounts
           WHERE id = $1::uuid
             AND workspace_id = app_rls.ctx_workspace_id()
             AND app_rls.can_write_row(workspace_id, owner_user_id, visibility)
           LIMIT 1`,
          [body.accountId],
        );
        const acc = accRes.rows[0];
        if (!acc || acc.archived_at !== null) {
          return null;
        }

        const eventCurrency = normalizeCurrency(evt.currency);
        const accountCurrency = normalizeCurrency(acc.currency);
        const baseCurrency = normalizeCurrency(meta.baseCurrency);
        // Skip external FX on currency mismatch (write tx will throw 422) or same-currency identity quote
        if (
          eventCurrency !== accountCurrency ||
          accountCurrency === baseCurrency
        ) {
          return null;
        }

        const bookedOn = body.bookedOn
          ? assertIsoDay(body.bookedOn)
          : instantToDayInTimeZone(evt.occurred_at, meta.timezone);
        return {
          bookedOn,
          accountCurrency,
          baseCurrency,
          country: meta.country,
        };
      });

      if (preRead === null) {
        return null;
      }

      const preparedFx: PreparedFxQuote = await resolveFxOutsideTx(
        runScoped,
        {
          bookedOn: preRead.bookedOn,
          fromCurrency: preRead.accountCurrency,
          toCurrency: preRead.baseCurrency,
          country: preRead.country,
        },
        options.fxOptions ?? {},
      );
      return preparedFx;
    },
    handler: async ({ ctx, params, body, tx, prepared, request }) => {
      const meta = await getWorkspaceMeta(tx!);
      const auditMeta = getRequestAuditMeta(request);
      const preparedFx: PreparedFxQuote | null = prepared ?? null;
      // Placeholder passed for positional `fx`; `acceptInboxDetailed` validates and uses `preparedFx` exclusively when provided.
      const fallbackQuote: Quote =
        preparedFx?.quote ??
        buildIdentityQuote(
          meta.baseCurrency,
          body.bookedOn ? assertIsoDay(body.bookedOn) : "1970-01-01",
        );

      const acceptOpts: AcceptInboxOptions = {
        preparedFx,
        ...(body.bookedOn !== undefined ? { bookedOn: body.bookedOn } : {}),
        ...(body.occurredOn !== undefined ? { occurredOn: body.occurredOn } : {}),
        ...(body.amountMinor !== undefined
          ? { amountMinor: body.amountMinor }
          : {}),
        ...(body.merchant !== undefined ? { merchant: body.merchant } : {}),
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.categoryId !== undefined ? { categoryId: body.categoryId } : {}),
        ...(body.paymentMethodId !== undefined
          ? { paymentMethodId: body.paymentMethodId }
          : {}),
        ...(body.taxDeductiblePctBps !== undefined
          ? { taxDeductiblePctBps: body.taxDeductiblePctBps }
          : {}),
        ...(body.costCenter !== undefined ? { costCenter: body.costCenter } : {}),
        ...(body.shareToHousehold !== undefined
          ? { shareToHousehold: body.shareToHousehold }
          : {}),
        ...(body.shareLabel !== undefined ? { shareLabel: body.shareLabel } : {}),
        ...(body.shareIncludeReceipt !== undefined
          ? { shareIncludeReceipt: body.shareIncludeReceipt }
          : {}),
        ...(body.shareSourceDocumentId !== undefined
          ? { shareSourceDocumentId: body.shareSourceDocumentId }
          : {}),
        ...(body.linkExistingTransactionId !== undefined
          ? { linkExistingTransactionId: body.linkExistingTransactionId }
          : {}),
        ...(body.forcePostNew !== undefined
          ? { forcePostNew: body.forcePostNew }
          : {}),
        settlementOptions: {
          ...(options.keyring ? { keyring: options.keyring } : {}),
          ...(options.storage ? { storage: options.storage } : {}),
          ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: auditMeta.auditIp,
          auditUserAgent: auditMeta.auditUserAgent,
        },
      };

      const outcome = await acceptInboxDetailed(
        tx!,
        ctx,
        params.id,
        body.accountId,
        BigInt(body.revision),
        fallbackQuote,
        acceptOpts,
      );
      const event = await loadSingleEventDto(tx!, params.id, meta.timezone);

      return {
        statusCode: 200,
        body: {
          state: outcome.state,
          transactionId: outcome.transactionId,
          bookingId: outcome.bookingId,
          reconciliationState: outcome.reconciliationState,
          sharedSettlementId: outcome.sharedSettlementId,
          alreadyAccepted: outcome.alreadyAccepted,
          ambiguousMatches: outcome.ambiguousMatches,
          event,
        },
      };
    },
  });

  // 4. POST /api/v1/inbox/:id/reject (session-only)
  registerV1Route(app, {
    method: "POST",
    path: "/inbox/:id/reject",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "inbox",
    idempotent: true,
    summary:
      "Reject a pending private inbox event with zero ledger writes (session-only)",
    tags: ["inbox"],
    paramsSchema: InboxEventIdParamsSchema,
    bodySchema: RejectInboxEventBodySchema,
    responseSchema: RejectInboxEventResponseSchema,
    handler: async ({ ctx, params, body, tx }) => {
      const outcome = await rejectInboxEvent(
        tx!,
        ctx,
        params.id,
        BigInt(body.revision),
      );
      return {
        statusCode: 200,
        body: outcome,
      };
    },
  });

  // 5. POST /api/v1/inbox/:id/match (session-only bank-first match)
  registerV1Route(app, {
    method: "POST",
    path: "/inbox/:id/match",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "inbox",
    idempotent: true,
    summary:
      "Match a pending or review_required private inbox event to an existing bank transaction without creating a duplicate ledger entry (session-only)",
    tags: ["inbox"],
    paramsSchema: InboxEventIdParamsSchema,
    bodySchema: MatchInboxEventBodySchema,
    responseSchema: MatchInboxEventResponseSchema,
    handler: async ({ ctx, params, body, tx }) => {
      const outcome = await matchInboxEvent(tx!, ctx, params.id, body);
      return {
        statusCode: 200,
        body: outcome,
      };
    },
  });

  // 6. POST /api/v1/inbox/reviews/:id/resolve (session-only bank-side review resolution)
  registerV1Route(app, {
    method: "POST",
    path: "/inbox/reviews/:id/resolve",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "inbox",
    idempotent: true,
    summary:
      "Resolve a durable bank-side review_required booking confirmation by linking to an inbox booking, posting as a distinct purchase, or dismissing via append-only resolution (session-only)",
    tags: ["inbox"],
    paramsSchema: InboxReviewIdParamsSchema,
    bodySchema: ResolveInboxReviewBodySchema,
    responseSchema: ResolveInboxReviewResponseSchema,
    prepare: async ({ params, body, withScope: runScoped }) => {
      if (body.action === "dismiss") {
        return null;
      }
      const preRead = await runScoped(async (rtx) => {
        const meta = await getWorkspaceMeta(rtx);
        const revRes = await rtx.client.query<{
          state: string;
          account_id: string | null;
          bank_row_payload: Record<string, unknown> | null;
        }>(
          `SELECT state, account_id, bank_row_payload
           FROM public.booking_confirmations
           WHERE id = $1::uuid
             AND workspace_id = app_rls.ctx_workspace_id()
             AND app_rls.can_write_row(workspace_id, owner_user_id, visibility)
           LIMIT 1`,
          [params.id],
        );
        const rev = revRes.rows[0];
        if (
          !rev ||
          rev.state !== "review_required" ||
          !rev.account_id ||
          !rev.bank_row_payload
        ) {
          return null;
        }
        const parsed = parseBankRowPayload(rev.bank_row_payload);
        if (parsed.currency === meta.baseCurrency) {
          return null;
        }
        return {
          bookedOn: parsed.bookedOn,
          fromCurrency: parsed.currency,
          toCurrency: meta.baseCurrency,
          country: meta.country,
        };
      });
      if (preRead === null) {
        return null;
      }
      return resolveFxOutsideTx(
        runScoped,
        {
          bookedOn: preRead.bookedOn,
          fromCurrency: preRead.fromCurrency,
          toCurrency: preRead.toCurrency,
          country: preRead.country,
        },
        options.fxOptions ?? {},
      );
    },
    handler: async ({ ctx, params, body, tx, prepared }) => {
      const outcome = await resolveInboxBankReview(
        tx!,
        ctx,
        params.id,
        body,
        prepared ?? null,
      );
      return {
        statusCode: 200,
        body: outcome,
      };
    },
  });
}

/**
 * Matches a pending or review_required private inbox event to an existing
 * bank transaction (bank-first flow) without creating a duplicate ledger entry.
 */
export async function matchInboxEvent(
  tx: Tx,
  ctx: Ctx,
  eventId: Id,
  input: MatchInboxEventBodyDto,
): Promise<{
  readonly state: "matched";
  readonly transactionId: Id;
  readonly bookingId: Id;
  readonly reconciliationState: "matched";
  readonly event: InboxEventItemDto;
}> {
  if (!isUuid(eventId) || !isUuid(input.transactionId)) {
    throw new ValidationError("Invalid UUID identifier", {
      code: "INVALID_UUID",
    });
  }
  await assertLiveInboxWriter(tx, ctx);
  await assertInboxModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);

  const txAccRes = await tx.client.query<{ account_id: string }>(
    `SELECT account_id
     FROM public.transactions
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
       AND app_rls.can_write_row(workspace_id, owner_user_id, visibility)
     LIMIT 1`,
    [input.transactionId],
  );
  const targetAccountId = txAccRes.rows[0]?.account_id;
  if (!targetAccountId) {
    throw new NotFoundError("Target bank transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  const outcome = await acceptInboxDetailed(
    tx,
    ctx,
    eventId,
    targetAccountId,
    BigInt(input.revision),
    buildIdentityQuote(meta.baseCurrency, "1970-01-01"),
    { linkExistingTransactionId: input.transactionId },
  );
  if (
    outcome.state !== "matched" ||
    outcome.transactionId === null ||
    outcome.bookingId === null
  ) {
    throw new ConflictError("Inbox event could not be matched to target transaction", {
      code: "INBOX_MATCH_CONFLICT",
    });
  }

  const event = await loadSingleEventDto(tx, eventId, meta.timezone);
  return {
    state: "matched",
    transactionId: outcome.transactionId,
    bookingId: outcome.bookingId,
    reconciliationState: "matched",
    event,
  };
}

/**
 * Resolves an append-only bank-side `review_required` confirmation row by:
 * - `link_booking`: linking to an existing inbox booking (preserving all user decisions)
 * - `post_new`: posting as a distinct new purchase transaction
 * - `dismiss`: dismissing against an existing transaction
 *
 * Always appends a new immutable `booking_confirmations` row with
 * `resolves_confirmation_id = confirmationId`.
 */
export async function resolveInboxBankReview(
  tx: Tx,
  ctx: Ctx,
  confirmationId: Id,
  input: ResolveInboxReviewBodyDto,
  preparedFx: PreparedFxQuote | null = null,
): Promise<ResolveInboxReviewResponseDto> {
  if (!isUuid(confirmationId)) {
    throw new ValidationError("Invalid confirmationId: expected UUID", {
      code: "INVALID_UUID",
    });
  }
  await assertLiveInboxWriter(tx, ctx);
  await assertInboxModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);

  // 1. Preliminary unlocked read to obtain account_id for lock hierarchy
  const revRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    state: "confirmed" | "review_required" | "dismissed";
    account_id: string | null;
    source: string;
    source_ref: string;
    row_ref: string | null;
    bank_row_payload: Record<string, unknown> | null;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       state, account_id, source, source_ref, row_ref, bank_row_payload
     FROM public.booking_confirmations
     WHERE id = $1::uuid
       AND workspace_id = app_rls.ctx_workspace_id()
       AND app_rls.can_write_row(workspace_id, owner_user_id, visibility)
     LIMIT 1`,
    [confirmationId],
  );
  const review = revRes.rows[0];
  if (!review) {
    throw new NotFoundError("Inbox review confirmation not found", {
      code: "NOT_FOUND",
    });
  }
  if (
    review.state !== "review_required" ||
    !review.account_id ||
    !review.bank_row_payload
  ) {
    throw new ValidationError(
      "Confirmation is not an unresolved review_required entry",
      { code: "INVALID_REVIEW_CONFIRMATION" },
    );
  }

  // 2. Strict lock order: tresorium:reconcile:<accountId> -> accounts FOR SHARE -> transactions -> inbox_bookings -> inbox_events
  await tx.client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:reconcile:' || $1::text, 0)
     )`,
    [review.account_id.toLowerCase()],
  );

  const accRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    currency: string;
    archived_at: Date | string | null;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, currency, archived_at
     FROM public.accounts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1
     FOR SHARE`,
    [review.workspace_id, review.scope_id, review.account_id],
  );
  const account = accRes.rows[0];
  if (!account) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (account.archived_at !== null) {
    throw new ConflictError("Cannot resolve inbox review on an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }

  // Re-check under advisory lock whether already resolved or dismissed
  const alreadyRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.booking_confirmations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND resolves_confirmation_id = $3::uuid
     UNION ALL
     SELECT id
     FROM public.booking_review_dismissals
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND confirmation_id = $3::uuid
     LIMIT 1`,
    [review.workspace_id, review.scope_id, review.id],
  );
  if (alreadyRes.rows[0]) {
    throw new ConflictError("Review confirmation has already been resolved", {
      code: "CONFIRMATION_ALREADY_RESOLVED",
    });
  }

  const parsed = parseBankRowPayload(review.bank_row_payload);
  const fingerprint =
    parsed.fingerprint ??
    (await computeTransactionFingerprint({
      accountId: account.id,
      currency: parsed.currency,
      amountMinor: parsed.amountMinor,
      payee: parsed.payee,
      title: parsed.title,
    }));

  const resolvedAnonPayloadJson =
    parsed.sourceId === null
      ? JSON.stringify({
          sourceId: null,
          booked: parsed.bookedOn,
          ...(parsed.occurredOn ? { occurred: parsed.occurredOn } : {}),
          amountMinor: parsed.amountMinor.toString(10),
          currency: parsed.currency,
          payee: parsed.payee,
          title: parsed.title,
          fingerprint,
        })
      : null;

  const accountScope: Scope = {
    workspace_id: account.workspace_id,
    scope_id: account.scope_id,
    owner_user_id: account.owner_user_id,
    visibility: account.visibility,
  };

  const maybeClearRemainingAccountReviews = async (): Promise<void> => {
    const remainingRes = await tx.client.query<{ id: string }>(
      `SELECT bc.id
       FROM public.booking_confirmations AS bc
       WHERE bc.workspace_id = $1::uuid
         AND bc.scope_id = $2::uuid
         AND bc.account_id = $3::uuid
         AND bc.state = 'review_required'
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
       LIMIT 1`,
      [account.workspace_id, account.scope_id, account.id],
    );
    if (remainingRes.rows[0]) {
      return;
    }

    // Lock affected inbox_bookings strictly in UUID ASC order before updating
    const lockBookingsRes = await tx.client.query<{
      id: string;
      event_id: string | null;
    }>(
      `SELECT ib.id, ib.event_id
       FROM public.inbox_bookings AS ib
       JOIN public.transactions AS t
         ON t.workspace_id = ib.workspace_id
        AND t.scope_id = ib.scope_id
        AND t.id = ib.transaction_id
       WHERE ib.workspace_id = $1::uuid
         AND ib.scope_id = $2::uuid
         AND t.account_id = $3::uuid
         AND ib.reconciliation_state = 'review_required'
       ORDER BY ib.id ASC
       FOR UPDATE OF ib`,
      [account.workspace_id, account.scope_id, account.id],
    );
    if (lockBookingsRes.rows.length === 0) {
      return;
    }

    const lockedBookingIds = lockBookingsRes.rows.map((r) => r.id);
    await tx.client.query(
      `UPDATE public.inbox_bookings
       SET reconciliation_state = 'awaiting_bank',
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])
         AND reconciliation_state = 'review_required'`,
      [account.workspace_id, account.scope_id, lockedBookingIds],
    );
    if (account.visibility === "private") {
      const evtIds = lockBookingsRes.rows
        .map((r) => r.event_id)
        .filter((id): id is Id => id !== null)
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      if (evtIds.length > 0) {
        await tx.client.query(
          `SELECT id
           FROM public.inbox_events
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = ANY($3::uuid[])
             AND state = 'review_required'
             AND booking_ref IS NOT NULL
           ORDER BY id ASC
           FOR UPDATE`,
          [account.workspace_id, account.scope_id, evtIds],
        );
        await tx.client.query(
          `UPDATE public.inbox_events
           SET state = 'accepted',
               updated_at = now(),
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = ANY($3::uuid[])
             AND state = 'review_required'
             AND booking_ref IS NOT NULL`,
          [account.workspace_id, account.scope_id, evtIds],
        );
      }
    }
  };

  if (input.action === "link_booking") {
    const bkLookupRes = await tx.client.query<{
      id: string;
      transaction_id: string;
      event_id: string | null;
      reconciliation_state: InboxBookingReconciliationStateDto;
    }>(
      `SELECT id, transaction_id, event_id, reconciliation_state
       FROM public.inbox_bookings
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND (
           ($3::uuid IS NOT NULL AND id = $3::uuid)
           OR ($3::uuid IS NULL AND transaction_id = $4::uuid)
         )
       LIMIT 1`,
      [
        account.workspace_id,
        account.scope_id,
        input.bookingId ?? null,
        input.transactionId ?? null,
      ],
    );
    const bkProbe = bkLookupRes.rows[0];
    if (!bkProbe) {
      throw new NotFoundError("Target inbox booking not found in active scope", {
        code: "NOT_FOUND",
      });
    }

    // Lock transaction FIRST, then inbox_bookings (strict monotonic hierarchy)
    const txRes = await tx.client.query<{
      id: string;
      account_id: string;
      booked_on: string;
      occurred_on: string | null;
      amount_minor: string;
      currency: string;
      base_amount_minor: string | null;
      base_currency: string | null;
      fx_snapshot_id: string | null;
      status: string;
      posting_kind: string;
      revision: string;
    }>(
      `SELECT
         id, account_id, booked_on::text AS booked_on,
         occurred_on::text AS occurred_on, amount_minor::text AS amount_minor,
         currency, base_amount_minor::text AS base_amount_minor,
         base_currency, fx_snapshot_id, status, posting_kind,
         revision::text AS revision
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1
       FOR UPDATE`,
      [account.workspace_id, account.scope_id, bkProbe.transaction_id],
    );
    const targetTx = txRes.rows[0];
    if (
      !targetTx ||
      targetTx.account_id !== account.id ||
      targetTx.status !== "posted" ||
      targetTx.posting_kind !== "ordinary"
    ) {
      throw new ValidationError(
        "Target inbox booking transaction is not a posted transaction on this account",
        { code: "INVALID_LINK_TRANSACTION" },
      );
    }

    const bkLockedRes = await tx.client.query<{
      id: string;
      transaction_id: string;
      event_id: string | null;
      reconciliation_state: InboxBookingReconciliationStateDto;
    }>(
      `SELECT id, transaction_id, event_id, reconciliation_state
       FROM public.inbox_bookings
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1
       FOR UPDATE`,
      [account.workspace_id, account.scope_id, bkProbe.id],
    );
    const booking = bkLockedRes.rows[0];
    if (!booking) {
      throw new NotFoundError("Target inbox booking not found", {
        code: "NOT_FOUND",
      });
    }
    if (booking.reconciliation_state === "matched") {
      throw new ConflictError("Target inbox booking is already matched", {
        code: "INBOX_BOOKING_ALREADY_MATCHED",
      });
    }

    const oldBookedOn = assertIsoDay(String(targetTx.booked_on).slice(0, 10));
    const txAmountMinor = assertPgBigInt(
      BigInt(targetTx.amount_minor),
      "transactions.amount_minor",
    );
    const txCurrency = normalizeCurrency(targetTx.currency);
    if (
      txCurrency !== parsed.currency ||
      txAmountMinor !== parsed.amountMinor
    ) {
      throw new ValidationError(
        "Linked inbox booking currency and exact amount must match the bank review row; edit the transaction first or resolve via post_new/dismiss",
        {
          code: "LINK_TRANSACTION_MISMATCH",
          details: {
            bookingCurrency: txCurrency,
            bookingAmountMinor: txAmountMinor.toString(10),
            bankCurrency: parsed.currency,
            bankAmountMinor: parsed.amountMinor.toString(10),
          },
        },
      );
    }
    let nextBaseAmountMinor: bigint | null =
      targetTx.base_amount_minor !== null
        ? BigInt(targetTx.base_amount_minor)
        : null;
    let nextBaseCurrency: SupportedCurrency | null =
      targetTx.base_currency !== null
        ? normalizeCurrency(targetTx.base_currency)
        : null;
    let nextFxSnapshotId: Id | null = targetTx.fx_snapshot_id;
    let fxUpdated = false;

    if (
      txCurrency !== meta.baseCurrency &&
      (parsed.bookedOn !== oldBookedOn || targetTx.fx_snapshot_id === null)
    ) {
      if (
        !preparedFx ||
        preparedFx.fromCurrency !== txCurrency ||
        preparedFx.toCurrency !== meta.baseCurrency ||
        preparedFx.bookedOn !== parsed.bookedOn
      ) {
        throw new ConflictError(
          `Foreign-currency FX quote (${txCurrency}/${meta.baseCurrency} on ${parsed.bookedOn}) must be prepared outside the write transaction`,
          { code: "FX_PREPARE_REQUIRED" },
        );
      }
      const fx = preparedFx.quote;
      const baseMoney = convertMoney(
        { minor: txAmountMinor, currency: txCurrency },
        fx,
      );
      const reducedRate = reducePositiveRatio(fx.value.n, fx.value.d);
      const snapRes = await tx.client.query<{ id: string }>(
        `INSERT INTO public.fx_snapshots (
           workspace_id, scope_id, owner_user_id, visibility,
           source, table_number, effective_day, requested_day,
           mode, basis, from_currency, to_currency,
           rate_n, rate_d, source_minor, base_minor, quoted_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::text, $6::text, $7::date, $8::date,
           'ledger', $9::text, $10::text, $11::text,
           $12::numeric(78,0), $13::numeric(78,0),
           $14::bigint, $15::bigint, $16::timestamptz
         )
         RETURNING id`,
        [
          account.workspace_id,
          account.scope_id,
          account.owner_user_id,
          account.visibility,
          fx.source.trim().slice(0, 64),
          fx.tableNumber ?? null,
          fx.effectiveDay ?? assertIsoDay(fx.at.slice(0, 10)),
          parsed.bookedOn,
          fx.basis,
          txCurrency,
          baseMoney.currency,
          reducedRate.n.toString(10),
          reducedRate.d.toString(10),
          txAmountMinor.toString(10),
          baseMoney.minor.toString(10),
          fx.at,
        ],
      );
      nextFxSnapshotId = snapRes.rows[0]!.id;
      nextBaseAmountMinor = baseMoney.minor;
      nextBaseCurrency = normalizeCurrency(baseMoney.currency);
      fxUpdated = true;
    }

    try {
      await tx.client.query(
        `UPDATE public.transactions
         SET booked_on = $4::date,
             occurred_on = COALESCE(occurred_on, $5::date),
             source_id = COALESCE(source_id, $6::text),
             fingerprint = $7::text,
             base_amount_minor = CASE WHEN $8::boolean THEN $9::bigint ELSE base_amount_minor END,
             base_currency = CASE WHEN $8::boolean THEN $10::text ELSE base_currency END,
             fx_snapshot_id = CASE WHEN $8::boolean THEN $11::uuid ELSE fx_snapshot_id END,
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [
          account.workspace_id,
          account.scope_id,
          targetTx.id,
          parsed.bookedOn,
          parsed.occurredOn,
          parsed.sourceId,
          fingerprint,
          fxUpdated,
          nextBaseAmountMinor !== null ? nextBaseAmountMinor.toString(10) : null,
          nextBaseCurrency,
          nextFxSnapshotId,
        ],
      );
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: unknown }).code === "23505"
      ) {
        throw new ConflictError(
          `Duplicate transaction source_id "${parsed.sourceId ?? ""}" while linking inbox review`,
          { code: "DUPLICATE_SOURCE_ID", cause: err },
        );
      }
      throw err;
    }

    if (fxUpdated && nextBaseAmountMinor !== null) {
      const splitsRes = await tx.client.query<{
        id: string;
        amount_minor: string;
      }>(
        `SELECT id, amount_minor::text AS amount_minor
         FROM public.splits
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND transaction_id = $3::uuid
         ORDER BY position ASC, id ASC
         FOR UPDATE`,
        [account.workspace_id, account.scope_id, targetTx.id],
      );
      if (splitsRes.rows.length > 0) {
        const allocs = allocateLargestRemainder(
          nextBaseAmountMinor,
          splitsRes.rows.map((s) => BigInt(s.amount_minor)),
        );
        for (let i = 0; i < splitsRes.rows.length; i++) {
          await tx.client.query(
            `UPDATE public.splits
             SET base_amount_minor = $4::bigint,
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid`,
            [
              account.workspace_id,
              account.scope_id,
              splitsRes.rows[i]!.id,
              allocs[i]!.toString(10),
            ],
          );
        }
      }
    }

    await tx.client.query(
      `UPDATE public.inbox_bookings
       SET reconciliation_state = 'matched',
           settled_on = $4::date,
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [account.workspace_id, account.scope_id, booking.id, parsed.bookedOn],
    );

    if (account.visibility === "private" && booking.event_id !== null) {
      await tx.client.query(
        `UPDATE public.inbox_events
         SET state = 'matched',
             updated_at = now(),
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid
           AND state IN ('accepted', 'review_required')`,
        [account.workspace_id, account.scope_id, booking.event_id],
      );
    }

    const resInsert = await tx.client.query<{ id: string }>(
      `INSERT INTO public.booking_confirmations (
         workspace_id, scope_id, owner_user_id, visibility,
         transaction_id, booking_id, state, account_id, batch_id,
         source, source_ref, row_ref, bank_row_version, bank_row_payload,
         resolves_confirmation_id
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::uuid, 'confirmed', $7::uuid, NULL::uuid,
         $8::text, $9::text, $10::text, $11::integer, $12::jsonb,
         $13::uuid
       )
       RETURNING id`,
      [
        account.workspace_id,
        account.scope_id,
        account.owner_user_id,
        account.visibility,
        targetTx.id,
        booking.id,
        account.id,
        review.source,
        review.source_ref,
        review.row_ref,
        resolvedAnonPayloadJson !== null ? 1 : null,
        resolvedAnonPayloadJson,
        review.id,
      ],
    );

    await maybeClearRemainingAccountReviews();

    if (oldBookedOn !== parsed.bookedOn || fxUpdated) {
      await refreshScopeBudgetsAfterRollback(tx, account.scope_id, [
        oldBookedOn,
        parsed.bookedOn,
      ]);
      await recalculateScopeWealthFromDays(tx, ctx, accountScope, [
        oldBookedOn,
        parsed.bookedOn,
      ]);
    }

    return {
      confirmationId: review.id,
      resolutionConfirmationId: resInsert.rows[0]!.id,
      action: "link_booking",
      state: "confirmed",
      transactionId: targetTx.id,
      bookingId: booking.id,
    };
  }

  if (input.action === "post_new") {
    const accountCurrency = normalizeCurrency(account.currency);
    if (parsed.currency !== accountCurrency) {
      throw new ValidationError(
        `Bank review currency (${parsed.currency}) does not match account currency (${accountCurrency})`,
        { code: "CURRENCY_MISMATCH" },
      );
    }

    let quote: Quote;
    if (parsed.currency === meta.baseCurrency) {
      quote = buildIdentityQuote(parsed.currency, parsed.bookedOn);
    } else {
      if (
        !preparedFx ||
        preparedFx.fromCurrency !== parsed.currency ||
        preparedFx.toCurrency !== meta.baseCurrency ||
        preparedFx.bookedOn !== parsed.bookedOn
      ) {
        throw new ConflictError(
          `Foreign-currency FX quote (${parsed.currency}/${meta.baseCurrency} on ${parsed.bookedOn}) must be prepared outside the write transaction`,
          { code: "FX_PREPARE_REQUIRED" },
        );
      }
      quote = preparedFx.quote;
    }

    const bankRow: BankRow = {
      sourceId: parsed.sourceId,
      booked: parsed.bookedOn,
      occurred: parsed.occurredOn,
      amount: { minor: parsed.amountMinor, currency: parsed.currency },
      payee: parsed.payee,
      title: parsed.title,
    };
    const newTxId = await post(tx, account.id, bankRow, quote, {
      source: review.source,
      fingerprint,
      ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
    });

    const resInsert = await tx.client.query<{ id: string }>(
      `INSERT INTO public.booking_confirmations (
         workspace_id, scope_id, owner_user_id, visibility,
         transaction_id, booking_id, state, account_id, batch_id,
         source, source_ref, row_ref, bank_row_version, bank_row_payload,
         resolves_confirmation_id
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, NULL::uuid, 'confirmed', $6::uuid, NULL::uuid,
         $7::text, $8::text, $9::text, $10::integer, $11::jsonb,
         $12::uuid
       )
       RETURNING id`,
      [
        account.workspace_id,
        account.scope_id,
        account.owner_user_id,
        account.visibility,
        newTxId,
        account.id,
        review.source,
        review.source_ref,
        review.row_ref,
        resolvedAnonPayloadJson !== null ? 1 : null,
        resolvedAnonPayloadJson,
        review.id,
      ],
    );

    await maybeClearRemainingAccountReviews();
    await refreshScopeBudgetsAfterRollback(tx, account.scope_id, [
      parsed.bookedOn,
    ]);
    await recalculateScopeWealthFromDays(tx, ctx, accountScope, [
      parsed.bookedOn,
    ]);

    return {
      confirmationId: review.id,
      resolutionConfirmationId: resInsert.rows[0]!.id,
      action: "post_new",
      state: "confirmed",
      transactionId: newTxId,
      bookingId: null,
    };
  }

  // Action: "dismiss" (append-only booking_review_dismissals; supports 0-candidate / cross-scope dismiss with transactionId = null)
  let targetTxId: Id | null = input.transactionId ?? null;
  let targetBookingId: Id | null = input.bookingId ?? null;
  if (targetBookingId !== null) {
    const bkRes = await tx.client.query<{
      id: string;
      transaction_id: string;
    }>(
      `SELECT id, transaction_id
       FROM public.inbox_bookings
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [account.workspace_id, account.scope_id, targetBookingId],
    );
    const bk = bkRes.rows[0];
    if (!bk) {
      throw new NotFoundError("Target inbox booking not found", {
        code: "NOT_FOUND",
      });
    }
    targetTxId = bk.transaction_id;
  }
  if (targetTxId !== null) {
    const verifyTxRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
         AND account_id = $4::uuid
         AND status = 'posted'
         AND posting_kind = 'ordinary'
       LIMIT 1
       FOR SHARE`,
      [account.workspace_id, account.scope_id, targetTxId, account.id],
    );
    if (!verifyTxRes.rows[0]) {
      throw new NotFoundError("Target transaction not found on this account", {
        code: "NOT_FOUND",
      });
    }
  }

  const dismissReason = (input.reason ?? "user_dismissed").trim().slice(0, 128);
  const dismissalInsert = await tx.client.query<{ id: string }>(
    `INSERT INTO public.booking_review_dismissals (
       workspace_id, scope_id, owner_user_id, visibility,
       confirmation_id, transaction_id, reason
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::uuid, $6::uuid, $7::text
     )
     RETURNING id`,
    [
      account.workspace_id,
      account.scope_id,
      account.owner_user_id,
      account.visibility,
      review.id,
      targetTxId,
      dismissReason.length > 0 ? dismissReason : "user_dismissed",
    ],
  );

  await maybeClearRemainingAccountReviews();

  return {
    confirmationId: review.id,
    resolutionConfirmationId: dismissalInsert.rows[0]!.id,
    action: "dismiss",
    state: "dismissed",
    transactionId: targetTxId,
    bookingId: targetBookingId,
  };
}
