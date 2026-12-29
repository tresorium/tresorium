import {
  type CreateTransactionBodyDto,
  CreateTransactionBodySchema,
  type InboxBookingReconciliationStateDto,
  type ListTransactionsQueryDto,
  ListTransactionsQuerySchema,
  type ListTransactionsResponseDto,
  ListTransactionsResponseSchema,
  type SplitDto,
  type SplitTransactionBodyDto,
  SplitTransactionBodySchema,
  type TagSummaryDto,
  type TransactionDto,
  TransactionIdParamsSchema,
  TransactionResponseSchema,
  type UpdateTransactionBodyDto,
  UpdateTransactionBodySchema,
  type VoidTransactionBodyDto,
  VoidTransactionBodySchema,
} from "@tresorium/contracts";
import {
  allocateLargestRemainder,
  allocateZeroNetByRate,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  assertTransactionCanBeVoidedInTx,
  ConflictError,
  convertMoney,
  type Ctx,
  type Day,
  type Id,
  isUuid,
  type MoneyTx,
  NotFoundError,
  normalizeCurrency,
  post,
  type PostingKind,
  reducePositiveRatio,
  type Scope,
  split,
  type SupportedCurrency,
  ValidationError,
  type Visibility,
  type WorkspaceKind,
} from "@tresorium/core";
import {
  classifyWithOrigin,
  loadActiveScopeRules,
  loadTransactionTagsMap,
  recordCategoryOrigin,
} from "@tresorium/core/rules";
import type { Tx } from "@tresorium/db";
import {
  enqueueMarketGap,
  type FixOptions,
  type FxQuote,
  fix,
  IDENTITY_FX_SOURCE,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import {
  recalculateScopeWealthFromDay,
  recalculateScopeWealthFromDays,
  resolveCallerCtxFromTx,
} from "./backfill.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface PreparedFxQuote {
  readonly fromCurrency: SupportedCurrency;
  readonly toCurrency: SupportedCurrency;
  readonly bookedOn: Day;
  readonly quote: FxQuote;
}

interface WorkspaceMeta {
  readonly kind: WorkspaceKind;
  readonly baseCurrency: string;
  readonly timezone: string;
  readonly country: string;
}

interface SplitDbRow {
  readonly id: string;
  readonly transaction_id: string;
  readonly position: number;
  readonly category_id: string;
  readonly amount_minor: string;
  readonly base_amount_minor: string;
  readonly note: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface TransactionDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly account_id: string;
  readonly booked_on: string;
  readonly occurred_on: string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly base_amount_minor: string | null;
  readonly base_currency: string | null;
  readonly fx_snapshot_id: string | null;
  readonly payee: string;
  readonly title: string;
  readonly category_id: string | null;
  readonly payment_method_id: string | null;
  readonly source: string;
  readonly source_id: string | null;
  readonly fingerprint: string | null;
  readonly status: "posted" | "voided";
  readonly voided_at: Date | string | null;
  readonly tax_deductible_pct_bps: number | null;
  readonly cost_center: string | null;
  readonly posting_kind: PostingKind;
  readonly adjustment_reason: string | null;
  readonly owner_transfer: boolean;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface TransactionCursor {
  readonly bookedOn: Day;
  readonly id: Id;
}

const DEFAULT_PAGE_LIMIT = 50;
const MAX_CURSOR_CHARS = 512;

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

export function encodeTransactionCursor(cursor: TransactionCursor): string {
  const payload = JSON.stringify({
    b: assertIsoDay(cursor.bookedOn),
    i: cursor.id,
  });
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeTransactionCursor(raw: string): TransactionCursor {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CURSOR_CHARS) {
    throw new ValidationError("Invalid pagination cursor", {
      code: "INVALID_CURSOR",
    });
  }
  try {
    const decoded = Buffer.from(trimmed, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Cursor payload is not an object");
    }
    const obj = parsed as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length !== 2 || typeof obj.b !== "string" || typeof obj.i !== "string") {
      throw new Error("Cursor payload has unexpected shape");
    }
    const bookedOn = assertIsoDay(obj.b);
    if (!isUuid(obj.i)) {
      throw new Error("Cursor id is not a UUID");
    }
    return { bookedOn, id: obj.i };
  } catch (err) {
    if (err instanceof ValidationError && err.code === "INVALID_CURSOR") {
      throw err;
    }
    throw new ValidationError("Invalid pagination cursor", {
      code: "INVALID_CURSOR",
      cause: err,
    });
  }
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

function mapSplitDto(row: SplitDbRow): SplitDto {
  return {
    id: row.id,
    transactionId: row.transaction_id,
    position: Number(row.position),
    categoryId: row.category_id,
    amountMinor: assertPgBigInt(
      BigInt(row.amount_minor),
      "splits.amount_minor",
    ).toString(),
    baseAmountMinor: assertPgBigInt(
      BigInt(row.base_amount_minor),
      "splits.base_amount_minor",
    ).toString(),
    note: row.note,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(),
  };
}

function mapTransactionDto(
  row: TransactionDbRow,
  splits: SplitDto[],
  tags: TagSummaryDto[],
  inboxReconciliationState: InboxBookingReconciliationStateDto | null = null,
): TransactionDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    accountId: row.account_id,
    bookedOn: assertIsoDay(String(row.booked_on).slice(0, 10)),
    occurredOn: row.occurred_on
      ? assertIsoDay(String(row.occurred_on).slice(0, 10))
      : null,
    amountMinor: assertPgBigInt(
      BigInt(row.amount_minor),
      "transactions.amount_minor",
    ).toString(),
    currency: normalizeCurrency(row.currency),
    baseAmountMinor:
      row.base_amount_minor !== null
        ? assertPgBigInt(
            BigInt(row.base_amount_minor),
            "transactions.base_amount_minor",
          ).toString()
        : null,
    baseCurrency: row.base_currency ? normalizeCurrency(row.base_currency) : null,
    fxSnapshotId: row.fx_snapshot_id,
    payee: row.payee,
    title: row.title,
    categoryId: row.category_id,
    paymentMethodId: row.payment_method_id,
    source: row.source,
    sourceId: row.source_id,
    fingerprint: row.fingerprint,
    status: row.status,
    voidedAt: row.voided_at ? toIsoInstant(row.voided_at) : null,
    taxDeductiblePctBps:
      row.tax_deductible_pct_bps !== null
        ? Number(row.tax_deductible_pct_bps)
        : null,
    costCenter: row.cost_center,
    postingKind: row.posting_kind,
    adjustmentReason: row.adjustment_reason,
    ownerTransfer: Boolean(row.owner_transfer),
    inboxReconciliationState,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(),
    splits,
    tags,
  };
}

async function loadInboxReconciliationStatesByTransactionIds(
  tx: Tx,
  transactionIds: readonly Id[],
): Promise<Map<Id, InboxBookingReconciliationStateDto>> {
  const map = new Map<Id, InboxBookingReconciliationStateDto>();
  if (transactionIds.length === 0) {
    return map;
  }

  const res = await tx.client.query<{
    transaction_id: string;
    reconciliation_state: InboxBookingReconciliationStateDto;
  }>(
    `SELECT transaction_id, reconciliation_state
     FROM public.inbox_bookings
     WHERE transaction_id = ANY($1::uuid[])`,
    [[...transactionIds]],
  );

  for (const row of res.rows) {
    map.set(row.transaction_id, row.reconciliation_state);
  }
  return map;
}

async function loadSplitsByTransactionIds(
  tx: Tx,
  transactionIds: readonly Id[],
): Promise<Map<Id, SplitDto[]>> {
  const map = new Map<Id, SplitDto[]>();
  if (transactionIds.length === 0) {
    return map;
  }

  const res = await tx.client.query<SplitDbRow>(
    `SELECT
       id,
       transaction_id,
       position,
       category_id,
       amount_minor::text AS amount_minor,
       base_amount_minor::text AS base_amount_minor,
       note,
       created_at,
       revision::text AS revision
     FROM public.splits
     WHERE transaction_id = ANY($1::uuid[])
     ORDER BY transaction_id ASC, position ASC`,
    [[...transactionIds]],
  );

  for (const row of res.rows) {
    const list = map.get(row.transaction_id) ?? [];
    list.push(mapSplitDto(row));
    map.set(row.transaction_id, list);
  }
  return map;
}

