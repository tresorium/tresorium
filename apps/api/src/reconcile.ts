import {
  type CommitReconcileBodyDto,
  CommitReconcileBodySchema,
  type ConfirmTransferPairBodyDto,
  ConfirmTransferPairBodySchema,
  type ListTransfersQueryDto,
  ListTransfersQuerySchema,
  type ListTransfersResponseDto,
  ListTransfersResponseSchema,
  type PairTransferBodyDto,
  PairTransferBodySchema,
  type PreviewReconcileBodyDto,
  PreviewReconcileBodySchema,
  type ReconcileBankRowInputDto,
  type ReconcileResolutionInputDto,
  type ReconcileResponseDto,
  ReconcileResponseSchema,
  type TransferPairDto,
  TransferPairIdParamsSchema,
  TransferPairResponseSchema,
  type UnpairTransferBodyDto,
  UnpairTransferBodySchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertPgBigInt,
  type BankRow,
  ConflictError,
  confirmTransferPair,
  type Day,
  type Id,
  maskCardSecretsInImportedText,
  type MoneyTx,
  NotFoundError,
  normalizeCurrency,
  pairDetailed,
  previewReconcile,
  type ReconcileConflictResolution,
  type ReconcileResult,
  reconcileDetailed,
  recordBookingConfirmations,
  type Scope,
  type SupportedCurrency,
  type TransferPairStatus,
  unpairTransfer,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import { classifyWithOrigin, loadActiveScopeRules } from "@tresorium/core/rules";
import type { Tx } from "@tresorium/db";
import {
  enqueueMarketGap,
  type FixOptions,
  type FxQuote,
  fix,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import {
  recalculateScopeWealthFromDays,
  resolveCallerCtxFromTx,
} from "./backfill.js";
import { refreshScopeBudgetsAfterRollback } from "./budgets.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface PreparedReconcileFx {
  readonly accountCurrency: SupportedCurrency;
  readonly baseCurrency: SupportedCurrency;
  readonly quotesByDay: ReadonlyMap<Day, FxQuote>;
}

interface TransferPairJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly left_transaction_id: string;
  readonly right_transaction_id: string;
  readonly left_account_id: string;
  readonly right_account_id: string;
  readonly left_booked_on: string;
  readonly right_booked_on: string;
  readonly left_amount_minor: string;
  readonly right_amount_minor: string;
  readonly left_currency: string;
  readonly right_currency: string;
  readonly status: TransferPairStatus;
  readonly fee_minor: string | null;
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

function mapTransferPairDto(row: TransferPairJoinedRow): TransferPairDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    leftTransactionId: row.left_transaction_id,
    rightTransactionId: row.right_transaction_id,
    leftAccountId: row.left_account_id,
    rightAccountId: row.right_account_id,
    leftBookedOn: assertIsoDay(String(row.left_booked_on).slice(0, 10)),
    rightBookedOn: assertIsoDay(String(row.right_booked_on).slice(0, 10)),
    leftAmountMinor: assertPgBigInt(
      BigInt(row.left_amount_minor),
      "transactions.amount_minor",
    ).toString(),
    rightAmountMinor: assertPgBigInt(
      BigInt(row.right_amount_minor),
      "transactions.amount_minor",
    ).toString(),
    leftCurrency: normalizeCurrency(row.left_currency),
    rightCurrency: normalizeCurrency(row.right_currency),
    status: row.status,
    feeMinor:
      row.fee_minor !== null
        ? assertPgBigInt(
            BigInt(row.fee_minor),
            "transfer_pairs.fee_minor",
          ).toString()
        : null,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(),
  };
}

function toBankRows(rows: readonly ReconcileBankRowInputDto[]): BankRow[] {
  return rows.map((row) => ({
    sourceId: row.sourceId ?? null,
    booked: assertIsoDay(row.bookedOn),
    occurred:
      row.occurredOn !== undefined && row.occurredOn !== null
        ? assertIsoDay(row.occurredOn)
        : null,
    amount: {
      minor: assertPgBigInt(BigInt(row.amountMinor), "row.amountMinor"),
      currency: normalizeCurrency(row.currency),
    },
    payee: maskCardSecretsInImportedText(row.payee ?? ""),
    title: maskCardSecretsInImportedText(row.title ?? ""),
  }));
}

