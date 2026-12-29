import {
  AccountIdParamsSchema,
  type BalanceAdjustmentPreviewDto,
  type CreateBalanceAdjustmentBodyDto,
  CreateBalanceAdjustmentBodySchema,
  type CreateBalanceAdjustmentResponseDto,
  CreateBalanceAdjustmentResponseSchema,
  type PreviewBalanceAdjustmentBodyDto,
  PreviewBalanceAdjustmentBodySchema,
  type PreviewBalanceAdjustmentResponseDto,
  PreviewBalanceAdjustmentResponseSchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  balance,
  ConflictError,
  type Ctx,
  type Day,
  type Id,
  isUuid,
  MAX_ADJUSTMENT_REASON_LENGTH,
  type Money,
  type MoneyTx,
  NotFoundError,
  normalizeCurrency,
  post,
  type Quote,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import {
  enqueueMarketGap,
  type FixOptions,
  type FxQuote,
  fix,
  IDENTITY_FX_SOURCE,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { loadAccountDtoById } from "./accounts.js";
import {
  audit,
  type AuditDb,
  type AuditResult,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  recalculateScopeWealthFromDay,
  resolveCallerCtxFromTx,
} from "./backfill.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import { loadTransactionDtoById } from "./transactions.js";

export const ACCOUNT_BALANCE_ADJUSTMENT_AUDIT_ACTION =
  "account.balance_adjustment" as const;

const DEFAULT_ADJUSTMENT_REASON = "Balance adjustment";

export interface AdjustmentAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface RegisterAdjustmentRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

export interface AdjustBalanceOptions {
  readonly reason?: string;
  readonly expectedBeforeMinor?: bigint;
  readonly callerCtx?: Ctx;
  readonly audit?: AdjustmentAuditOptions;
  readonly recalculateWealth?: boolean;
}

export interface PreparedAdjustmentFx {
  readonly accountCurrency: SupportedCurrency;
  readonly baseCurrency: SupportedCurrency;
  readonly day: Day;
  readonly quote: FxQuote;
}

interface LockedAccountAdjustmentRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly opening_state: "known" | "unknown";
  readonly opening_balance_on: string;
  readonly archived_at: Date | string | null;
  readonly revision: string;
}

function buildIdentityQuote(
  currency: SupportedCurrency,
  day: Day,
): FxQuote {
  return {
    instrument: `${currency}/${currency}`,
    currency,
    value: { n: 1n, d: 1n },
    at: `${day}T00:00:00.000Z`,
    source: IDENTITY_FX_SOURCE,
    basis: "fixing",
    effectiveDay: day,
    tableNumber: null,
  };
}

function resolveAdjustmentAuditMetadata(
  options: RegisterAdjustmentRoutesOptions,
  request: FastifyRequest,
): AdjustmentAuditOptions {
  const uaRaw = request.headers["user-agent"];
  const ua = Array.isArray(uaRaw) ? uaRaw[0] : uaRaw;
  return {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(ua ?? null),
  };
}

async function emitAdjustmentAuditEvent(
  options: AdjustmentAuditOptions | undefined,
  params: {
    readonly actor: Id | null;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): Promise<void> {
  if (!options) return;
  if (!options.auditDb && !options.auditEnabled) return;
  try {
    await audit(
      {
        actor: params.actor,
        action: ACCOUNT_BALANCE_ADJUSTMENT_AUDIT_ACTION,
        result: params.result,
        ip: sanitizeAuditIp(options.auditIp ?? null),
        userAgent: sanitizeAuditUserAgent(options.auditUserAgent ?? null),
        at: new Date().toISOString(),
        scope: params.scope ?? null,
      },
      options.auditDb ? { db: options.auditDb } : {},
    );
  } catch {
    // Best-effort audit logging must not mask committed domain operations
  }
}

async function scheduleAdjustmentAudit(
  tx: Tx,
  options: AdjustmentAuditOptions | undefined,
  params: {
    readonly actor: Id | null;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): Promise<void> {
  if (!options) return;
  if (!options.auditDb && !options.auditEnabled) return;
  // Defer emission until AFTER `withScope()` commits and releases its pooled DB client
  // so rolled-back transactions never record false `"result": "success"` entries and
  // row/advisory locks are never held across external audit DB round-trips.
  const registered = registerAfterCommit(tx, () =>
    emitAdjustmentAuditEvent(options, params),
  );
  if (!registered) {
    await emitAdjustmentAuditEvent(options, params);
  }
}

function validateAndNormalizeReason(rawReason: string | undefined): string {
  if (rawReason === undefined) {
    return DEFAULT_ADJUSTMENT_REASON;
  }
  const trimmed = rawReason.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ADJUSTMENT_REASON_LENGTH) {
    throw new ValidationError(
      `Adjustment reason must be 1..${MAX_ADJUSTMENT_REASON_LENGTH} characters`,
      { code: "ADJUSTMENT_REASON_REQUIRED" },
    );
  }
  assertNoCardSecretsInText(trimmed, "reason");
  return trimmed;
}

/**
 * Pure read preview of a balance adjustment on `accountId` as of `day`
 * without mutating any ledger or valuation tables.
 */
export async function previewBalanceAdjustment(
  tx: Tx,
  accountId: Id,
  input: PreviewBalanceAdjustmentBodyDto,
): Promise<BalanceAdjustmentPreviewDto> {
  if (!isUuid(accountId)) {
    throw new ValidationError("Invalid accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  const day = assertIsoDay(input.day);
  const deltaMinor = assertPgBigInt(BigInt(input.deltaMinor), "deltaMinor");
  if (deltaMinor === 0n) {
    throw new ValidationError("Balance adjustment delta must be non-zero", {
      code: "ZERO_ADJUSTMENT_DELTA",
    });
  }
  const currency = normalizeCurrency(input.currency);
  if (input.reason !== undefined) {
    validateAndNormalizeReason(input.reason);
  }

  const accRes = await tx.client.query<LockedAccountAdjustmentRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       currency,
       opening_state,
       opening_balance_on::text AS opening_balance_on,
       archived_at,
       revision::text AS revision
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1`,
    [accountId],
  );
  const acc = accRes.rows[0];
  if (!acc) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (acc.archived_at !== null) {
    throw new ConflictError("Cannot adjust balance on an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }

  const accountCurrency = normalizeCurrency(acc.currency);
  if (accountCurrency !== currency) {
    throw new ValidationError(
      `Adjustment currency (${currency}) does not match account currency (${accountCurrency})`,
      {
        code: "CURRENCY_MISMATCH",
        details: {
          accountCurrency,
          adjustmentCurrency: currency,
        },
      },
    );
  }

  if (acc.opening_state === "unknown") {
    throw new ValidationError(
      "Cannot adjust balance on an account with an unknown opening balance; set the opening balance first",
      { code: "UNKNOWN_OPENING_BALANCE" },
    );
  }

  const openingOn = assertIsoDay(String(acc.opening_balance_on).slice(0, 10));
  if (day < openingOn) {
    throw new ValidationError(
      `Adjustment date (${day}) cannot precede the account opening balance date (${openingOn})`,
      {
        code: "ADJUSTMENT_BEFORE_OPENING",
        details: { day, openingBalanceOn: openingOn },
      },
    );
  }

  const beforeMoney = await balance(tx, acc.id, day);
  const afterMinor = assertPgBigInt(
    beforeMoney.minor + deltaMinor,
    "afterMinor",
  );

  return {
    accountId: acc.id,
    accountRevision: BigInt(acc.revision).toString(10),
    day,
    currency: accountCurrency,
    beforeMinor: beforeMoney.minor.toString(10),
    deltaMinor: deltaMinor.toString(10),
    afterMinor: afterMinor.toString(10),
  };
}

/**
 * M3v2-06 domain contract:
 * `adjustBalance(tx, accountId, day, delta, fx, revision, options?) -> Promise<Id>`
 *
 * Posts a dedicated `posting_kind = 'balance_adjustment'` transaction via `post()`
 * strictly on the server path, bumps `accounts.revision`, and recalculates any
 * active published M3 wealth history from `day` forward.
 */
export async function adjustBalance(
  tx: Tx,
  accountId: Id,
  day: Day,
  delta: Money,
  fx: Quote,
  revision: bigint,
  options: AdjustBalanceOptions = {},
): Promise<Id> {
  if (!isUuid(accountId)) {
    throw new ValidationError("Invalid accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  const isoDay = assertIsoDay(day);
  if (!delta || typeof delta !== "object") {
    throw new ValidationError("Adjustment delta Money is required", {
      code: "INVALID_ADJUSTMENT_DELTA",
    });
  }
  const deltaMinor = assertPgBigInt(delta.minor, "delta.minor");
  if (deltaMinor === 0n) {
    throw new ValidationError("Balance adjustment delta must be non-zero", {
      code: "ZERO_ADJUSTMENT_DELTA",
    });
  }
  const deltaCurrency = normalizeCurrency(delta.currency);
  if (typeof revision !== "bigint" || revision < 1n) {
    throw new ValidationError("Account revision must be a positive bigint", {
      code: "INVALID_REVISION",
    });
  }
  const reason = validateAndNormalizeReason(options.reason);

  // Follow strict global lock hierarchy: reconcile:<accountId> -> accounts FOR UPDATE -> post()
  await tx.client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:reconcile:' || $1::text, 0)
     )`,
    [accountId.toLowerCase()],
  );

  const accRes = await tx.client.query<LockedAccountAdjustmentRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       currency,
       opening_state,
       opening_balance_on::text AS opening_balance_on,
       archived_at,
       revision::text AS revision
     FROM public.accounts
     WHERE id = $1::uuid
     FOR UPDATE`,
    [accountId],
  );
  const acc = accRes.rows[0];
  if (!acc) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (acc.archived_at !== null) {
    throw new ConflictError("Cannot adjust balance on an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }

  const accountCurrency = normalizeCurrency(acc.currency);
  if (accountCurrency !== deltaCurrency) {
    throw new ValidationError(
      `Adjustment currency (${deltaCurrency}) does not match account currency (${accountCurrency})`,
      {
        code: "CURRENCY_MISMATCH",
        details: {
          accountCurrency,
          adjustmentCurrency: deltaCurrency,
        },
      },
    );
  }

  if (acc.opening_state === "unknown") {
    throw new ValidationError(
      "Cannot adjust balance on an account with an unknown opening balance; set the opening balance first",
      { code: "UNKNOWN_OPENING_BALANCE" },
    );
  }

  const openingOn = assertIsoDay(String(acc.opening_balance_on).slice(0, 10));
  if (isoDay < openingOn) {
    throw new ValidationError(
      `Adjustment date (${isoDay}) cannot precede the account opening balance date (${openingOn})`,
      {
        code: "ADJUSTMENT_BEFORE_OPENING",
        details: { day: isoDay, openingBalanceOn: openingOn },
      },
    );
  }

  const currentRevision = BigInt(acc.revision);
  if (currentRevision !== revision) {
    throw new ConflictError(
      "Account was modified concurrently; refresh preview before applying balance adjustment",
      {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: revision.toString(10),
          currentRevision: acc.revision,
        },
      },
    );
  }

  if (options.expectedBeforeMinor !== undefined) {
    const expectedBeforeMinor = assertPgBigInt(
      options.expectedBeforeMinor,
      "expectedBeforeMinor",
    );
    const liveBeforeMoney = await balance(tx, acc.id, isoDay);
    if (liveBeforeMoney.minor !== expectedBeforeMinor) {
      throw new ConflictError(
        "Account balance changed concurrently since preview; refresh preview before applying balance adjustment",
        {
          code: "BALANCE_DRIFT_CONFLICT",
          details: {
            expectedBeforeMinor: expectedBeforeMinor.toString(10),
            actualBeforeMinor: liveBeforeMoney.minor.toString(10),
          },
        },
      );
    }
  }

  // Post strictly via server-side dedicated path: no category, no paymentMethod, no sourceId, no auto-rules
  const txId = await post(
    tx,
    acc.id,
    {
      sourceId: null,
      booked: isoDay,
      occurred: null,
      amount: { minor: deltaMinor, currency: accountCurrency },
      payee: "",
      title: "",
    },
    fx,
    {
      source: "balance_adjustment",
      postingKind: "balance_adjustment",
      adjustmentReason: reason,
      categoryId: null,
      paymentMethodId: null,
      fingerprint: null,
      fxMode: "ledger",
      taxDeductiblePctBps: null,
      costCenter: null,
    },
  );

  await tx.client.query(
    `UPDATE public.accounts
     SET revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [acc.workspace_id, acc.scope_id, acc.id],
  );

  const accountScope: Scope = {
    workspace_id: acc.workspace_id,
    scope_id: acc.scope_id,
    owner_user_id: acc.owner_user_id,
    visibility: acc.visibility,
  };

  if (options.recalculateWealth !== false) {
    const callerCtx = await resolveCallerCtxFromTx(tx, options.callerCtx);
    if (callerCtx) {
      await recalculateScopeWealthFromDay(tx, callerCtx, accountScope, isoDay);
    }
  }

  if (options.audit) {
    const callerCtx = await resolveCallerCtxFromTx(tx, options.callerCtx);
    await scheduleAdjustmentAudit(tx, options.audit, {
      actor: callerCtx?.user_id ?? null,
      result: "success",
      scope: accountScope,
    });
  }

  return txId;
}

/**
 * Resolves FX quote outside the write transaction and validates input/account
 * preconditions before entering `POST /api/v1/accounts/:id/adjustments`.
 */
export async function prepareBalanceAdjustmentFx(
  runScoped: ScopedRunner,
  accountId: Id,
  input: CreateBalanceAdjustmentBodyDto,
  fxOptions: FixOptions = {},
): Promise<PreparedAdjustmentFx> {
  if (!input.confirm) {
    throw new ValidationError(
      "Explicit confirmation (confirm: true) is required to apply a balance adjustment",
      { code: "ADJUSTMENT_CONFIRMATION_REQUIRED" },
    );
  }
  const day = assertIsoDay(input.day);
  const deltaMinor = assertPgBigInt(BigInt(input.deltaMinor), "deltaMinor");
  if (deltaMinor === 0n) {
    throw new ValidationError("Balance adjustment delta must be non-zero", {
      code: "ZERO_ADJUSTMENT_DELTA",
    });
  }
  const inputCurrency = normalizeCurrency(input.currency);
  validateAndNormalizeReason(input.reason);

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
      opening_state: "known" | "unknown";
      opening_balance_on: string;
      archived_at: Date | string | null;
      revision: string;
    }>(
      `SELECT
         id,
         currency,
         opening_state,
         opening_balance_on::text AS opening_balance_on,
         archived_at,
         revision::text AS revision
       FROM public.accounts
       WHERE id = $1::uuid
       LIMIT 1`,
      [accountId],
    );
    const acc = accRes.rows[0];
    if (!acc) {
      throw new NotFoundError("Account not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (acc.archived_at !== null) {
      throw new ConflictError("Cannot adjust balance on an archived account", {
        code: "ACCOUNT_ARCHIVED",
      });
    }
    const accountCurrency = normalizeCurrency(acc.currency);
    if (accountCurrency !== inputCurrency) {
      throw new ValidationError(
        `Adjustment currency (${inputCurrency}) does not match account currency (${accountCurrency})`,
        {
          code: "CURRENCY_MISMATCH",
          details: {
            accountCurrency,
            adjustmentCurrency: inputCurrency,
          },
        },
      );
    }
    if (acc.opening_state === "unknown") {
      throw new ValidationError(
        "Cannot adjust balance on an account with an unknown opening balance; set the opening balance first",
        { code: "UNKNOWN_OPENING_BALANCE" },
      );
    }
    const openingOn = assertIsoDay(String(acc.opening_balance_on).slice(0, 10));
    if (day < openingOn) {
      throw new ValidationError(
        `Adjustment date (${day}) cannot precede the account opening balance date (${openingOn})`,
        {
          code: "ADJUSTMENT_BEFORE_OPENING",
          details: { day, openingBalanceOn: openingOn },
        },
      );
    }
    if (BigInt(acc.revision) !== BigInt(input.revision)) {
      throw new ConflictError(
        "Account was modified concurrently; refresh preview before applying balance adjustment",
        {
          code: "REVISION_CONFLICT",
          details: {
            expectedRevision: input.revision,
            currentRevision: acc.revision,
          },
        },
      );
    }
    if (input.expectedBeforeMinor !== undefined) {
      const expectedBeforeMinor = assertPgBigInt(
        BigInt(input.expectedBeforeMinor),
        "expectedBeforeMinor",
      );
      const liveBeforeMoney = await balance(rtx, acc.id, day);
      if (liveBeforeMoney.minor !== expectedBeforeMinor) {
        throw new ConflictError(
          "Account balance changed concurrently since preview; refresh preview before applying balance adjustment",
          {
            code: "BALANCE_DRIFT_CONFLICT",
            details: {
              expectedBeforeMinor: expectedBeforeMinor.toString(10),
              actualBeforeMinor: liveBeforeMoney.minor.toString(10),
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

  if (preRead.accountCurrency === preRead.baseCurrency) {
    return {
      accountCurrency: preRead.accountCurrency,
      baseCurrency: preRead.baseCurrency,
      day,
      quote: buildIdentityQuote(preRead.accountCurrency, day),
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

  return {
    accountCurrency: preRead.accountCurrency,
    baseCurrency: preRead.baseCurrency,
    day,
    quote,
  };
}

export async function createBalanceAdjustmentApi(
  tx: Tx,
  ctx: Ctx,
  accountId: Id,
  input: CreateBalanceAdjustmentBodyDto,
  preparedFx?: PreparedAdjustmentFx,
  auditOptions?: AdjustmentAuditOptions,
): Promise<CreateBalanceAdjustmentResponseDto> {
  if (!input.confirm) {
    throw new ValidationError(
      "Explicit confirmation (confirm: true) is required to apply a balance adjustment",
      { code: "ADJUSTMENT_CONFIRMATION_REQUIRED" },
    );
  }
  const day = assertIsoDay(input.day);
  const deltaMinor = assertPgBigInt(BigInt(input.deltaMinor), "deltaMinor");
  if (deltaMinor === 0n) {
    throw new ValidationError("Balance adjustment delta must be non-zero", {
      code: "ZERO_ADJUSTMENT_DELTA",
    });
  }
  const currency = normalizeCurrency(input.currency);
  const reason = validateAndNormalizeReason(input.reason);

  const wsRes = await tx.client.query<{ base_currency: string }>(
    `SELECT base_currency
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const baseCurrency = normalizeCurrency(wsRes.rows[0]?.base_currency ?? currency);

  let quote: Quote;
  if (preparedFx !== undefined) {
    if (
      preparedFx.accountCurrency !== currency ||
      preparedFx.baseCurrency !== baseCurrency ||
      preparedFx.day !== day
    ) {
      throw new ConflictError(
        "Account or workspace currency changed concurrently; please retry",
        { code: "CURRENCY_CHANGED_CONCURRENTLY" },
      );
    }
    quote = preparedFx.quote;
  } else if (currency === baseCurrency) {
    quote = buildIdentityQuote(currency, day);
  } else {
    throw new ConflictError(
      "Foreign-currency FX quote must be prepared outside the write transaction",
      { code: "FX_PREPARE_REQUIRED" },
    );
  }

  const txId = await adjustBalance(
    tx,
    accountId,
    day,
    { minor: deltaMinor, currency },
    quote,
    BigInt(input.revision),
    {
      reason,
      ...(input.expectedBeforeMinor !== undefined
        ? {
            expectedBeforeMinor: assertPgBigInt(
              BigInt(input.expectedBeforeMinor),
              "expectedBeforeMinor",
            ),
          }
        : {}),
      callerCtx: ctx,
      ...(auditOptions ? { audit: auditOptions } : {}),
    },
  );

  const transaction = await loadTransactionDtoById(tx, txId);
  const account = await loadAccountDtoById(tx, accountId, day);
  const afterMinor = assertPgBigInt(
    BigInt(account.balanceMinor ?? "0"),
    "afterMinor",
  );
  const beforeMinor = assertPgBigInt(afterMinor - deltaMinor, "beforeMinor");

  return {
    preview: {
      accountId: account.id,
      accountRevision: account.revision,
      day,
      currency: account.currency,
      beforeMinor: beforeMinor.toString(10),
      deltaMinor: deltaMinor.toString(10),
      afterMinor: afterMinor.toString(10),
    },
    transaction,
    account,
  };
}

export function registerAdjustmentRoutes(
  app: FastifyInstance,
  options: RegisterAdjustmentRoutesOptions = {},
): void {
  registerV1Route(app, {
    method: "POST",
    path: "/accounts/:id/adjustments/preview",
    scope: "read:accounts",
    idempotent: false,
    summary:
      "Preview before/after balance impact of an accounting balance adjustment without modifying the ledger",
    tags: ["ledger", "accounts"],
    paramsSchema: AccountIdParamsSchema,
    bodySchema: PreviewBalanceAdjustmentBodySchema,
    responseSchema: PreviewBalanceAdjustmentResponseSchema,
    handler: async ({ params, body, withScope: runScoped }) => {
      const preview = await runScoped((tx) =>
        previewBalanceAdjustment(tx, params.id, body),
      );
      return {
        statusCode: 200,
        body: { preview } satisfies PreviewBalanceAdjustmentResponseDto,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/accounts/:id/adjustments",
    scope: "write:transactions",
    summary:
      "Commit a versioned, confirmed accounting balance adjustment isolated from income, consumption, cashflow, budgets, and TWR/XIRR returns",
    tags: ["ledger", "accounts"],
    paramsSchema: AccountIdParamsSchema,
    bodySchema: CreateBalanceAdjustmentBodySchema,
    responseSchema: CreateBalanceAdjustmentResponseSchema,
    prepare: ({ params, body, withScope: runScoped }) =>
      prepareBalanceAdjustmentFx(runScoped, params.id, body, options.fxOptions),
    handler: async ({ request, ctx, params, body, prepared, tx }) => {
      const auditMeta = resolveAdjustmentAuditMetadata(options, request);
      const result = await createBalanceAdjustmentApi(
        tx!,
        ctx,
        params.id,
        body,
        prepared,
        auditMeta,
      );
      return {
        statusCode: 201,
        body: result,
      };
    },
  });
}