export async function loadTransactionDtoById(
  tx: Tx,
  transactionId: Id,
): Promise<TransactionDto> {
  const res = await tx.client.query<TransactionDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       booked_on::text AS booked_on,
       occurred_on::text AS occurred_on,
       amount_minor::text AS amount_minor,
       currency,
       base_amount_minor::text AS base_amount_minor,
       base_currency,
       fx_snapshot_id,
       payee,
       title,
       category_id,
       payment_method_id,
       source,
       source_id,
       fingerprint,
       status,
       voided_at,
       tax_deductible_pct_bps,
       cost_center,
       posting_kind,
       adjustment_reason,
       owner_transfer,
       created_at,
       revision::text AS revision
     FROM public.transactions
     WHERE id = $1::uuid
     LIMIT 1`,
    [transactionId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const splitsMap = await loadSplitsByTransactionIds(tx, [row.id]);
  const tagsMap = await loadTransactionTagsMap(tx, [row.id]);
  const inboxStateMap = await loadInboxReconciliationStatesByTransactionIds(
    tx,
    [row.id],
  );
  return mapTransactionDto(
    row,
    splitsMap.get(row.id) ?? [],
    tagsMap.get(row.id) ?? [],
    inboxStateMap.get(row.id) ?? null,
  );
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export async function listTransactions(
  tx: Tx,
  query: ListTransactionsQueryDto = {},
): Promise<ListTransactionsResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const today = getTodayInTimeZone(meta.timezone);
  const limit = query.limit
    ? Number.parseInt(query.limit, 10)
    : DEFAULT_PAGE_LIMIT;
  const includeVoided = query.includeVoided === "true";
  const fromDay = query.from ? assertIsoDay(query.from) : null;
  const toDay = query.to ? assertIsoDay(query.to) : null;
  const view = parseViewParam(query.view, "all");
  const scopeIds = await visibleScopes(tx, view);
  const uncategorizedOnly = query.uncategorized === "true";
  const directionFilter = query.direction ?? null;
  const searchPattern =
    query.q !== undefined && query.q.trim().length > 0
      ? `%${escapeLikePattern(query.q.trim())}%`
      : null;

  if (fromDay !== null && toDay !== null && fromDay >= toDay) {
    throw new ValidationError(
      "Invalid half-open date range: from must be strictly before to",
      {
        code: "INVALID_DATE_RANGE",
      },
    );
  }

  const decodedCursor = query.cursor
    ? decodeTransactionCursor(query.cursor)
    : null;

  const res = await tx.client.query<TransactionDbRow>(
    `SELECT
       t.id,
       t.workspace_id,
       t.scope_id,
       t.owner_user_id,
       t.visibility,
       t.account_id,
       t.booked_on::text AS booked_on,
       t.occurred_on::text AS occurred_on,
       t.amount_minor::text AS amount_minor,
       t.currency,
       t.base_amount_minor::text AS base_amount_minor,
       t.base_currency,
       t.fx_snapshot_id,
       t.payee,
       t.title,
       t.category_id,
       t.payment_method_id,
       t.source,
       t.source_id,
       t.fingerprint,
       t.status,
       t.voided_at,
       t.tax_deductible_pct_bps,
       t.cost_center,
       t.posting_kind,
       t.adjustment_reason,
       t.owner_transfer,
       t.created_at,
       t.revision::text AS revision
     FROM public.transactions AS t
     WHERE ($1::boolean OR t.status = 'posted')
       AND ($2::uuid IS NULL OR t.account_id = $2::uuid)
       AND ($14::uuid IS NULL OR t.payment_method_id = $14::uuid)
       AND ($15::text IS NULL OR t.posting_kind = $15::text)
       AND ($3::date IS NULL OR t.booked_on >= $3::date)
       AND ($4::date IS NULL OR t.booked_on < $4::date)
       AND t.scope_id = ANY($10::uuid[])
       AND (
         $13::text IS NULL
         OR t.payee ILIKE $13::text ESCAPE '\\'
         OR t.title ILIKE $13::text ESCAPE '\\'
         OR COALESCE(t.adjustment_reason, '') ILIKE $13::text ESCAPE '\\'
         OR EXISTS (
           SELECT 1
           FROM public.splits AS sq
           WHERE sq.workspace_id = t.workspace_id
             AND sq.scope_id = t.scope_id
             AND sq.transaction_id = t.id
             AND sq.note ILIKE $13::text ESCAPE '\\'
         )
       )
       AND (
         NOT $11::boolean
         OR (
           t.posting_kind = 'ordinary'
           AND t.owner_transfer = false
           AND t.category_id IS NULL
           AND NOT EXISTS (
             SELECT 1
             FROM public.splits AS us
             WHERE us.workspace_id = t.workspace_id
               AND us.scope_id = t.scope_id
               AND us.transaction_id = t.id
           )
           AND NOT EXISTS (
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
           )
         )
       )
       AND (
         $12::text IS NULL
         OR ($12::text = 'inflow' AND t.amount_minor > 0)
         OR ($12::text = 'outflow' AND t.amount_minor < 0)
       )
       AND (
         $5::uuid IS NULL
         OR t.category_id = $5::uuid
         OR EXISTS (
           SELECT 1
           FROM public.categories AS pc
           WHERE pc.workspace_id = t.workspace_id
             AND pc.scope_id = t.scope_id
             AND pc.id = t.category_id
             AND pc.parent_category_id = $5::uuid
         )
         OR EXISTS (
           SELECT 1
           FROM public.splits AS s
           LEFT JOIN public.categories AS sc
             ON sc.workspace_id = s.workspace_id
            AND sc.scope_id = s.scope_id
            AND sc.id = s.category_id
           WHERE s.workspace_id = t.workspace_id
             AND s.scope_id = t.scope_id
             AND s.transaction_id = t.id
             AND (s.category_id = $5::uuid OR sc.parent_category_id = $5::uuid)
         )
       )
       AND (
         $6::uuid IS NULL
         OR EXISTS (
           SELECT 1
           FROM public.transaction_tags AS tt
           WHERE tt.workspace_id = t.workspace_id
             AND tt.scope_id = t.scope_id
             AND tt.transaction_id = t.id
             AND tt.tag_id = $6::uuid
         )
       )
       AND (
         $7::date IS NULL
         OR (t.booked_on, t.id) < ($7::date, $8::uuid)
       )
       AND ($16::uuid IS NULL OR t.id = $16::uuid)
     ORDER BY t.booked_on DESC, t.id DESC
     LIMIT $9::integer`,
    [
      includeVoided,
      query.accountId ?? null,
      fromDay,
      toDay,
      query.categoryId ?? null,
      query.tagId ?? null,
      decodedCursor?.bookedOn ?? null,
      decodedCursor?.id ?? null,
      limit + 1,
      scopeIds,
      uncategorizedOnly,
      directionFilter,
      searchPattern,
      query.paymentMethodId ?? null,
      query.postingKind ?? null,
      query.id ?? null,
    ],
  );

  const hasMore = res.rows.length > limit;
  const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;
  const pageIds = pageRows.map((r) => r.id);
  const splitsMap = await loadSplitsByTransactionIds(tx, pageIds);
  const tagsMap = await loadTransactionTagsMap(tx, pageIds);
  const inboxStateMap = await loadInboxReconciliationStatesByTransactionIds(
    tx,
    pageIds,
  );

  const transactions = pageRows.map((row) =>
    mapTransactionDto(
      row,
      splitsMap.get(row.id) ?? [],
      tagsMap.get(row.id) ?? [],
      inboxStateMap.get(row.id) ?? null,
    ),
  );

  const last = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeTransactionCursor({
          bookedOn: assertIsoDay(String(last.booked_on).slice(0, 10)),
          id: last.id,
        })
      : null;

  return {
    workspaceKind: meta.kind,
    baseCurrency: meta.baseCurrency,
    day: today,
    transactions,
    nextCursor,
  };
}

export function buildIdentityQuote(
  currency: SupportedCurrency,
  bookedOn: Day,
): FxQuote {
  return {
    instrument: `${currency}/${currency}`,
    currency,
    value: { n: 1n, d: 1n },
    at: `${bookedOn}T00:00:00.000Z`,
    source: IDENTITY_FX_SOURCE,
    basis: "fixing",
    effectiveDay: bookedOn,
    tableNumber: null,
  };
}

/**
 * Resolves an FX quote strictly OUTSIDE any active write transaction or lock.
 * Cache reads (`public.market_quotes`) and missing-rate gap writes
 * (`public.market_gaps`) execute in short independent scoped transactions so
 * external HTTPS never holds locks and gap records survive HTTP 422 failures.
 */
export async function resolveFxOutsideTx(
  runScoped: ScopedRunner,
  params: {
    readonly bookedOn: Day;
    readonly fromCurrency: SupportedCurrency;
    readonly toCurrency: SupportedCurrency;
    readonly country: string;
  },
  fxOptions: FixOptions = {},
): Promise<PreparedFxQuote> {
  if (params.fromCurrency === params.toCurrency) {
    return {
      fromCurrency: params.fromCurrency,
      toCurrency: params.toCurrency,
      bookedOn: params.bookedOn,
      quote: buildIdentityQuote(params.fromCurrency, params.bookedOn),
    };
  }

  const shortScopedDb: MoneyTx = {
    query: (sql, queryParams) =>
      runScoped((rtx) => rtx.client.query(sql, queryParams as unknown[])),
  };

  const durableGapRecorder: MarketGapRecorder = async (gap) => {
    await runScoped((gtx) => enqueueMarketGap(gtx, gap));
  };

  const quote = await fix(
    params.bookedOn,
    params.fromCurrency,
    params.toCurrency,
    "ledger",
    {
      country: params.country,
      ...fxOptions,
      db: fxOptions.db ?? shortScopedDb,
      gapRecorder: fxOptions.gapRecorder ?? durableGapRecorder,
    },
  );

  return {
    fromCurrency: params.fromCurrency,
    toCurrency: params.toCurrency,
    bookedOn: params.bookedOn,
    quote,
  };
}

export async function prepareCreateTransactionFx(
  runScoped: ScopedRunner,
  input: CreateTransactionBodyDto,
  fxOptions: FixOptions = {},
): Promise<PreparedFxQuote> {
  assertNoCardSecretsInText(input.payee, "payee");
  assertNoCardSecretsInText(input.title, "title");
  assertNoCardSecretsInText(input.costCenter, "costCenter");
  if (input.splits !== undefined) {
    for (let i = 0; i < input.splits.length; i += 1) {
      assertNoCardSecretsInText(input.splits[i]!.note, `splits[${i}].note`);
    }
  }
  const bookedOn = assertIsoDay(input.bookedOn);
  const preRead = await runScoped(async (rtx) => {
    const meta = await getWorkspaceMeta(rtx);
    const accRes = await rtx.client.query<{
      id: string;
      currency: string;
      archived_at: Date | string | null;
    }>(
      `SELECT id, currency, archived_at
       FROM public.accounts
       WHERE id = $1::uuid
       LIMIT 1`,
      [input.accountId],
    );
    const acc = accRes.rows[0];
    if (!acc) {
      throw new NotFoundError("Account not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (acc.archived_at !== null) {
      throw new ConflictError("Cannot post transaction to an archived account", {
        code: "ACCOUNT_ARCHIVED",
      });
    }
    return {
      accountCurrency: normalizeCurrency(acc.currency),
      baseCurrency: normalizeCurrency(meta.baseCurrency),
      country: meta.country,
    };
  });

  return resolveFxOutsideTx(
    runScoped,
    {
      bookedOn,
      fromCurrency: preRead.accountCurrency,
      toCurrency: preRead.baseCurrency,
      country: preRead.country,
    },
    fxOptions,
  );
}

export async function createTransaction(
  tx: Tx,
  _ctx: Ctx,
  input: CreateTransactionBodyDto,
  preparedFx?: PreparedFxQuote,
): Promise<TransactionDto> {
  assertNoCardSecretsInText(input.payee, "payee");
  assertNoCardSecretsInText(input.title, "title");
  assertNoCardSecretsInText(input.costCenter, "costCenter");
  if (input.splits !== undefined) {
    for (let i = 0; i < input.splits.length; i += 1) {
      assertNoCardSecretsInText(input.splits[i]!.note, `splits[${i}].note`);
    }
  }
  const meta = await getWorkspaceMeta(tx);

  const accRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    currency: string;
    archived_at: Date | string | null;
  }>(
    `SELECT id, workspace_id, scope_id, currency, archived_at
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
    throw new ConflictError("Cannot post transaction to an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }

  const accountCurrency = normalizeCurrency(acc.currency);
  const baseCurrency = normalizeCurrency(meta.baseCurrency);
  const bookedOn = assertIsoDay(input.bookedOn);
  const occurredOn =
    input.occurredOn !== undefined && input.occurredOn !== null
      ? assertIsoDay(input.occurredOn)
      : null;
  const amountMinor = assertPgBigInt(BigInt(input.amountMinor), "amountMinor");

  let quote: FxQuote;
  if (preparedFx !== undefined) {
    if (
      preparedFx.fromCurrency !== accountCurrency ||
      preparedFx.toCurrency !== baseCurrency ||
      preparedFx.bookedOn !== bookedOn
    ) {
      throw new ConflictError(
        "Account or workspace currency changed concurrently; please retry",
        { code: "CURRENCY_CHANGED_CONCURRENTLY" },
      );
    }
    quote = preparedFx.quote;
  } else if (accountCurrency === baseCurrency) {
    quote = buildIdentityQuote(accountCurrency, bookedOn);
  } else {
    throw new ConflictError(
      "Foreign-currency FX quote must be prepared outside the write transaction",
      { code: "FX_PREPARE_REQUIRED" },
    );
  }

  const bankRow = {
    sourceId: input.sourceId ?? null,
    booked: bookedOn,
    occurred: occurredOn,
    amount: { minor: amountMinor, currency: accountCurrency },
    payee: input.payee ?? "",
    title: input.title ?? "",
  };

  // Manual categoryId or splits ALWAYS win over automatic rules.
  // Rules only classify when neither splits nor an explicit categoryId was provided.
  let resolvedCategoryId: Id | null = input.splits
    ? null
    : (input.categoryId ?? null);
  let matchedRuleOrigin: {
    readonly categoryId: Id;
    readonly ruleId: Id;
    readonly packId: string | null;
    readonly packVersion: string | null;
  } | null = null;
  if (input.splits === undefined && input.categoryId === undefined) {
    const scopeRules = await loadActiveScopeRules(
      tx,
      acc.workspace_id,
      acc.scope_id,
    );
    if (scopeRules.length > 0) {
      const hit = classifyWithOrigin(bankRow, acc.id, scopeRules);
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

  const txId = await post(tx, acc.id, bankRow, quote, {
    categoryId: resolvedCategoryId,
    paymentMethodId: input.paymentMethodId ?? null,
    source: input.source ?? "manual",
    fingerprint: input.fingerprint ?? null,
    fxMode: "ledger",
    taxDeductiblePctBps: input.taxDeductiblePctBps ?? null,
    costCenter: input.costCenter ?? null,
  });

  if (matchedRuleOrigin !== null) {
    await recordCategoryOrigin(tx, {
      workspaceId: acc.workspace_id,
      scopeId: acc.scope_id,
      transactionId: txId,
      ruleId: matchedRuleOrigin.ruleId,
      categoryId: matchedRuleOrigin.categoryId,
      previousCategoryId: null,
      packId: matchedRuleOrigin.packId,
      packVersion: matchedRuleOrigin.packVersion,
    });
  }

  if (input.splits !== undefined) {
    await split(
      tx,
      txId,
      input.splits.map((part) => ({
        category: part.categoryId,
        minor: BigInt(part.amountMinor),
        note: part.note ?? null,
      })),
      { bumpRevision: false },
    );
  }

  return loadTransactionDtoById(tx, txId);
}

export async function prepareUpdateTransactionFx(
  runScoped: ScopedRunner,
  transactionId: Id,
  input: UpdateTransactionBodyDto,
  fxOptions: FixOptions = {},
): Promise<PreparedFxQuote | null> {
  assertNoCardSecretsInText(input.payee, "payee");
  assertNoCardSecretsInText(input.title, "title");
  assertNoCardSecretsInText(input.costCenter, "costCenter");
  if (input.splits !== undefined) {
    for (let i = 0; i < input.splits.length; i += 1) {
      assertNoCardSecretsInText(input.splits[i]!.note, `splits[${i}].note`);
    }
  }
  const preRead = await runScoped(async (rtx) => {
    const meta = await getWorkspaceMeta(rtx);
    const res = await rtx.client.query<{
      id: string;
      workspace_id: string;
      scope_id: string;
      booked_on: string;
      amount_minor: string;
      currency: string;
      base_amount_minor: string | null;
      base_currency: string | null;
      fx_snapshot_id: string | null;
      status: "posted" | "voided";
      posting_kind: PostingKind;
      revision: string;
      has_linked_installment: boolean;
    }>(
      `SELECT
         t.id,
         t.workspace_id,
         t.scope_id,
         t.booked_on::text AS booked_on,
         t.amount_minor::text AS amount_minor,
         t.currency,
         t.base_amount_minor::text AS base_amount_minor,
         t.base_currency,
         t.fx_snapshot_id,
         t.status,
         t.posting_kind,
         t.revision::text AS revision,
         EXISTS (
           SELECT 1
           FROM public.installments i
           WHERE i.workspace_id = t.workspace_id
             AND i.scope_id = t.scope_id
             AND i.linked_transaction_id = t.id
         ) AS has_linked_installment
       FROM public.transactions t
       WHERE t.id = $1::uuid
       LIMIT 1`,
      [transactionId],
    );
    const current = res.rows[0];
    if (!current) {
      throw new NotFoundError("Transaction not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (current.posting_kind === "balance_adjustment") {
      throw new ValidationError(
        "Balance adjustment transactions cannot be modified via ordinary PATCH",
        { code: "BALANCE_ADJUSTMENT_IMMUTABLE" },
      );
    }
    if (BigInt(current.revision) !== BigInt(input.revision)) {
      throw new ConflictError("Transaction was modified concurrently", {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: input.revision,
          currentRevision: current.revision,
        },
      });
    }
    if (current.status === "voided") {
      throw new ConflictError("Cannot modify a voided transaction", {
        code: "TRANSACTION_VOIDED",
      });
    }

    const currentBookedOn = assertIsoDay(String(current.booked_on).slice(0, 10));
    const nextBookedOn =
      input.bookedOn !== undefined
        ? assertIsoDay(input.bookedOn)
        : currentBookedOn;
    const currentAmountMinor = assertPgBigInt(
      BigInt(current.amount_minor),
      "transactions.amount_minor",
    );
    const nextAmountMinor =
      input.amountMinor !== undefined
        ? assertPgBigInt(BigInt(input.amountMinor), "amountMinor")
        : currentAmountMinor;
    const hasMissingBase =
      current.base_amount_minor === null || current.base_currency === null;
    const preserveInstallmentFrozenFx =
      current.has_linked_installment &&
      nextAmountMinor === currentAmountMinor &&
      nextBookedOn === currentBookedOn;
    const needsFx =
      !preserveInstallmentFrozenFx &&
      (hasMissingBase ||
        nextAmountMinor !== currentAmountMinor ||
        nextBookedOn !== currentBookedOn);

    return {
      needsFx,
      bookedOn: nextBookedOn,
      txCurrency: normalizeCurrency(current.currency),
      targetBaseCurrency: current.base_currency
        ? normalizeCurrency(current.base_currency)
        : normalizeCurrency(meta.baseCurrency),
      country: meta.country,
    };
  });

  if (!preRead.needsFx) {
    return null;
  }

  return resolveFxOutsideTx(
    runScoped,
    {
      bookedOn: preRead.bookedOn,
      fromCurrency: preRead.txCurrency,
      toCurrency: preRead.targetBaseCurrency,
      country: preRead.country,
    },
    fxOptions,
  );
}

export async function updateTransaction(
  tx: Tx,
  transactionId: Id,
  input: UpdateTransactionBodyDto,
  preparedFx?: PreparedFxQuote | null,
): Promise<TransactionDto> {
  assertNoCardSecretsInText(input.payee, "payee");
  assertNoCardSecretsInText(input.title, "title");
  assertNoCardSecretsInText(input.costCenter, "costCenter");
  if (input.splits !== undefined) {
    for (let i = 0; i < input.splits.length; i += 1) {
      assertNoCardSecretsInText(input.splits[i]!.note, `splits[${i}].note`);
    }
  }
  const meta = await getWorkspaceMeta(tx);

  const currentRes = await tx.client.query<TransactionDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       booked_on::text AS booked_on,
       occurred_on::text AS occurred_on,
       amount_minor::text AS amount_minor,
       currency,
       base_amount_minor::text AS base_amount_minor,
       base_currency,
       fx_snapshot_id,
       payee,
       title,
       category_id,
       payment_method_id,
       source,
       source_id,
       fingerprint,
       status,
       voided_at,
       tax_deductible_pct_bps,
       cost_center,
       posting_kind,
       adjustment_reason,
       owner_transfer,
       created_at,
       revision::text AS revision
     FROM public.transactions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [transactionId],
  );

  const current = currentRes.rows[0];
  if (!current) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (current.posting_kind === "balance_adjustment") {
    throw new ValidationError(
      "Balance adjustment transactions cannot be modified via ordinary PATCH",
      { code: "BALANCE_ADJUSTMENT_IMMUTABLE" },
    );
  }

  if (BigInt(current.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Transaction was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: current.revision,
      },
    });
  }

  if (current.status === "voided") {
    throw new ConflictError("Cannot modify a voided transaction", {
      code: "TRANSACTION_VOIDED",
    });
  }

  const existingSplitsRes = await tx.client.query<SplitDbRow>(
    `SELECT
       id,
       transaction_id,
       position,
       category_id,
       amount_minor::text AS amount_minor,
       base_amount_minor::text AS base_amount_minor,
       note,
       created_at,
       revision::text AS revision
     FROM public.splits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
     ORDER BY position ASC`,
    [current.workspace_id, current.scope_id, current.id],
  );
  const existingSplits = existingSplitsRes.rows;

  const currentBookedOn = assertIsoDay(String(current.booked_on).slice(0, 10));
  const currentAmountMinor = assertPgBigInt(
    BigInt(current.amount_minor),
    "transactions.amount_minor",
  );
  const txCurrency = normalizeCurrency(current.currency);

  const nextBookedOn =
    input.bookedOn !== undefined ? assertIsoDay(input.bookedOn) : currentBookedOn;
  const nextOccurredOn =
    input.occurredOn !== undefined
      ? input.occurredOn !== null
        ? assertIsoDay(input.occurredOn)
        : null
      : current.occurred_on
        ? assertIsoDay(String(current.occurred_on).slice(0, 10))
        : null;
  const nextAmountMinor =
    input.amountMinor !== undefined
      ? assertPgBigInt(BigInt(input.amountMinor), "amountMinor")
      : currentAmountMinor;

  const linkedOkiEvRes = await tx.client.query<{
    id: string;
    oki_account_id: string;
  }>(
    `SELECT id, oki_account_id
     FROM public.oki_cash_events
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid
     LIMIT 1`,
    [current.workspace_id, current.scope_id, current.id],
  );
  const linkedOkiEv = linkedOkiEvRes.rows[0];
  if (linkedOkiEv) {
    const rawInput = input as Record<string, unknown>;
    const requestedAccountId =
      typeof rawInput.accountId === "string"
        ? rawInput.accountId
        : current.account_id;
    const requestedCurrency =
      typeof rawInput.currency === "string"
        ? normalizeCurrency(rawInput.currency)
        : txCurrency;
    const requestedPostingKind =
      typeof rawInput.postingKind === "string"
        ? rawInput.postingKind
        : current.posting_kind;

    const amountChanged = nextAmountMinor !== currentAmountMinor;
    const signChanged =
      (currentAmountMinor < 0n) !== (nextAmountMinor < 0n) ||
      nextAmountMinor === 0n;
    const accountChanged = requestedAccountId !== current.account_id;
    const currencyChanged = requestedCurrency !== txCurrency;
    const postingKindChanged = requestedPostingKind !== current.posting_kind;

    if (
      amountChanged ||
      signChanged ||
      accountChanged ||
      currencyChanged ||
      postingKindChanged
    ) {
      throw new ConflictError(
        "Cannot modify amount, sign, account, currency, or posting kind of a transaction linked to an OKI cash event",
        {
          code: "LINKED_OKI_CASH_EVENT",
          details: {
            transactionId: current.id,
            okiCashEventId: linkedOkiEv.id,
            okiAccountId: linkedOkiEv.oki_account_id,
          },
        },
      );
    }
  }

  const bookedOnChanged = nextBookedOn !== currentBookedOn;

  // Protect year-verified business cost allocations from booking-year changes
  if (bookedOnChanged && nextBookedOn.slice(0, 4) !== currentBookedOn.slice(0, 4)) {
    const yearBoundCostRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.business_cost_allocations
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
         AND profile_version <> 'manual-v1'
       LIMIT 1`,
      [current.workspace_id, current.scope_id, current.id],
    );
    if (yearBoundCostRes.rows.length > 0) {
      throw new ConflictError(
        "Cannot change booking year of a transaction linked to a year-verified business cost allocation",
        {
          code: "LINKED_BUSINESS_COST_ALLOCATION",
          details: {
            transactionId: current.id,
            allocationId: yearBoundCostRes.rows[0]!.id,
          },
        },
      );
    }
  }

  // Protect reconciled family allowance entries across disjoint guardians without revealing protected program metadata (C2)
  const amountChangedForAllowance = nextAmountMinor !== currentAmountMinor;
  const splitsChangedForAllowance =
    input.splits !== undefined ||
    (existingSplits.length === 1 && input.categoryId === null);
  if (amountChangedForAllowance || splitsChangedForAllowance) {
    const linkedAllowanceRes = await tx.client.query<{
      linked_ids: string[] | null;
    }>(
      `SELECT CASE
         WHEN pg_catalog.to_regprocedure('app_rls.has_reconciled_allowance_links(uuid, uuid[])') IS NOT NULL
         THEN app_rls.has_reconciled_allowance_links($1::uuid, ARRAY[$2::uuid])
         ELSE ARRAY[]::uuid[]
       END AS linked_ids`,
      [current.scope_id, current.id],
    );
    if ((linkedAllowanceRes.rows[0]?.linked_ids?.length ?? 0) > 0) {
      throw new ConflictError(
        "Cannot modify amount or splits of a transaction linked to a family allowance entry",
        {
          code: "LINKED_ALLOWANCE_ENTRY",
          details: {
            transactionId: current.id,
          },
        },
      );
    }
  }

  // Protect business reserve payments from shrinking outflow below allocated amount
  if (amountChangedForAllowance) {
    const allocatedRes = await tx.client.query<{ allocated_minor: string }>(
      `SELECT COALESCE(SUM(allocated_minor), 0)::text AS allocated_minor
       FROM public.reserve_payments
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid`,
      [current.workspace_id, current.scope_id, current.id],
    );
    const allocatedMinor = BigInt(allocatedRes.rows[0]?.allocated_minor ?? "0");
    if (allocatedMinor > 0n && (nextAmountMinor >= 0n || -nextAmountMinor < allocatedMinor)) {
      throw new ConflictError(
        "Cannot change transaction amount below allocated business reserve payment",
        {
          code: "LINKED_RESERVE_PAYMENT",
          details: {
            transactionId: current.id,
            allocatedMinor: allocatedMinor.toString(),
          },
        },
      );
    }

    const bizCostRes = await tx.client.query<{ allocated_gross: string }>(
      `SELECT COALESCE(SUM(net_minor + vat_minor), 0)::text AS allocated_gross
       FROM public.business_cost_allocations
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid`,
      [current.workspace_id, current.scope_id, current.id],
    );
    const bizCostGross = BigInt(bizCostRes.rows[0]?.allocated_gross ?? "0");
    if (bizCostGross > 0n && (nextAmountMinor >= 0n || -nextAmountMinor < bizCostGross)) {
      throw new ConflictError(
        "Cannot change transaction amount below allocated business cost sum",
        {
          code: "LINKED_BUSINESS_COST_ALLOCATION",
          details: {
            transactionId: current.id,
            allocatedGrossMinor: bizCostGross.toString(),
          },
        },
      );
    }
  }

  if (existingSplits.length === 1 && input.categoryId === null) {
    const linkedCostSplitRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.business_cost_allocations
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
         AND split_id IS NOT NULL
       LIMIT 1`,
      [current.workspace_id, current.scope_id, current.id],
    );
    if (linkedCostSplitRes.rows.length > 0) {
      throw new ConflictError(
        "Cannot remove splits linked to a business cost allocation",
        {
          code: "LINKED_BUSINESS_COST_ALLOCATION",
          details: { transactionId: current.id },
        },
      );
    }
  }

  const linkedProjectPartsRes = await tx.client.query<{
    id: string;
    project_id: string;
    part_kind: "expense" | "refund";
    split_id: string | null;
    original_minor: string;
    original_currency: string;
    base_currency: string | null;
    project_currency: string;
  }>(
    `SELECT
       pp.id,
       pp.project_id,
       pp.part_kind,
       pp.split_id,
       pp.original_minor::text AS original_minor,
       pp.original_currency,
       pp.base_currency,
       p.currency AS project_currency
     FROM public.project_parts AS pp
     JOIN public.projects AS p
       ON p.workspace_id = pp.workspace_id
      AND p.scope_id = pp.scope_id
      AND p.id = pp.project_id
     WHERE pp.workspace_id = $1::uuid
       AND pp.scope_id = $2::uuid
       AND pp.transaction_id = $3::uuid`,
    [current.workspace_id, current.scope_id, current.id],
  );
  if (linkedProjectPartsRes.rows.length > 0) {
    let maxWholeAllocated = 0n;
    let expenseSum = 0n;
    let refundSum = 0n;
    let hasWholeExpense = false;
    let hasWholeRefund = false;
    let hasForeignProjectPart = false;
    for (const pp of linkedProjectPartsRes.rows) {
      const amt = BigInt(pp.original_minor);
      if (pp.part_kind === "expense") {
        expenseSum += amt;
        if (pp.split_id === null) hasWholeExpense = true;
      } else {
        refundSum += amt;
        if (pp.split_id === null) hasWholeRefund = true;
      }
      if (
        pp.original_currency !== pp.base_currency ||
        pp.original_currency !== pp.project_currency
      ) {
        hasForeignProjectPart = true;
      }
    }
    if (bookedOnChanged && hasForeignProjectPart) {
      throw new ConflictError(
        "Cannot change bookedOn of a transaction linked to foreign-currency project parts; unlink project parts first",
        {
          code: "LINKED_PROJECT_PART",
          details: {
            transactionId: current.id,
            projectPartId: linkedProjectPartsRes.rows[0]!.id,
            projectId: linkedProjectPartsRes.rows[0]!.project_id,
          },
        },
      );
    }
    maxWholeAllocated = expenseSum > refundSum ? expenseSum : refundSum;
    const nextAbs = nextAmountMinor < 0n ? -nextAmountMinor : nextAmountMinor;
    const signBroken =
      (hasWholeExpense && nextAmountMinor >= 0n) ||
      (hasWholeRefund && nextAmountMinor <= 0n);
    const shrunkTooSmall =
      (hasWholeExpense || hasWholeRefund) && nextAbs < maxWholeAllocated;
    if (signBroken || shrunkTooSmall) {
      throw new ConflictError(
        "Cannot modify sign or shrink amount below allocated project parts; unlink project parts first",
        {
          code: "LINKED_PROJECT_PART",
          details: {
            transactionId: current.id,
            projectPartId: linkedProjectPartsRes.rows[0]!.id,
            projectId: linkedProjectPartsRes.rows[0]!.project_id,
          },
        },
      );
    }
  }

  const linkedPersonalLoansRes = await tx.client.query<{
    id: string;
    kind: "expense" | "lent" | "borrowed";
    split_id: string | null;
    principal_minor: string;
    own_minor: string;
  }>(
    `SELECT
       id,
       kind,
       split_id,
       principal_minor::text AS principal_minor,
       own_minor::text AS own_minor
     FROM public.personal_loans
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid`,
    [current.workspace_id, current.scope_id, current.id],
  );
  let totalLinkedPersonalLoanUsage = 0n;
  if (linkedPersonalLoansRes.rows.length > 0) {
    if (bookedOnChanged) {
      throw new ConflictError(
        "Cannot change bookedOn of a transaction linked to personal loans; remove personal loan claims first",
        {
          code: "LINKED_PERSONAL_LOAN",
          details: {
            transactionId: current.id,
            personalLoanId: linkedPersonalLoansRes.rows[0]!.id,
          },
        },
      );
    }
    let outflowAllocated = 0n;
    let inflowAllocated = 0n;
    let hasWholeOutflow = false;
    let hasWholeInflow = false;
    for (const pl of linkedPersonalLoansRes.rows) {
      const amt = BigInt(pl.principal_minor) + BigInt(pl.own_minor);
      totalLinkedPersonalLoanUsage += amt;
      if (pl.kind === "borrowed") {
        inflowAllocated += amt;
        if (pl.split_id === null) hasWholeInflow = true;
      } else {
        outflowAllocated += amt;
        if (pl.split_id === null) hasWholeOutflow = true;
      }
    }
    const nextAbs = nextAmountMinor < 0n ? -nextAmountMinor : nextAmountMinor;
    const signBroken =
      (hasWholeOutflow && nextAmountMinor >= 0n) ||
      (hasWholeInflow && nextAmountMinor <= 0n);
    const shrunkTooSmall =
      (hasWholeOutflow && nextAbs < outflowAllocated) ||
      (hasWholeInflow && nextAbs < inflowAllocated);
    if (signBroken || shrunkTooSmall) {
      throw new ConflictError(
        "Cannot modify sign or shrink amount below linked personal loans; remove personal loan claims first",
        {
          code: "LINKED_PERSONAL_LOAN",
          details: {
            transactionId: current.id,
            personalLoanId: linkedPersonalLoansRes.rows[0]!.id,
          },
        },
      );
    }
  }

  const linkedPersonalSettlementsRes = await tx.client.query<{
    id: string;
    claim_kind: "expense" | "lent" | "borrowed";
    amount_minor: string;
  }>(
    `SELECT
       ps.id,
       pl.kind AS claim_kind,
       ps.amount_minor::text AS amount_minor
     FROM public.personal_settlements AS ps
     JOIN public.personal_loans AS pl
       ON pl.workspace_id = ps.workspace_id
      AND pl.scope_id = ps.scope_id
      AND pl.id = ps.claim_id
     WHERE ps.workspace_id = $1::uuid
       AND ps.scope_id = $2::uuid
       AND ps.transaction_id = $3::uuid`,
    [current.workspace_id, current.scope_id, current.id],
  );
  if (linkedPersonalSettlementsRes.rows.length > 0) {
    if (bookedOnChanged) {
      throw new ConflictError(
        "Cannot change bookedOn of a transaction linked to personal loan settlements",
        {
          code: "LINKED_PERSONAL_SETTLEMENT",
          details: {
            transactionId: current.id,
            settlementId: linkedPersonalSettlementsRes.rows[0]!.id,
          },
        },
      );
    }
    let settlementsSum = 0n;
    let hasReceivable = false;
    let hasPayable = false;
    for (const ps of linkedPersonalSettlementsRes.rows) {
      settlementsSum += BigInt(ps.amount_minor);
      if (ps.claim_kind === "borrowed") {
        hasPayable = true;
      } else {
        hasReceivable = true;
      }
    }
    const nextAbs = nextAmountMinor < 0n ? -nextAmountMinor : nextAmountMinor;
    const signBroken =
      (hasReceivable && nextAmountMinor <= 0n) ||
      (hasPayable && nextAmountMinor >= 0n);
    if (signBroken || nextAbs < settlementsSum + totalLinkedPersonalLoanUsage) {
      throw new ConflictError(
        "Cannot modify sign or shrink amount below linked personal loan settlements",
        {
          code: "LINKED_PERSONAL_SETTLEMENT",
          details: {
            transactionId: current.id,
            settlementId: linkedPersonalSettlementsRes.rows[0]!.id,
          },
        },
      );
    }
  }

  const linkedAssetCostPartsRes = await tx.client.query<{
    id: string;
    asset_id: string;
    split_id: string | null;
    minor: string;
  }>(
    `SELECT id, asset_id, split_id, minor::text AS minor
     FROM public.asset_cost_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid`,
    [current.workspace_id, current.scope_id, current.id],
  );
  if (linkedAssetCostPartsRes.rows.length > 0) {
    let assetCostSum = 0n;
    let hasSplitAssetPart = false;
    for (const acp of linkedAssetCostPartsRes.rows) {
      assetCostSum += BigInt(acp.minor);
      if (acp.split_id !== null) hasSplitAssetPart = true;
    }
    const nextAbs = nextAmountMinor < 0n ? -nextAmountMinor : nextAmountMinor;
    if (
      nextAmountMinor >= 0n ||
      nextAbs < assetCostSum ||
      (hasSplitAssetPart && input.splits !== undefined)
    ) {
      throw new ConflictError(
        "Cannot flip sign, shrink amount, or replace splits of a transaction with allocated asset cost parts; unlink asset parts first",
        {
          code: "LINKED_ASSET_COST_PART",
          details: {
            transactionId: current.id,
            assetCostPartId: linkedAssetCostPartsRes.rows[0]!.id,
            assetId: linkedAssetCostPartsRes.rows[0]!.asset_id,
          },
        },
      );
    }
  }

  const linkedRentReceiptsRes = await tx.client.query<{
    id: string;
    due_id: string;
    split_id: string | null;
    minor: string;
  }>(
    `SELECT id, due_id, split_id, minor::text AS minor
     FROM public.rent_receipts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid`,
    [current.workspace_id, current.scope_id, current.id],
  );
  let totalLinkedRentReceipts = 0n;
  if (linkedRentReceiptsRes.rows.length > 0) {
    let hasSplitRentReceipt = false;
    for (const rr of linkedRentReceiptsRes.rows) {
      totalLinkedRentReceipts += BigInt(rr.minor);
      if (rr.split_id !== null) hasSplitRentReceipt = true;
    }
    if (
      nextAmountMinor <= 0n ||
      nextAmountMinor < totalLinkedRentReceipts ||
      (hasSplitRentReceipt && input.splits !== undefined)
    ) {
      throw new ConflictError(
        "Cannot flip sign, shrink amount, or replace splits of a transaction linked to rent receipts",
        {
          code: "LINKED_RENT_RECEIPT",
          details: {
            transactionId: current.id,
            rentReceiptId: linkedRentReceiptsRes.rows[0]!.id,
            dueId: linkedRentReceiptsRes.rows[0]!.due_id,
          },
        },
      );
    }
  }

  const linkedRentalDepositsRes = await tx.client.query<{
    id: string;
    asset_id: string;
    kind: "received" | "refunded" | "forfeited";
    minor: string;
  }>(
    `SELECT id, asset_id, kind, minor::text AS minor
     FROM public.rental_deposits
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid`,
    [current.workspace_id, current.scope_id, current.id],
  );
  if (linkedRentalDepositsRes.rows.length > 0) {
    if (bookedOnChanged) {
      throw new ConflictError(
        "Cannot change bookedOn of a transaction linked to a rental security deposit",
        {
          code: "LINKED_RENTAL_DEPOSIT",
          details: {
            transactionId: current.id,
            rentalDepositId: linkedRentalDepositsRes.rows[0]!.id,
            assetId: linkedRentalDepositsRes.rows[0]!.asset_id,
          },
        },
      );
    }
    let depositSum = 0n;
    let hasReceived = false;
    let hasRefunded = false;
    for (const dep of linkedRentalDepositsRes.rows) {
      depositSum += BigInt(dep.minor);
      if (dep.kind === "received") hasReceived = true;
      if (dep.kind === "refunded") hasRefunded = true;
    }
    const nextAbs = nextAmountMinor < 0n ? -nextAmountMinor : nextAmountMinor;
    const signBroken =
      (hasReceived && nextAmountMinor <= 0n) ||
      (hasRefunded && nextAmountMinor >= 0n);
    if (signBroken || nextAbs < depositSum + totalLinkedRentReceipts) {
      throw new ConflictError(
        "Cannot modify sign or shrink amount below linked rental deposit total",
        {
          code: "LINKED_RENTAL_DEPOSIT",
          details: {
            transactionId: current.id,
            rentalDepositId: linkedRentalDepositsRes.rows[0]!.id,
            assetId: linkedRentalDepositsRes.rows[0]!.asset_id,
          },
        },
      );
    }
  }

  const linkedInstallmentsRes = await tx.client.query<{
    installment_id: string;
    loan_id: string;
    total_minor: string;
    loan_currency: string;
  }>(
    `SELECT
       ins.id AS installment_id,
       ins.loan_id,
       ins.total_minor::text AS total_minor,
       ln.currency AS loan_currency
     FROM public.installments AS ins
     JOIN public.loans AS ln
       ON ln.workspace_id = ins.workspace_id
      AND ln.scope_id = ins.scope_id
      AND ln.id = ins.loan_id
     WHERE ins.workspace_id = $1::uuid
       AND ins.scope_id = $2::uuid
       AND ins.linked_transaction_id = $3::uuid
     ORDER BY ins.id ASC
     FOR SHARE OF ln`,
    [current.workspace_id, current.scope_id, current.id],
  );
  if (linkedInstallmentsRes.rows.length > 0) {
    const rawInput = input as Record<string, unknown>;
    const requestedAccountId =
      typeof rawInput.accountId === "string"
        ? rawInput.accountId
        : current.account_id;
    const requestedCurrency =
      typeof rawInput.currency === "string"
        ? normalizeCurrency(rawInput.currency)
        : txCurrency;
    const requestedPostingKind =
      typeof rawInput.postingKind === "string"
        ? rawInput.postingKind
        : current.posting_kind;

    const amountChanged = nextAmountMinor !== currentAmountMinor;
    const signInvalid = nextAmountMinor >= 0n;
    const accountChanged = requestedAccountId !== current.account_id;
    const currencyChanged = requestedCurrency !== txCurrency;
    const postingKindChanged = requestedPostingKind !== current.posting_kind;

    for (const inst of linkedInstallmentsRes.rows) {
      const instTotal = assertPgBigInt(
        BigInt(inst.total_minor),
        "installments.total_minor",
      );
      const loanCurrency = normalizeCurrency(inst.loan_currency);
      const foreignDateChanged = bookedOnChanged && txCurrency !== loanCurrency;
      const sameCurrencyAmountBroken =
        txCurrency === loanCurrency &&
        (signInvalid || -nextAmountMinor !== instTotal) &&
        (amountChanged || signInvalid);
      const foreignAmountBroken =
        txCurrency !== loanCurrency &&
        (amountChanged || foreignDateChanged || signInvalid);

      if (
        signInvalid ||
        accountChanged ||
        currencyChanged ||
        postingKindChanged ||
        sameCurrencyAmountBroken ||
        foreignAmountBroken
      ) {
        throw new ConflictError(
          "Cannot modify amount, sign, FX date, account, currency, or posting kind of a transaction linked to a loan installment",
          {
            code: "LINKED_INSTALLMENT",
            details: {
              transactionId: current.id,
              installmentId: inst.installment_id,
              loanId: inst.loan_id,
              installmentTotalMinor: instTotal.toString(10),
            },
          },
        );
      }
    }
  }
  const nextPayee = input.payee !== undefined ? input.payee : current.payee;
  const nextTitle = input.title !== undefined ? input.title : current.title;
  const nextTaxDeductiblePctBps =
    input.taxDeductiblePctBps !== undefined
      ? input.taxDeductiblePctBps
      : current.tax_deductible_pct_bps;
  const nextCostCenter =
    input.costCenter !== undefined ? input.costCenter : current.cost_center;

  if (
    nextAmountMinor !== currentAmountMinor &&
    existingSplits.length > 0 &&
    input.splits === undefined
  ) {
    throw new ValidationError(
      "Cannot change amount of a split transaction without providing updated splits",
      { code: "SPLIT_SUM_MISMATCH" },
    );
  }

  if (
    input.categoryId !== undefined &&
    existingSplits.length > 1 &&
    input.splits === undefined
  ) {
    throw new ValidationError(
      "Cannot assign a single category to a multi-split transaction without replacing splits",
      { code: "SPLIT_CATEGORY_CONFLICT" },
    );
  }

  let nextCategoryId: string | null = current.category_id;
  if (input.splits === undefined && input.categoryId !== undefined) {
    if (input.categoryId !== null) {
      const catRes = await tx.client.query<{
        id: string;
        archived_at: Date | string | null;
      }>(
        `SELECT id, archived_at
         FROM public.categories
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid
         LIMIT 1`,
        [current.workspace_id, current.scope_id, input.categoryId],
      );
      const cat = catRes.rows[0];
      if (!cat) {
        throw new ValidationError(
          "Category does not exist in the transaction scope",
          { code: "INVALID_CATEGORY" },
        );
      }
      if (cat.archived_at !== null) {
        throw new ValidationError("Cannot assign an archived category", {
          code: "CATEGORY_ARCHIVED",
        });
      }
    }
    nextCategoryId = input.categoryId;
  }

  let nextPaymentMethodId: string | null = current.payment_method_id;
  if (input.paymentMethodId !== undefined) {
    if (input.paymentMethodId !== null) {
      const pmRes = await tx.client.query<{
        id: string;
        archived_at: Date | string | null;
      }>(
        `SELECT id, archived_at
         FROM public.payment_methods
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND owner_user_id = $3::uuid
           AND visibility = $4::text
           AND id = $5::uuid
         LIMIT 1`,
        [
          current.workspace_id,
          current.scope_id,
          current.owner_user_id,
          current.visibility,
          input.paymentMethodId,
        ],
      );
      const pm = pmRes.rows[0];
      if (!pm) {
        throw new ValidationError(
          "Payment method does not exist in the transaction scope",
          { code: "INVALID_PAYMENT_METHOD" },
        );
      }
      if (pm.archived_at !== null && pm.id !== current.payment_method_id) {
        throw new ValidationError("Cannot assign an archived payment method", {
          code: "PAYMENT_METHOD_ARCHIVED",
        });
      }
    }
    nextPaymentMethodId = input.paymentMethodId;
  }

  const hasMissingBase =
    current.base_amount_minor === null || current.base_currency === null;
  const targetBaseCurrency = current.base_currency
    ? normalizeCurrency(current.base_currency)
    : normalizeCurrency(meta.baseCurrency);
  const preserveInstallmentFrozenFx =
    linkedInstallmentsRes.rows.length > 0 &&
    nextAmountMinor === currentAmountMinor &&
    nextBookedOn === currentBookedOn;
  const needsFx =
    !preserveInstallmentFrozenFx &&
    (hasMissingBase ||
      nextAmountMinor !== currentAmountMinor ||
      nextBookedOn !== currentBookedOn);

  let nextBaseAmountMinor: bigint | null;
  let nextBaseCurrency: SupportedCurrency | null;
  let nextFxSnapshotId = current.fx_snapshot_id;
  let activeRate: { n: bigint; d: bigint } | null = null;

  if (needsFx) {
    let quote: FxQuote;
    if (preparedFx !== undefined && preparedFx !== null) {
      if (
        preparedFx.fromCurrency !== txCurrency ||
        preparedFx.toCurrency !== targetBaseCurrency ||
        preparedFx.bookedOn !== nextBookedOn
      ) {
        throw new ConflictError(
          "Transaction FX inputs changed concurrently; please retry",
          { code: "FX_CONTEXT_CHANGED" },
        );
      }
      quote = preparedFx.quote;
    } else if (txCurrency === targetBaseCurrency) {
      quote = buildIdentityQuote(txCurrency, nextBookedOn);
    } else {
      throw new ConflictError(
        "Foreign-currency FX quote must be prepared outside the write transaction",
        { code: "FX_PREPARE_REQUIRED" },
      );
    }

    const converted = convertMoney(
      { minor: nextAmountMinor, currency: txCurrency },
      quote,
    );
    const reducedRate = reducePositiveRatio(quote.value.n, quote.value.d);
    activeRate = reducedRate;

    const snapRes = await tx.client.query<{ id: string }>(
      `INSERT INTO public.fx_snapshots (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         source,
         table_number,
         effective_day,
         requested_day,
         mode,
         basis,
         from_currency,
         to_currency,
         rate_n,
         rate_d,
         source_minor,
         base_minor,
         quoted_at
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::text,
         $6::text,
         $7::date,
         $8::date,
         'ledger',
         $9::text,
         $10::text,
         $11::text,
         $12::numeric(78,0),
         $13::numeric(78,0),
         $14::bigint,
         $15::bigint,
         $16::timestamptz
       )
       RETURNING id`,
      [
        current.workspace_id,
        current.scope_id,
        current.owner_user_id,
        current.visibility,
        quote.source,
        quote.tableNumber,
        quote.effectiveDay,
        nextBookedOn,
        quote.basis,
        txCurrency,
        converted.currency,
        reducedRate.n.toString(10),
        reducedRate.d.toString(10),
        nextAmountMinor.toString(10),
        converted.minor.toString(10),
        quote.at,
      ],
    );
    nextFxSnapshotId = snapRes.rows[0]!.id;
    nextBaseAmountMinor = converted.minor;
    nextBaseCurrency = normalizeCurrency(converted.currency);
  } else if (preserveInstallmentFrozenFx && hasMissingBase) {
    nextBaseAmountMinor =
      current.base_amount_minor !== null
        ? assertPgBigInt(
            BigInt(current.base_amount_minor),
            "transactions.base_amount_minor",
          )
        : null;
    nextBaseCurrency =
      current.base_currency !== null
        ? normalizeCurrency(current.base_currency)
        : null;
  } else {
    nextBaseAmountMinor = assertPgBigInt(
      BigInt(current.base_amount_minor!),
      "transactions.base_amount_minor",
    );
    nextBaseCurrency = targetBaseCurrency;
  }

  await tx.client.query(
    `UPDATE public.transactions
     SET booked_on = $4::date,
         occurred_on = $5::date,
         amount_minor = $6::bigint,
         base_amount_minor = $7::bigint,
         base_currency = $8::text,
         fx_snapshot_id = $9::uuid,
         payee = $10::text,
         title = $11::text,
         category_id = $12::uuid,
         payment_method_id = $15::uuid,
         tax_deductible_pct_bps = $13::integer,
         cost_center = $14::text,
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [
      current.workspace_id,
      current.scope_id,
      current.id,
      nextBookedOn,
      nextOccurredOn,
      nextAmountMinor.toString(10),
      nextBaseAmountMinor !== null ? nextBaseAmountMinor.toString(10) : null,
      nextBaseCurrency,
      nextFxSnapshotId,
      nextPayee,
      nextTitle,
      nextCategoryId,
      nextTaxDeductiblePctBps,
      nextCostCenter,
      nextPaymentMethodId,
    ],
  );

  if (input.splits !== undefined) {
    await split(
      tx,
      current.id,
      input.splits.map((part) => ({
        category: part.categoryId,
        minor: BigInt(part.amountMinor),
        note: part.note ?? null,
      })),
      { bumpRevision: false },
    );
  } else if (existingSplits.length > 0) {
    if (existingSplits.length === 1 && input.categoryId === null) {
      await tx.client.query(
        `DELETE FROM public.splits
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND transaction_id = $3::uuid`,
        [current.workspace_id, current.scope_id, current.id],
      );
    } else if (existingSplits.length === 1 && input.categoryId !== undefined) {
      await tx.client.query(
        `UPDATE public.splits
         SET category_id = $4::uuid,
             base_amount_minor = $5::bigint,
             revision = revision + 1
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [
          current.workspace_id,
          current.scope_id,
          existingSplits[0]!.id,
          input.categoryId,
          nextBaseAmountMinor !== null ? nextBaseAmountMinor.toString(10) : null,
        ],
      );
    } else if (
      nextBaseAmountMinor !== null &&
      nextBaseCurrency !== null &&
      (current.base_amount_minor === null ||
        nextBaseAmountMinor !== BigInt(current.base_amount_minor) ||
        (needsFx && nextAmountMinor === 0n))
    ) {
      const splitMinors = existingSplits.map((s) => BigInt(s.amount_minor));
      let reallocated: bigint[];
      if (txCurrency === nextBaseCurrency && nextBaseAmountMinor === nextAmountMinor) {
        reallocated = splitMinors;
      } else if (nextAmountMinor !== 0n) {
        reallocated = allocateLargestRemainder(nextBaseAmountMinor, splitMinors);
      } else if (activeRate !== null) {
        reallocated = allocateZeroNetByRate(
          splitMinors,
          txCurrency,
          nextBaseCurrency,
          activeRate,
        );
      } else {
        reallocated = splitMinors.map(() => 0n);
      }
      for (let i = 0; i < existingSplits.length; i++) {
        await tx.client.query(
          `UPDATE public.splits
           SET base_amount_minor = $4::bigint,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid`,
          [
            current.workspace_id,
            current.scope_id,
            existingSplits[i]!.id,
            reallocated[i]!.toString(10),
          ],
        );
      }
    }
  }

  const prevBookedOn = assertIsoDay(String(current.booked_on).slice(0, 10));
  const nextBaseAmountStr =
    nextBaseAmountMinor !== null ? nextBaseAmountMinor.toString(10) : null;
  const wealthFieldsChanged =
    prevBookedOn !== nextBookedOn ||
    BigInt(current.amount_minor) !== nextAmountMinor ||
    current.base_amount_minor !== nextBaseAmountStr ||
    current.fx_snapshot_id !== nextFxSnapshotId;
  if (wealthFieldsChanged) {
    const callerCtx = await resolveCallerCtxFromTx(tx);
    if (callerCtx) {
      const txScope: Scope = {
        workspace_id: current.workspace_id,
        scope_id: current.scope_id,
        owner_user_id: current.owner_user_id,
        visibility: current.visibility,
      };
      await recalculateScopeWealthFromDays(tx, callerCtx, txScope, [
        prevBookedOn,
        nextBookedOn,
      ]);
    }
  }

  return loadTransactionDtoById(tx, current.id);
}