function toResolutionsRecord(
  resolutions: readonly ReconcileResolutionInputDto[] | undefined,
): Record<number, ReconcileConflictResolution> | undefined {
  if (!resolutions || resolutions.length === 0) {
    return undefined;
  }
  const map: Record<number, ReconcileConflictResolution> = {};
  for (const item of resolutions) {
    if (map[item.rowIndex] !== undefined) {
      throw new ValidationError(
        `Duplicate resolution provided for rowIndex ${item.rowIndex}`,
        { code: "DUPLICATE_RESOLUTION_INDEX" },
      );
    }
    map[item.rowIndex] = item.action;
  }
  return map;
}

export async function loadTransferPairDtosByIds(
  tx: Tx,
  pairIds: readonly Id[],
): Promise<TransferPairDto[]> {
  if (pairIds.length === 0) {
    return [];
  }
  const res = await tx.client.query<TransferPairJoinedRow>(
    `SELECT
       tp.id,
       tp.workspace_id,
       tp.scope_id,
       tp.owner_user_id,
       tp.visibility,
       tp.left_transaction_id,
       tp.right_transaction_id,
       lt.account_id AS left_account_id,
       rt.account_id AS right_account_id,
       lt.booked_on::text AS left_booked_on,
       rt.booked_on::text AS right_booked_on,
       lt.amount_minor::text AS left_amount_minor,
       rt.amount_minor::text AS right_amount_minor,
       lt.currency AS left_currency,
       rt.currency AS right_currency,
       tp.status,
       tp.fee_minor::text AS fee_minor,
       tp.created_at,
       tp.revision::text AS revision
     FROM public.transfer_pairs AS tp
     JOIN public.transactions AS lt
       ON lt.workspace_id = tp.workspace_id
      AND lt.scope_id = tp.scope_id
      AND lt.id = tp.left_transaction_id
      AND lt.posting_kind = 'ordinary'
     JOIN public.transactions AS rt
       ON rt.workspace_id = tp.workspace_id
      AND rt.scope_id = tp.scope_id
      AND rt.id = tp.right_transaction_id
      AND rt.posting_kind = 'ordinary'
     WHERE tp.id = ANY($1::uuid[])
     ORDER BY tp.created_at DESC, tp.id DESC`,
    [[...pairIds]],
  );
  const byId = new Map<Id, TransferPairDto>();
  for (const row of res.rows) {
    byId.set(row.id, mapTransferPairDto(row));
  }
  return pairIds
    .map((id) => byId.get(id))
    .filter((dto): dto is TransferPairDto => dto !== undefined);
}