export async function splitTransaction(
  tx: Tx,
  transactionId: Id,
  input: SplitTransactionBodyDto,
): Promise<TransactionDto> {
  for (let i = 0; i < input.parts.length; i += 1) {
    assertNoCardSecretsInText(input.parts[i]!.note, `parts[${i}].note`);
  }
  const lockedRes = await tx.client.query<{
    id: string;
    revision: string;
    status: "posted" | "voided";
    posting_kind: PostingKind;
  }>(
    `SELECT id, revision::text AS revision, status, posting_kind
     FROM public.transactions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [transactionId],
  );
  const current = lockedRes.rows[0];
  if (!current) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (current.posting_kind === "balance_adjustment") {
    throw new ValidationError(
      "Balance adjustment transactions cannot be split",
      { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
    );
  }

  if (BigInt(current.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Transaction was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: current.revision,
      },
    });
  }

  if (current.status === "voided") {
    throw new ConflictError("Cannot split a voided transaction", {
      code: "TRANSACTION_VOIDED",
    });
  }

  await split(
    tx,
    current.id,
    input.parts.map((part) => ({
      category: part.categoryId,
      minor: BigInt(part.amountMinor),
      note: part.note ?? null,
    })),
  );

  return loadTransactionDtoById(tx, current.id);
}

export async function voidTransaction(
  tx: Tx,
  transactionId: Id,
  input: VoidTransactionBodyDto,
  callerCtx?: Ctx,
): Promise<TransactionDto> {
  const lockedRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    booked_on: string;
    posting_kind: PostingKind;
    status: "posted" | "voided";
    revision: string;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       booked_on::text AS booked_on,
       posting_kind,
       status,
       revision::text AS revision
     FROM public.transactions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [transactionId],
  );
  const current = lockedRes.rows[0];
  if (!current) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (BigInt(current.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Transaction was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: current.revision,
      },
    });
  }

  if (current.status === "posted") {
    // Unconditionally protect transactions linked to forecast flow occurrences
    // or confirmed OKI cash events (even when optional modules are disabled).
    await assertTransactionCanBeVoidedInTx(
      tx,
      { workspaceId: current.workspace_id, scopeId: current.scope_id },
      current.id,
      { alreadyLocked: true },
    );

    await tx.client.query(
      `UPDATE public.transactions
       SET status = 'voided',
           voided_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [current.workspace_id, current.scope_id, current.id],
    );

    const effectiveCtx = await resolveCallerCtxFromTx(tx, callerCtx);
    if (effectiveCtx) {
      const txScope: Scope = {
        workspace_id: current.workspace_id,
        scope_id: current.scope_id,
        owner_user_id: current.owner_user_id,
        visibility: current.visibility,
      };
      const dirtyDay = assertIsoDay(String(current.booked_on).slice(0, 10));
      await recalculateScopeWealthFromDay(tx, effectiveCtx, txScope, dirtyDay);
    }
  }

  return loadTransactionDtoById(tx, current.id);
}