async function loadTransferPairDtoById(
  tx: Tx,
  pairId: Id,
): Promise<TransferPairDto> {
  const list = await loadTransferPairDtosByIds(tx, [pairId]);
  const dto = list[0];
  if (!dto) {
    throw new NotFoundError("Transfer pair not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return dto;
}

async function formatReconcileResponse(
  tx: Tx,
  result: ReconcileResult,
): Promise<ReconcileResponseDto> {
  const transferPairs = await loadTransferPairDtosByIds(
    tx,
    result.transferPairs.map((p) => p.id),
  );
  return {
    accountId: result.accountId,
    batchId: result.batchId,
    decisions: result.decisions.map((d) => ({
      rowIndex: d.rowIndex,
      fingerprint: d.fingerprint,
      sourceId: d.sourceId,
      decision: d.decision,
      transactionId: d.transactionId,
      reason: d.reason,
      conflictCandidateIds: [...d.conflictCandidateIds],
    })),
    postedIds: [...result.postedIds],
    duplicateIds: [...result.duplicateIds],
    conflictCount: result.conflicts.length,
    transferPairs,
  };
}

/**
 * Resolves all required foreign-currency FX quotes strictly OUTSIDE any write
 * transaction or advisory lock before committing reconciliation.
 */
export async function prepareCommitReconcileFx(
  runScoped: ScopedRunner,
  input: CommitReconcileBodyDto,
  fxOptions: FixOptions = {},
): Promise<PreparedReconcileFx> {
  const preRead = await runScoped(async (rtx) => {
    const wsRes = await rtx.client.query<{
      base_currency: string;
      country: string;
    }>(
      `SELECT base_currency, country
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
      throw new ConflictError(
        "Cannot reconcile transactions on an archived account",
        { code: "ACCOUNT_ARCHIVED" },
      );
    }

    const accountCurrency = normalizeCurrency(acc.currency);
    for (let i = 0; i < input.rows.length; i++) {
      const rowCcy = normalizeCurrency(input.rows[i]!.currency);
      if (rowCcy !== accountCurrency) {
        throw new ValidationError(
          `Row[${i}] currency (${rowCcy}) does not match account currency (${accountCurrency})`,
          {
            code: "CURRENCY_MISMATCH",
            details: {
              rowIndex: i,
              accountCurrency,
              rowCurrency: rowCcy,
            },
          },
        );
      }
    }

    return {
      accountCurrency,
      baseCurrency: normalizeCurrency(ws.base_currency),
      country: ws.country,
    };
  });

  const quotesByDay = new Map<Day, FxQuote>();
  if (
    preRead.accountCurrency === preRead.baseCurrency ||
    input.rows.length === 0
  ) {
    return {
      accountCurrency: preRead.accountCurrency,
      baseCurrency: preRead.baseCurrency,
      quotesByDay,
    };
  }

  const skippedIndices = new Set<number>();
  if (input.resolutions) {
    for (const r of input.resolutions) {
      if (r.action === "skip") {
        skippedIndices.add(r.rowIndex);
      }
    }
  }

  const uniqueDays = [
    ...new Set(
      input.rows
        .filter((_, idx) => !skippedIndices.has(idx))
        .map((r) => assertIsoDay(r.bookedOn)),
    ),
  ].sort();

  const shortScopedDb: MoneyTx = {
    query: (sql, queryParams) =>
      runScoped((rtx) => rtx.client.query(sql, queryParams as unknown[])),
  };
  const durableGapRecorder: MarketGapRecorder = async (gap) => {
    await runScoped((gtx) => enqueueMarketGap(gtx, gap));
  };

  for (const day of uniqueDays) {
    const quote = await fix(
      day,
      preRead.accountCurrency,
      preRead.baseCurrency,
      "ledger",
      {
        country: preRead.country,
        ...fxOptions,
        db: fxOptions.db ?? shortScopedDb,
        gapRecorder: fxOptions.gapRecorder ?? durableGapRecorder,
      },
    );
    quotesByDay.set(day, quote);
  }

  return {
    accountCurrency: preRead.accountCurrency,
    baseCurrency: preRead.baseCurrency,
    quotesByDay,
  };
}

export async function previewReconcileApi(
  tx: Tx,
  input: PreviewReconcileBodyDto,
): Promise<ReconcileResponseDto> {
  const result = await previewReconcile(
    tx,
    input.accountId,
    toBankRows(input.rows),
    {
      batchId: input.batchId ?? null,
      resolutions: toResolutionsRecord(input.resolutions),
    },
  );
  return formatReconcileResponse(tx, result);
}

export async function commitReconcileApi(
  tx: Tx,
  input: CommitReconcileBodyDto,
  preparedFx?: PreparedReconcileFx,
): Promise<ReconcileResponseDto> {
  // Load active categorization rules for the target account's scope (pure read, zero locks)
  const accScopeRes = await tx.client.query<{
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
  }>(
    `SELECT workspace_id, scope_id, owner_user_id, visibility
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1`,
    [input.accountId],
  );
  const accScope = accScopeRes.rows[0];
  const scopeRules = accScope
    ? await loadActiveScopeRules(tx, accScope.workspace_id, accScope.scope_id)
    : [];
  const ruleById = new Map(scopeRules.map((rule) => [rule.id, rule]));

  const effectiveSource = input.source ?? "import";
  const result = await reconcileDetailed(
    tx,
    input.accountId,
    toBankRows(input.rows),
    {
      source: effectiveSource,
      batchId: input.batchId ?? null,
      deferConfirmations: !input.batchId,
      holdInboxReviews: (input.onConflict ?? "hold") === "hold",
      resolutions: toResolutionsRecord(input.resolutions),
      onConflict: input.onConflict ?? "hold",
      detectTransfers: input.detectTransfers ?? true,
      ...(scopeRules.length > 0
        ? {
            classifyRow: (row, accountId) => {
              const hit = classifyWithOrigin(row, accountId, scopeRules);
              if (!hit) return null;
              const matchedRule = ruleById.get(hit.ruleId);
              const activePack =
                matchedRule?.pack?.state === "active" ? matchedRule.pack : null;
              return {
                categoryId: hit.categoryId,
                ruleId: hit.ruleId,
                packId: activePack?.packId ?? null,
                packVersion: activePack?.packVersion ?? null,
              };
            },
          }
        : {}),
      ...(preparedFx
        ? {
            expectedAccountCurrency: preparedFx.accountCurrency,
            expectedBaseCurrency: preparedFx.baseCurrency,
            ...(preparedFx.quotesByDay.size > 0
              ? { quotesByDay: preparedFx.quotesByDay }
              : {}),
          }
        : {}),
    },
  );
  if (!input.batchId) {
    await recordBookingConfirmations(tx, {
      accountId: input.accountId,
      batchId: null,
      source: effectiveSource,
      result,
    });
  }
  const inboxMatches = result.inboxMatches ?? [];
  if (accScope && inboxMatches.length > 0) {
    const dirtyDays: Day[] = [];
    for (const match of inboxMatches) {
      if (match.oldBookedOn !== match.newBookedOn || match.fxUpdated) {
        dirtyDays.push(match.oldBookedOn, match.newBookedOn);
      }
    }
    if (dirtyDays.length > 0) {
      await refreshScopeBudgetsAfterRollback(
        tx,
        accScope.scope_id,
        dirtyDays,
      );
      const callerCtx = await resolveCallerCtxFromTx(tx);
      if (callerCtx) {
        const scope: Scope = {
          workspace_id: accScope.workspace_id,
          scope_id: accScope.scope_id,
          owner_user_id: accScope.owner_user_id,
          visibility: accScope.visibility,
        };
        await recalculateScopeWealthFromDays(tx, callerCtx, scope, dirtyDays);
      }
    }
  }
  return formatReconcileResponse(tx, result);
}

export async function listTransfersApi(
  tx: Tx,
  query: ListTransfersQueryDto = {},
): Promise<ListTransfersResponseDto> {
  const scopeIds = await visibleScopes(tx, parseViewParam(query.view, "all"));
  const res = await tx.client.query<TransferPairJoinedRow>(
    `SELECT
       tp.id,
       tp.workspace_id,
       tp.scope_id,
       tp.owner_user_id,
       tp.visibility,
       tp.left_transaction_id,
       tp.right_transaction_id,
       lt.account_id AS left_account_id,
       rt.account_id AS right_account_id,
       lt.booked_on::text AS left_booked_on,
       rt.booked_on::text AS right_booked_on,
       lt.amount_minor::text AS left_amount_minor,
       rt.amount_minor::text AS right_amount_minor,
       lt.currency AS left_currency,
       rt.currency AS right_currency,
       tp.status,
       tp.fee_minor::text AS fee_minor,
       tp.created_at,
       tp.revision::text AS revision
     FROM public.transfer_pairs AS tp
     JOIN public.transactions AS lt
       ON lt.workspace_id = tp.workspace_id
      AND lt.scope_id = tp.scope_id
      AND lt.id = tp.left_transaction_id
      AND lt.posting_kind = 'ordinary'
     JOIN public.transactions AS rt
       ON rt.workspace_id = tp.workspace_id
      AND rt.scope_id = tp.scope_id
      AND rt.id = tp.right_transaction_id
      AND rt.posting_kind = 'ordinary'
     WHERE tp.scope_id = ANY($3::uuid[])
       AND ($1::text IS NULL OR tp.status = $1::text)
       AND ($2::uuid IS NULL OR lt.account_id = $2::uuid OR rt.account_id = $2::uuid)
     ORDER BY tp.created_at DESC, tp.id DESC`,
    [query.status ?? null, query.accountId ?? null, scopeIds],
  );
  return {
    transfers: res.rows.map(mapTransferPairDto),
  };
}

export async function pairTransferApi(
  tx: Tx,
  input: PairTransferBodyDto,
): Promise<TransferPairDto> {
  const record = await pairDetailed(
    tx,
    input.leftTransactionId,
    input.rightTransactionId,
    {
      ...(input.feeMinor !== undefined
        ? {
            feeMinor:
              input.feeMinor !== null ? BigInt(input.feeMinor) : null,
          }
        : {}),
    },
  );
  return loadTransferPairDtoById(tx, record.id);
}

export async function confirmTransferPairApi(
  tx: Tx,
  pairId: Id,
  input: ConfirmTransferPairBodyDto,
): Promise<TransferPairDto> {
  const record = await confirmTransferPair(tx, pairId, {
    expectedRevision: BigInt(input.revision),
    ...(input.feeMinor !== undefined
      ? {
          feeMinor: input.feeMinor !== null ? BigInt(input.feeMinor) : null,
        }
      : {}),
  });
  return loadTransferPairDtoById(tx, record.id);
}

export async function unpairTransferApi(
  tx: Tx,
  pairId: Id,
  input: UnpairTransferBodyDto,
): Promise<TransferPairDto> {
  const record = await unpairTransfer(tx, pairId, {
    expectedRevision: BigInt(input.revision),
  });
  return loadTransferPairDtoById(tx, record.id);
}

export function registerReconcileRoutes(
  app: FastifyInstance,
  fxOptions: FixOptions = {},
): void {
  registerV1Route(app, {
    method: "POST",
    path: "/reconcile/preview",
    scope: "write:transactions",
    idempotent: false,
    summary:
      "Preview deduplication decisions and conflicts without posting ledger transactions",
    tags: ["ledger", "reconcile"],
    bodySchema: PreviewReconcileBodySchema,
    responseSchema: ReconcileResponseSchema,
    handler: async ({ body, withScope: runScoped }) => {
      const result = await runScoped((tx) => previewReconcileApi(tx, body));
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/reconcile",
    scope: "write:transactions",
    summary:
      "Deduplicate and post bank rows onto an account with transfer auto-pairing",
    tags: ["ledger", "reconcile"],
    bodySchema: CommitReconcileBodySchema,
    responseSchema: ReconcileResponseSchema,
    prepare: ({ body, withScope: runScoped }) =>
      prepareCommitReconcileFx(runScoped, body, fxOptions),
    handler: async ({ body, prepared, tx }) => {
      const result = await commitReconcileApi(tx!, body, prepared);
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/transfers",
    scope: "read:transactions",
    summary: "List visible proposed, confirmed, and rejected internal transfer pairs",
    tags: ["ledger", "transfers"],
    querySchema: ListTransfersQuerySchema,
    responseSchema: ListTransfersResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped((tx) => listTransfersApi(tx, query));
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/transfers/pair",
    scope: "write:transactions",
    summary:
      "Explicitly pair two opposite-sign same-scope transactions as a confirmed internal transfer (feeMinor in workspace base currency minor units)",
    tags: ["ledger", "transfers"],
    bodySchema: PairTransferBodySchema,
    responseSchema: TransferPairResponseSchema,
    handler: async ({ body, tx }) => {
      const transfer = await pairTransferApi(tx!, body);
      return {
        statusCode: 201,
        body: { transfer },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/transfers/:id/confirm",
    scope: "write:transactions",
    summary:
      "Approve a proposed internal, FX, or fee-bearing transfer pair (feeMinor in workspace base currency minor units)",
    tags: ["ledger", "transfers"],
    paramsSchema: TransferPairIdParamsSchema,
    bodySchema: ConfirmTransferPairBodySchema,
    responseSchema: TransferPairResponseSchema,
    handler: async ({ params, body, tx }) => {
      const transfer = await confirmTransferPairApi(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { transfer },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/transfers/:id/unpair",
    scope: "write:transactions",
    summary:
      "Unpair a confirmed transfer or reject a proposal, restoring spending and income statistics",
    tags: ["ledger", "transfers"],
    paramsSchema: TransferPairIdParamsSchema,
    bodySchema: UnpairTransferBodySchema,
    responseSchema: TransferPairResponseSchema,
    handler: async ({ params, body, tx }) => {
      const transfer = await unpairTransferApi(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { transfer },
      };
    },
  });
}