export function registerTransactionRoutes(
  app: FastifyInstance,
  fxOptions: FixOptions = {},
): void {
  registerV1Route(app, {
    method: "GET",
    path: "/transactions",
    scope: "read:transactions",
    summary: "List visible ledger transactions with (booked_on, id) keyset pagination",
    tags: ["ledger", "transactions"],
    querySchema: ListTransactionsQuerySchema,
    responseSchema: ListTransactionsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped((tx) => listTransactions(tx, query));
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/transactions",
    scope: "write:transactions",
    summary: "Post a new ledger transaction with frozen FX snapshot and optional atomic splits",
    tags: ["ledger", "transactions"],
    bodySchema: CreateTransactionBodySchema,
    responseSchema: TransactionResponseSchema,
    prepare: ({ body, withScope: runScoped }) =>
      prepareCreateTransactionFx(runScoped, body, fxOptions),
    handler: async ({ ctx, body, prepared, tx }) => {
      const transaction = await createTransaction(tx!, ctx, body, prepared);
      return {
        statusCode: 201,
        body: { transaction },
      };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/transactions/:id",
    scope: "write:transactions",
    summary: "Apply a versioned correction to a posted transaction",
    tags: ["ledger", "transactions"],
    paramsSchema: TransactionIdParamsSchema,
    bodySchema: UpdateTransactionBodySchema,
    responseSchema: TransactionResponseSchema,
    prepare: ({ params, body, withScope: runScoped }) =>
      prepareUpdateTransactionFx(runScoped, params.id, body, fxOptions),
    handler: async ({ params, body, prepared, tx }) => {
      const transaction = await updateTransaction(
        tx!,
        params.id,
        body,
        prepared,
      );
      return {
        statusCode: 200,
        body: { transaction },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/transactions/:id/split",
    scope: "write:transactions",
    summary: "Atomically split a posted transaction across categories with largest-remainder FX allocation",
    tags: ["ledger", "transactions"],
    paramsSchema: TransactionIdParamsSchema,
    bodySchema: SplitTransactionBodySchema,
    responseSchema: TransactionResponseSchema,
    handler: async ({ params, body, tx }) => {
      const transaction = await splitTransaction(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { transaction },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/transactions/:id/void",
    scope: "write:transactions",
    summary: "Soft-void a transaction while preserving full ledger audit history",
    tags: ["ledger", "transactions"],
    paramsSchema: TransactionIdParamsSchema,
    bodySchema: VoidTransactionBodySchema,
    responseSchema: TransactionResponseSchema,
    handler: async ({ ctx, params, body, tx }) => {
      const transaction = await voidTransaction(tx!, params.id, body, ctx);
      return {
        statusCode: 200,
        body: { transaction },
      };
    },
  });
}
