import {
  type ClaimBalanceDto,
  type ClaimValuationDto,
  type CreatePersonalLoanSettlementsResponseDto,
  type PersonalSettlementDto,
  type SharePersonalLoanBodyDto,
  type SharePersonalLoanResponseDto,
  type UpsertClaimValuationBodyDto,
  type UpsertClaimValuationResponseDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  type ClaimBalance,
  ConflictError,
  convertMoney,
  type Ctx,
  type Day,
  enabled,
  ForbiddenError,
  type Id,
  isPersonalSettlementKind,
  isPersonalSettlementSurplusAction,
  isUuid,
  type MoneyTx,
  normalizeCurrency,
  NotFoundError,
  type PersonalLoanKind,
  type PersonalSettlementKind,
  type PersonalSettlementSurplusAction,
  post,
  type Quote,
  reducePositiveRatio,
  type Scope,
  type Settlement,
  type SupportedCurrency,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import {
  enqueueMarketGap,
  type FixOptions,
  fix,
  type MarketGapRecorder,
} from "@tresorium/providers";
import {
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  recalculateScopeWealthFromDays,
  resolveCallerCtxFromTx,
} from "./backfill.js";
import type { DocumentStorageBackend } from "./documents/store.js";
import {
  getSharedSettlement,
  getSharedSettlementLink,
  share,
} from "./settlements.js";
import type { KekKeyring } from "./vault.js";

export type { Settlement };

export interface PersonalLoanSettlementAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface SettleClaimsOptions extends PersonalLoanSettlementAuditOptions {
  readonly ctx?: Ctx;
  readonly cashAccountId?: Id;
  readonly cashBaseFx?: Quote;
  /** Pre-resolved base-currency FX quotes for foreign-currency write-offs, keyed by `${currency}|${day}`. */
  readonly writeOffBaseFx?: ReadonlyMap<string, Quote>;
}

export interface PrepareSettleClaimsFxParams {
  readonly entries: readonly {
    readonly day: string;
    readonly kind: PersonalSettlementKind;
    readonly claimId: string;
    readonly currency: string;
  }[];
  readonly fxOptions?: FixOptions;
  readonly withScope: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
}

/**
 * Resolves external base-currency FX fixings OUTSIDE the main write transaction
 * for any foreign-currency `write_off` entries so frozen `base_minor` is stored
 * atomically without holding DB locks across network calls.
 */
export async function prepareSettleClaimsFx(
  params: PrepareSettleClaimsFxParams,
): Promise<ReadonlyMap<string, Quote>> {
  const writeOffEntries = params.entries.filter((e) => e.kind === "write_off");
  const resolved = new Map<string, Quote>();
  if (writeOffEntries.length === 0) {
    return resolved;
  }

  const claimIds = [
    ...new Set(
      writeOffEntries
        .map((e) => e.claimId)
        .filter((id) => isUuid(id))
        .map((id) => id.toLowerCase()),
    ),
  ].sort();
  if (claimIds.length === 0) {
    return resolved;
  }

  const pre = await params.withScope(async (tx) => {
    const wsRes = await tx.client.query<{
      base_currency: string;
      country: string | null;
    }>(
      `SELECT base_currency, country
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       LIMIT 1`,
    );
    const baseCurrency = normalizeCurrency(wsRes.rows[0]?.base_currency ?? "PLN");
    const country = wsRes.rows[0]?.country ?? undefined;
    const claimRes = await tx.client.query<{ id: string; currency: string }>(
      `SELECT id, currency
       FROM public.personal_loans
       WHERE id = ANY($1::uuid[])`,
      [claimIds],
    );
    const currencyByClaimId = new Map<string, SupportedCurrency>();
    for (const r of claimRes.rows) {
      currencyByClaimId.set(r.id.toLowerCase(), normalizeCurrency(r.currency));
    }
    return { baseCurrency, country, currencyByClaimId };
  });

  const neededPairs = new Map<string, { currency: SupportedCurrency; day: Day }>();
  for (const e of writeOffEntries) {
    if (!isUuid(e.claimId)) continue;
    const claimCcy = pre.currencyByClaimId.get(e.claimId.toLowerCase());
    if (!claimCcy || claimCcy === pre.baseCurrency) continue;
    let day: Day;
    try {
      day = assertIsoDay(e.day);
    } catch {
      continue;
    }
    neededPairs.set(`${claimCcy}|${day}`, { currency: claimCcy, day });
  }

  if (neededPairs.size === 0) {
    return resolved;
  }

  const shortScopedDb: MoneyTx = {
    query: (sql, queryParams) =>
      params.withScope((rtx) => rtx.client.query(sql, queryParams as unknown[])),
  };
  const fxOptions: FixOptions = params.fxOptions ?? {};
  const durableGapRecorder: MarketGapRecorder = async (gap) => {
    await params.withScope((gtx) => enqueueMarketGap(gtx, gap));
  };

  for (const [key, pair] of [...neededPairs.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    try {
      const quote = await fix(pair.day, pair.currency, pre.baseCurrency, "ledger", {
        ...(pre.country ? { country: pre.country } : {}),
        ...fxOptions,
        db: fxOptions.db ?? shortScopedDb,
        gapRecorder: fxOptions.gapRecorder ?? durableGapRecorder,
      });
      resolved.set(key, quote);
    } catch {
      // Allow settleClaimsDetailed to check scoped fx_snapshots or emit structured 422 MISSING_BASE_FX
    }
  }

  return resolved;
}

export interface SharePersonalLoanOptions
  extends PersonalLoanSettlementAuditOptions {
  readonly keyring?: KekKeyring;
  readonly storage?: DocumentStorageBackend;
  readonly bufferDir?: string;
}

export interface SettleClaimsDetailedResult {
  readonly settlements: PersonalSettlementDto[];
  readonly balances: ClaimBalance[];
  readonly createdCashTransactionId: Id | null;
  readonly createdSurplusClaimIds: Id[];
}

interface LockedClaimRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly party_id: Id;
  readonly kind: PersonalLoanKind;
  readonly principal_minor: string;
  readonly currency: string;
  readonly occurred_on: string;
  readonly due_on: string | null;
  readonly transaction_id: Id | null;
}

interface LockedTransactionRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly booked_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly status: string;
  readonly voided_at: Date | string | null;
  readonly posting_kind: string;
}

interface PersonalSettlementDbRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly claim_id: Id;
  readonly counter_claim_id: Id | null;
  readonly kind: PersonalSettlementKind;
  readonly settled_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly settled_claim_minor: string;
  readonly base_minor: string | null;
  readonly fx_snapshot_id: Id | null;
  readonly fx_n: string | null;
  readonly fx_d: string | null;
  readonly fx_source: string | null;
  readonly fx_as_of: string | null;
  readonly transaction_id: Id | null;
  readonly category_id: Id | null;
  readonly surplus_action: PersonalSettlementSurplusAction | null;
  readonly note: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface ClaimValuationDbRow {
  readonly id: Id;
  readonly workspace_id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly claim_id: Id;
  readonly as_of: string;
  readonly recoverable_minor: string;
  readonly note: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return assertIsoDay(value.toISOString().slice(0, 10));
  return assertIsoDay(String(value).slice(0, 10));
}

function scheduleAudit(
  tx: Tx,
  options: PersonalLoanSettlementAuditOptions,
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

export function mapPersonalSettlementDto(
  row: PersonalSettlementDbRow,
): PersonalSettlementDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    claimId: row.claim_id,
    counterClaimId: row.counter_claim_id,
    kind: row.kind,
    settledOn: assertIsoDay(String(row.settled_on).slice(0, 10)),
    amountMinor: BigInt(row.amount_minor).toString(10),
    currency: normalizeCurrency(row.currency),
    settledClaimMinor: BigInt(row.settled_claim_minor).toString(10),
    baseMinor: row.base_minor !== null ? BigInt(row.base_minor).toString(10) : null,
    fxSnapshotId: row.fx_snapshot_id,
    fxN: row.fx_n !== null ? BigInt(row.fx_n).toString(10) : null,
    fxD: row.fx_d !== null ? BigInt(row.fx_d).toString(10) : null,
    fxSource: row.fx_source,
    fxAsOf: toIsoDayOrNull(row.fx_as_of),
    transactionId: row.transaction_id,
    categoryId: row.category_id,
    surplusAction: row.surplus_action,
    note: row.note,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(10),
  };
}

export function mapClaimValuationDto(
  row: ClaimValuationDbRow,
): ClaimValuationDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    claimId: row.claim_id,
    asOf: assertIsoDay(String(row.as_of).slice(0, 10)),
    recoverableMinor: BigInt(row.recoverable_minor).toString(10),
    note: row.note,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapClaimBalanceDto(balance: ClaimBalance): ClaimBalanceDto {
  return {
    id: balance.id,
    open: {
      minor: balance.open.minor.toString(10),
      currency: balance.open.currency,
    },
    recoverable: {
      minor: balance.recoverable.minor.toString(10),
      currency: balance.recoverable.currency,
    },
  };
}

function normalizeFxSnapshotBasis(
  basis: Quote["basis"],
): "raw" | "adjusted" | "fixing" {
  if (basis === "raw" || basis === "adjusted" || basis === "fixing") {
    return basis;
  }
  return "fixing";
}

async function resolveBaseCurrencyQuoteForCash(
  tx: Tx,
  scope: Scope,
  fromCurrency: SupportedCurrency,
  baseCurrency: SupportedCurrency,
  day: Day,
  explicitQuote?: Quote | null,
): Promise<Quote> {
  if (fromCurrency === baseCurrency) {
    return {
      instrument: `${baseCurrency}/${baseCurrency}`,
      currency: baseCurrency,
      value: { n: 1n, d: 1n },
      at: `${day}T12:00:00.000Z`,
      source: "identity",
      basis: "fixing",
    };
  }
  if (
    explicitQuote &&
    normalizeCurrency(explicitQuote.currency) === baseCurrency
  ) {
    return explicitQuote;
  }

  // Look up latest cached FX rate in market_quotes or fx_snapshots <= day
  const mqRes = await tx.client.query<{
    source: string;
    basis: string;
    value_n: string;
    value_d: string;
    quoted_at: Date | string;
  }>(
    `SELECT source, basis, value_n::text AS value_n, value_d::text AS value_d, quoted_at
     FROM public.market_quotes
     WHERE interval = '1day'
       AND is_current = true
       AND effective_day <= $1::date
       AND upper(instrument) IN ($2::text, $3::text)
       AND currency = $4::text
     ORDER BY effective_day DESC, (basis = 'fixing') DESC, revision DESC, quoted_at DESC
     LIMIT 1`,
    [day, fromCurrency, `${fromCurrency}/${baseCurrency}`, baseCurrency],
  );
  if (mqRes.rows[0]) {
    const r = mqRes.rows[0];
    return {
      instrument: `${fromCurrency}/${baseCurrency}`,
      currency: baseCurrency,
      value: reducePositiveRatio(BigInt(r.value_n), BigInt(r.value_d)),
      at: toIsoInstant(r.quoted_at),
      source: r.source,
      basis: normalizeFxSnapshotBasis(r.basis as Quote["basis"]),
    };
  }

  const snapRes = await tx.client.query<{
    source: string;
    basis: string;
    rate_n: string;
    rate_d: string;
    quoted_at: Date | string;
  }>(
    `SELECT source, basis, rate_n::text AS rate_n, rate_d::text AS rate_d, quoted_at
     FROM public.fx_snapshots
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND effective_day <= $3::date
       AND from_currency = $4::text
       AND to_currency = $5::text
     ORDER BY effective_day DESC, quoted_at DESC, id DESC
     LIMIT 1`,
    [scope.workspace_id, scope.scope_id, day, fromCurrency, baseCurrency],
  );
  if (snapRes.rows[0]) {
    const r = snapRes.rows[0];
    return {
      instrument: `${fromCurrency}/${baseCurrency}`,
      currency: baseCurrency,
      value: reducePositiveRatio(BigInt(r.rate_n), BigInt(r.rate_d)),
      at: toIsoInstant(r.quoted_at),
      source: r.source,
      basis: normalizeFxSnapshotBasis(r.basis as Quote["basis"]),
    };
  }

  throw new ValidationError(
    `No FX quote available to convert cash settlement currency ${fromCurrency} to workspace base currency ${baseCurrency} on ${day}`,
    { code: "MISSING_FX" },
  );
}

interface NormalizedEntry {
  readonly day: Day;
  readonly kind: PersonalSettlementKind;
  readonly claimId: Id;
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly transactionId: Id | null;
  readonly counterClaimId: Id | null;
  readonly fx: Quote | null;
  readonly cashAccountId: Id | null;
  readonly categoryId: Id | null;
  readonly surplusDecision: { readonly action: PersonalSettlementSurplusAction } | null;
  readonly note: string | null;
}

function validateAndNormalizeEntries(
  entries: readonly Settlement[],
): NormalizedEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ValidationError("At least one settlement entry is required", {
      code: "EMPTY_SETTLEMENTS",
    });
  }
  if (entries.length > 100) {
    throw new ValidationError(
      "At most 100 settlement entries may be submitted in a single batch",
      { code: "TOO_MANY_SETTLEMENTS" },
    );
  }

  return entries.map((entry, idx) => {
    if (!entry || typeof entry !== "object") {
      throw new ValidationError(`Settlement entry[${idx}] must be an object`, {
        code: "INVALID_SETTLEMENT",
      });
    }
    const day = assertIsoDay(entry.day);
    if (!isPersonalSettlementKind(entry.kind)) {
      throw new ValidationError(
        `Settlement entry[${idx}] has invalid kind "${String(entry.kind)}"`,
        { code: "INVALID_SETTLEMENT_KIND" },
      );
    }
    if (!isUuid(entry.claimId)) {
      throw new ValidationError(
        `Settlement entry[${idx}].claimId must be a valid UUID`,
        { code: "INVALID_UUID" },
      );
    }
    const claimId = entry.claimId.toLowerCase();
    if (!entry.amount || typeof entry.amount !== "object") {
      throw new ValidationError(
        `Settlement entry[${idx}].amount is required`,
        { code: "INVALID_MONEY" },
      );
    }
    const amountMinor = assertPgBigInt(
      entry.amount.minor,
      `entry[${idx}].amount.minor`,
    );
    if (amountMinor <= 0n) {
      throw new ValidationError(
        `Settlement entry[${idx}].amount.minor must be strictly positive`,
        { code: "INVALID_SETTLEMENT_AMOUNT" },
      );
    }
    const currency = normalizeCurrency(entry.amount.currency);

    const rawTransactionId = entry.transactionId ?? null;
    if (rawTransactionId !== null && !isUuid(rawTransactionId)) {
      throw new ValidationError(
        `Settlement entry[${idx}].transactionId must be a valid UUID`,
        { code: "INVALID_UUID" },
      );
    }
    const transactionId =
      rawTransactionId !== null ? rawTransactionId.toLowerCase() : null;
    const rawCounterClaimId = entry.counterClaimId ?? null;
    if (rawCounterClaimId !== null && !isUuid(rawCounterClaimId)) {
      throw new ValidationError(
        `Settlement entry[${idx}].counterClaimId must be a valid UUID`,
        { code: "INVALID_UUID" },
      );
    }
    const counterClaimId =
      rawCounterClaimId !== null ? rawCounterClaimId.toLowerCase() : null;
    const rawCashAccountId = entry.cashAccountId ?? null;
    if (rawCashAccountId !== null && !isUuid(rawCashAccountId)) {
      throw new ValidationError(
        `Settlement entry[${idx}].cashAccountId must be a valid UUID`,
        { code: "INVALID_UUID" },
      );
    }
    const cashAccountId =
      rawCashAccountId !== null ? rawCashAccountId.toLowerCase() : null;
    const rawCategoryId = entry.categoryId ?? null;
    if (rawCategoryId !== null && !isUuid(rawCategoryId)) {
      throw new ValidationError(
        `Settlement entry[${idx}].categoryId must be a valid UUID`,
        { code: "INVALID_UUID" },
      );
    }
    const categoryId =
      rawCategoryId !== null ? rawCategoryId.toLowerCase() : null;

    let surplusDecision: {
      readonly action: PersonalSettlementSurplusAction;
    } | null = null;
    if (entry.surplusDecision !== undefined && entry.surplusDecision !== null) {
      if (!isPersonalSettlementSurplusAction(entry.surplusDecision.action)) {
        throw new ValidationError(
          `Settlement entry[${idx}].surplusDecision.action is invalid`,
          { code: "INVALID_SURPLUS_DECISION" },
        );
      }
      surplusDecision = { action: entry.surplusDecision.action };
    }

    const note =
      entry.note !== undefined &&
      entry.note !== null &&
      entry.note.trim().length > 0
        ? entry.note.trim()
        : null;
    if (note !== null) {
      if (note.length > 500) {
        throw new ValidationError(
          `Settlement entry[${idx}].note exceeds 500 characters`,
          { code: "INVALID_NOTE" },
        );
      }
      assertNoCardSecretsInText(note, "note");
    }

    if (entry.kind === "bank") {
      if (!transactionId) {
        throw new ValidationError(
          `Settlement entry[${idx}] (bank) requires transactionId`,
          { code: "TRANSACTION_REQUIRED" },
        );
      }
      if (counterClaimId !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (bank) must not set counterClaimId`,
          { code: "COUNTER_CLAIM_FORBIDDEN" },
        );
      }
      if (categoryId !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (bank) must not set categoryId`,
          { code: "CATEGORY_FORBIDDEN" },
        );
      }
    } else if (entry.kind === "cash") {
      if (counterClaimId !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (cash) must not set counterClaimId`,
          { code: "COUNTER_CLAIM_FORBIDDEN" },
        );
      }
      if (categoryId !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (cash) must not set categoryId`,
          { code: "CATEGORY_FORBIDDEN" },
        );
      }
    } else if (entry.kind === "offset") {
      if (!counterClaimId) {
        throw new ValidationError(
          `Settlement entry[${idx}] (offset) requires counterClaimId`,
          { code: "COUNTER_CLAIM_REQUIRED" },
        );
      }
      if (counterClaimId === claimId) {
        throw new ValidationError(
          `Settlement entry[${idx}] (offset) counterClaimId must differ from claimId`,
          { code: "SELF_OFFSET_FORBIDDEN" },
        );
      }
      if (transactionId !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (offset) must not set transactionId`,
          { code: "TRANSACTION_FORBIDDEN" },
        );
      }
      if (categoryId !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (offset) must not set categoryId`,
          { code: "CATEGORY_FORBIDDEN" },
        );
      }
      if (surplusDecision !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (offset) must not set surplusDecision`,
          { code: "SURPLUS_DECISION_FORBIDDEN" },
        );
      }
    } else {
      // write_off
      if (transactionId !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (write_off) must not set transactionId`,
          { code: "TRANSACTION_FORBIDDEN" },
        );
      }
      if (counterClaimId !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (write_off) must not set counterClaimId`,
          { code: "COUNTER_CLAIM_FORBIDDEN" },
        );
      }
      if (entry.fx !== null && entry.fx !== undefined) {
        throw new ValidationError(
          `Settlement entry[${idx}] (write_off) must not set fx`,
          { code: "FX_FORBIDDEN" },
        );
      }
      if (surplusDecision !== null) {
        throw new ValidationError(
          `Settlement entry[${idx}] (write_off) must not set surplusDecision`,
          { code: "SURPLUS_DECISION_FORBIDDEN" },
        );
      }
    }

    return {
      day,
      kind: entry.kind,
      claimId,
      amountMinor,
      currency,
      transactionId,
      counterClaimId,
      fx: entry.fx ?? null,
      cashAccountId,
      categoryId,
      surplusDecision,
      note,
    };
  });
}

function buildDirtyDaysByScope(
  scopesById: ReadonlyMap<Id, Scope>,
  entries: readonly { readonly scopeId: Id; readonly day: Day }[],
): Array<{ readonly scope: Scope; readonly days: Day[] }> {
  const byScope = new Map<Id, Set<Day>>();
  for (const e of entries) {
    let set = byScope.get(e.scopeId);
    if (!set) {
      set = new Set();
      byScope.set(e.scopeId, set);
    }
    set.add(e.day);
  }
  const out: Array<{ readonly scope: Scope; readonly days: Day[] }> = [];
  for (const [scopeId, set] of [...byScope.entries()].sort(([a], [b]) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  )) {
    const scope = scopesById.get(scopeId);
    if (!scope) continue;
    out.push({ scope, days: [...set].sort() });
  }
  return out;
}

/**
 * Full-detail settlement engine implementing M3v2-24:
 * - Deterministic ascending UUID locking across all involved `personal_loans` and `transactions`
 * - Bank & cash repayments (one transfer may settle multiple claims; cash posts ONE cash ledger tx)
 * - Mutual offsets without bank cashflow (opposing receivable & payable)
 * - Dated write-offs with zero cashflow (economic cost on `settled_on`)
 * - Cross-currency settlement via exact rational `convertMoney` (zero floats)
 * - Strict 409 `OVERPAYMENT_REQUIRES_DECISION` on even 1-grosz overpayment without explicit decision
 * - Explicit surplus decision (`separate` leaves excess on tx; `return` books reverse claim for exact surplus)
 */
export async function settleClaimsDetailed(
  tx: Tx,
  entries: readonly Settlement[],
  options: SettleClaimsOptions = {},
): Promise<SettleClaimsDetailedResult> {
  const callerCtx = await resolveCallerCtxFromTx(tx, options.ctx);
  if (!callerCtx) {
    throw new ForbiddenError("Invalid active workspace scope context", {
      code: "FORBIDDEN_SCOPE_CONTEXT",
    });
  }
  if (callerCtx.role !== "owner" && callerCtx.role !== "member") {
    throw new ForbiddenError(
      "Viewer role cannot record personal loan settlements",
      { code: "FORBIDDEN_ROLE" },
    );
  }

  const normalized = validateAndNormalizeEntries(entries);

  let defaultCashAccountId: Id | null = null;
  if (options.cashAccountId !== undefined && options.cashAccountId !== null) {
    if (!isUuid(options.cashAccountId)) {
      throw new ValidationError("options.cashAccountId must be a valid UUID", {
        code: "INVALID_UUID",
      });
    }
    defaultCashAccountId = options.cashAccountId.toLowerCase();
  }

  // 1. Collect all referenced claim IDs and lock in deterministic ASC UUID order
  const affectedClaimOrder: Id[] = [];
  const affectedClaimSet = new Set<Id>();
  const addAffectedClaim = (id: Id) => {
    if (!affectedClaimSet.has(id)) {
      affectedClaimSet.add(id);
      affectedClaimOrder.push(id);
    }
  };

  for (const e of normalized) {
    addAffectedClaim(e.claimId);
    if (e.counterClaimId !== null) {
      addAffectedClaim(e.counterClaimId);
    }
  }

  const sortedClaimIds = [...affectedClaimSet].sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  );

  const lockedClaimsRes = await tx.client.query<LockedClaimRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       party_id,
       kind,
       principal_minor::text AS principal_minor,
       currency,
       occurred_on::text AS occurred_on,
       due_on::text AS due_on,
       transaction_id
     FROM public.personal_loans
     WHERE id = ANY($1::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [sortedClaimIds],
  );

  const claimsById = new Map<Id, LockedClaimRow>();
  const scopesById = new Map<Id, Scope>();
  for (const row of lockedClaimsRes.rows) {
    claimsById.set(row.id, row);
    if (!scopesById.has(row.scope_id)) {
      scopesById.set(row.scope_id, {
        workspace_id: row.workspace_id,
        scope_id: row.scope_id,
        owner_user_id: row.owner_user_id,
        visibility: row.visibility,
      });
    }
  }

  for (const claimId of sortedClaimIds) {
    if (!claimsById.has(claimId)) {
      throw new NotFoundError("Personal loan claim not found in active scope", {
        code: "PERSONAL_LOAN_NOT_FOUND",
      });
    }
  }

  // 2. Lock all referenced existing transactions in deterministic ASC UUID order
  const txIdSet = new Set<Id>();
  for (const e of normalized) {
    if (e.transactionId !== null) {
      txIdSet.add(e.transactionId);
    }
  }
  const sortedTxIds = [...txIdSet].sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  );

  const txsById = new Map<
    Id,
    {
      readonly id: Id;
      readonly workspaceId: Id;
      readonly scopeId: Id;
      readonly bookedOn: Day;
      readonly currency: SupportedCurrency;
      readonly amountMinor: bigint;
    }
  >();

  if (sortedTxIds.length > 0) {
    const lockedTxRes = await tx.client.query<LockedTransactionRow>(
      `SELECT
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         booked_on::text AS booked_on,
         amount_minor::text AS amount_minor,
         currency,
         status,
         voided_at,
         posting_kind
       FROM public.transactions
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [sortedTxIds],
    );

    for (const row of lockedTxRes.rows) {
      if (row.status !== "posted" || row.voided_at !== null) {
        throw new ConflictError(
          "Cannot settle personal loan against a voided or unposted transaction",
          { code: "TRANSACTION_VOIDED" },
        );
      }
      if (row.posting_kind === "balance_adjustment") {
        throw new ValidationError(
          "Cannot settle personal loan against a balance_adjustment transaction",
          { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
        );
      }
      txsById.set(row.id, {
        id: row.id,
        workspaceId: row.workspace_id,
        scopeId: row.scope_id,
        bookedOn: assertIsoDay(String(row.booked_on).slice(0, 10)),
        currency: normalizeCurrency(row.currency),
        amountMinor: assertPgBigInt(
          BigInt(row.amount_minor),
          "transaction.amount_minor",
        ),
      });
    }

    for (const txId of sortedTxIds) {
      if (!txsById.has(txId)) {
        throw new NotFoundError("Transaction not found in active scope", {
          code: "TRANSACTION_NOT_FOUND",
        });
      }
    }
  }

  // 3. Load current settled amounts across all locked claims (BOTH claim_id AND counter_claim_id!)
  const settledRes = await tx.client.query<{
    claim_ref: Id;
    settled_minor: string;
  }>(
    `SELECT claim_ref, COALESCE(SUM(settled_minor), 0)::text AS settled_minor
     FROM (
       SELECT claim_id AS claim_ref, settled_claim_minor::numeric(78, 0) AS settled_minor
       FROM public.personal_settlements
       WHERE claim_id = ANY($1::uuid[])
       UNION ALL
       SELECT counter_claim_id AS claim_ref, amount_minor::numeric(78, 0) AS settled_minor
       FROM public.personal_settlements
       WHERE counter_claim_id = ANY($1::uuid[])
     ) AS u
     GROUP BY claim_ref`,
    [sortedClaimIds],
  );

  const openByClaimId = new Map<Id, bigint>();
  const settledLookup = new Map<Id, bigint>();
  for (const r of settledRes.rows) {
    settledLookup.set(r.claim_ref, BigInt(r.settled_minor));
  }
  for (const claim of claimsById.values()) {
    const principal = assertPgBigInt(
      BigInt(claim.principal_minor),
      "claim.principal_minor",
    );
    const settled = settledLookup.get(claim.id) ?? 0n;
    openByClaimId.set(claim.id, principal > settled ? principal - settled : 0n);
  }

  // 4. Load current remaining capacity on locked transactions
  const txRemainingAvailById = new Map<Id, bigint>();
  if (sortedTxIds.length > 0) {
    const txSettRes = await tx.client.query<{
      transaction_id: Id;
      used_minor: string;
    }>(
      `SELECT transaction_id, COALESCE(SUM(amount_minor::numeric(78, 0)), 0)::text AS used_minor
       FROM public.personal_settlements
       WHERE transaction_id = ANY($1::uuid[])
       GROUP BY transaction_id`,
      [sortedTxIds],
    );
    const txLoanRes = await tx.client.query<{
      transaction_id: Id;
      used_minor: string;
    }>(
      `SELECT transaction_id, COALESCE(SUM(principal_minor::numeric(78, 0) + own_minor::numeric(78, 0)), 0)::text AS used_minor
       FROM public.personal_loans
       WHERE transaction_id = ANY($1::uuid[])
       GROUP BY transaction_id`,
      [sortedTxIds],
    );
    const txRentReceiptRes = await tx.client.query<{
      transaction_id: Id;
      used_minor: string;
    }>(
      `SELECT transaction_id, COALESCE(SUM(minor::numeric(78, 0)), 0)::text AS used_minor
       FROM public.rent_receipts
       WHERE transaction_id = ANY($1::uuid[])
       GROUP BY transaction_id`,
      [sortedTxIds],
    );
    const txRentalDepositRes = await tx.client.query<{
      transaction_id: Id;
      used_minor: string;
    }>(
      `SELECT transaction_id, COALESCE(SUM(minor::numeric(78, 0)), 0)::text AS used_minor
       FROM public.rental_deposits
       WHERE transaction_id = ANY($1::uuid[])
       GROUP BY transaction_id`,
      [sortedTxIds],
    );

    const usedByTx = new Map<Id, bigint>();
    for (const r of txSettRes.rows) {
      usedByTx.set(r.transaction_id, BigInt(r.used_minor));
    }
    for (const r of txLoanRes.rows) {
      usedByTx.set(
        r.transaction_id,
        (usedByTx.get(r.transaction_id) ?? 0n) + BigInt(r.used_minor),
      );
    }
    for (const r of txRentReceiptRes.rows) {
      usedByTx.set(
        r.transaction_id,
        (usedByTx.get(r.transaction_id) ?? 0n) + BigInt(r.used_minor),
      );
    }
    for (const r of txRentalDepositRes.rows) {
      usedByTx.set(
        r.transaction_id,
        (usedByTx.get(r.transaction_id) ?? 0n) + BigInt(r.used_minor),
      );
    }

    for (const [txId, txInfo] of txsById.entries()) {
      const absAmt =
        txInfo.amountMinor < 0n ? -txInfo.amountMinor : txInfo.amountMinor;
      const used = usedByTx.get(txId) ?? 0n;
      txRemainingAvailById.set(txId, absAmt > used ? absAmt - used : 0n);
    }
  }

  // 5. Pre-validate & plan ONE auto-posted cash ledger transaction (READ-ONLY: zero ledger mutation before full batch validation!)
  const AUTO_CASH_TX_KEY = "__auto_cash__";
  const autoCashIndices: number[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const e = normalized[i]!;
    if (e.kind === "cash" && e.transactionId === null) {
      autoCashIndices.push(i);
    }
  }

  interface PlannedCashBatch {
    readonly cashScope: Scope;
    readonly resolvedCashAccountId: Id;
    readonly cashDay: Day;
    readonly cashCurrency: SupportedCurrency;
    readonly firstIsReceivable: boolean;
    readonly signedCashMinor: bigint;
    readonly title: string;
    readonly cashBaseQuote: Quote;
  }

  let plannedCashBatch: PlannedCashBatch | null = null;
  if (autoCashIndices.length > 0) {
    const firstIdx = autoCashIndices[0]!;
    const firstEntry = normalized[firstIdx]!;
    const firstClaim = claimsById.get(firstEntry.claimId)!;
    const cashScope = scopesById.get(firstClaim.scope_id)!;
    const cashCurrency = firstEntry.currency;
    const cashDay = firstEntry.day;
    const firstIsReceivable =
      firstClaim.kind === "expense" || firstClaim.kind === "lent";
    let explicitCashAccountId: Id | null =
      firstEntry.cashAccountId ?? defaultCashAccountId;
    let totalCashMinor = 0n;

    for (const idx of autoCashIndices) {
      const e = normalized[idx]!;
      const c = claimsById.get(e.claimId)!;
      const isRec = c.kind === "expense" || c.kind === "lent";
      if (c.scope_id !== cashScope.scope_id) {
        throw new ValidationError(
          "Auto-posted cash settlements in a single batch must belong to the same scope",
          { code: "SCOPE_MISMATCH" },
        );
      }
      if (e.day !== cashDay) {
        throw new ValidationError(
          "Auto-posted cash settlements in a single batch must share the same settlement day",
          { code: "INVALID_CASH_BATCH_DAY" },
        );
      }
      if (e.currency !== cashCurrency) {
        throw new ValidationError(
          "Auto-posted cash settlements in a single batch must share the same payment currency",
          { code: "CURRENCY_MISMATCH" },
        );
      }
      if (isRec !== firstIsReceivable) {
        throw new ValidationError(
          "Auto-posted cash settlements in a single batch cannot mix receivable inflows and payable outflows",
          { code: "PERSONAL_SETTLEMENT_SIGN_MISMATCH" },
        );
      }
      if (e.cashAccountId !== null) {
        if (
          explicitCashAccountId !== null &&
          explicitCashAccountId !== e.cashAccountId
        ) {
          throw new ValidationError(
            "Auto-posted cash settlements in a single batch must target a single cash account",
            { code: "INVALID_CASH_ACCOUNT" },
          );
        }
        explicitCashAccountId = e.cashAccountId;
      }
      totalCashMinor = assertPgBigInt(
        totalCashMinor + e.amountMinor,
        "cash settlement batch total",
      );
    }

    let resolvedCashAccountId: Id;
    if (explicitCashAccountId !== null) {
      const accRes = await tx.client.query<{
        id: Id;
        kind: string;
        currency: string;
      }>(
        `SELECT id, kind, currency
         FROM public.accounts
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid
           AND archived_at IS NULL
         LIMIT 1`,
        [cashScope.workspace_id, cashScope.scope_id, explicitCashAccountId],
      );
      const acc = accRes.rows[0];
      if (!acc) {
        throw new NotFoundError("Cash account not found in claim scope", {
          code: "CASH_ACCOUNT_NOT_FOUND",
        });
      }
      if (acc.kind !== "cash") {
        throw new ValidationError(
          "Cash settlement requires an account with kind = 'cash'",
          { code: "INVALID_CASH_ACCOUNT" },
        );
      }
      if (normalizeCurrency(acc.currency) !== cashCurrency) {
        throw new ValidationError(
          "Cash settlement currency must match the target cash account currency",
          { code: "CURRENCY_MISMATCH" },
        );
      }
      resolvedCashAccountId = acc.id;
    } else {
      const accRes = await tx.client.query<{ id: Id }>(
        `SELECT id
         FROM public.accounts
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND kind = 'cash'
           AND currency = $3::text
           AND archived_at IS NULL
         ORDER BY created_at ASC, id ASC`,
        [cashScope.workspace_id, cashScope.scope_id, cashCurrency],
      );
      if (accRes.rows.length === 0) {
        throw new ValidationError(
          `No active cash account in ${cashCurrency} found in scope; pass cashAccountId or create a cash account first`,
          { code: "CASH_ACCOUNT_REQUIRED" },
        );
      }
      if (accRes.rows.length > 1) {
        throw new ValidationError(
          `Multiple active cash accounts in ${cashCurrency} exist in scope; specify cashAccountId explicitly`,
          { code: "CASH_ACCOUNT_AMBIGUOUS" },
        );
      }
      resolvedCashAccountId = accRes.rows[0]!.id;
    }

    const wsRes = await tx.client.query<{ base_currency: string }>(
      `SELECT base_currency
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       LIMIT 1`,
    );
    const workspaceBaseCurrency = normalizeCurrency(
      wsRes.rows[0]?.base_currency ?? "PLN",
    );

    const candidateFx =
      options.cashBaseFx ??
      (firstEntry.fx &&
      normalizeCurrency(firstEntry.fx.currency) === workspaceBaseCurrency
        ? firstEntry.fx
        : null);

    const cashBaseQuote = await resolveBaseCurrencyQuoteForCash(
      tx,
      cashScope,
      cashCurrency,
      workspaceBaseCurrency,
      cashDay,
      candidateFx,
    );

    const signedCashMinor = firstIsReceivable
      ? totalCashMinor
      : -totalCashMinor;

    plannedCashBatch = {
      cashScope,
      resolvedCashAccountId,
      cashDay,
      cashCurrency,
      firstIsReceivable,
      signedCashMinor,
      title:
        firstEntry.note ??
        (firstIsReceivable
          ? "Cash debt repayment received"
          : "Cash debt repayment paid"),
      cashBaseQuote,
    };

    txsById.set(AUTO_CASH_TX_KEY, {
      id: AUTO_CASH_TX_KEY,
      workspaceId: cashScope.workspace_id,
      scopeId: cashScope.scope_id,
      bookedOn: cashDay,
      currency: cashCurrency,
      amountMinor: signedCashMinor,
    });
    txRemainingAvailById.set(AUTO_CASH_TX_KEY, totalCashMinor);
  }

  let cachedWorkspaceBaseCurrency: SupportedCurrency | null = null;
  const getWorkspaceBaseCurrency = async (): Promise<SupportedCurrency> => {
    if (cachedWorkspaceBaseCurrency !== null) {
      return cachedWorkspaceBaseCurrency;
    }
    const wsRes = await tx.client.query<{ base_currency: string }>(
      `SELECT base_currency
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       LIMIT 1`,
    );
    cachedWorkspaceBaseCurrency = normalizeCurrency(
      wsRes.rows[0]?.base_currency ?? "PLN",
    );
    return cachedWorkspaceBaseCurrency;
  };

  // 6A. Validate & plan ALL entries BEFORE any DB mutation (no orphaned cash tx if any entry fails!)
  interface PlannedSettlementExecution {
    readonly entry: NormalizedEntry;
    readonly claim: LockedClaimRow;
    readonly claimCurrency: SupportedCurrency;
    readonly claimIsReceivable: boolean;
    readonly claimScope: Scope;
    readonly counterClaim: LockedClaimRow | null;
    readonly usesAutoCash: boolean;
    readonly appliedPaymentMinor: bigint;
    readonly appliedClaimMinor: bigint;
    readonly writeOffBaseMinor: bigint | null;
    readonly surplusPaymentMinor: bigint;
    readonly surplusAction: PersonalSettlementSurplusAction | null;
    readonly reducedFxRate: { readonly n: bigint; readonly d: bigint } | null;
    readonly fxSource: string | null;
    readonly fxAsOf: Day | null;
    readonly fxBasis: "raw" | "adjusted" | "fixing";
    readonly fxQuotedAt: string | null;
  }

  const simOpenByClaimId = new Map<Id, bigint>(openByClaimId);
  const simTxRemainingAvailById = new Map<Id, bigint>(txRemainingAvailById);
  const plannedExecutions: PlannedSettlementExecution[] = [];
  let maxSettlementDay: Day = normalized[0]!.day;

  for (let i = 0; i < normalized.length; i += 1) {
    const entry = normalized[i]!;
    if (entry.day > maxSettlementDay) {
      maxSettlementDay = entry.day;
    }

    const claim = claimsById.get(entry.claimId)!;
    const claimCurrency = normalizeCurrency(claim.currency);
    const claimOccurredOn = assertIsoDay(String(claim.occurred_on).slice(0, 10));
    const claimIsReceivable =
      claim.kind === "expense" || claim.kind === "lent";
    const claimScope = scopesById.get(claim.scope_id)!;

    if (entry.day < claimOccurredOn) {
      throw new ValidationError(
        `Settlement date (${entry.day}) cannot precede claim occurred_on (${claimOccurredOn})`,
        {
          code: "SETTLEMENT_BEFORE_CLAIM",
          details: {
            claimId: claim.id,
            occurredOn: claimOccurredOn,
            settledOn: entry.day,
          },
        },
      );
    }

    const usesAutoCash = entry.kind === "cash" && entry.transactionId === null;
    const effectiveTxKey = usesAutoCash ? AUTO_CASH_TX_KEY : entry.transactionId;

    let counterClaim: LockedClaimRow | null = null;
    if (entry.kind === "offset") {
      counterClaim = claimsById.get(entry.counterClaimId!)!;
      if (
        counterClaim.workspace_id !== claim.workspace_id ||
        counterClaim.scope_id !== claim.scope_id
      ) {
        throw new ValidationError(
          "Offset claim and counter claim must belong to the same scope",
          { code: "SCOPE_MISMATCH" },
        );
      }
      if (counterClaim.party_id !== claim.party_id) {
        throw new ValidationError(
          "Offset claim and counter claim must belong to the same local party",
          { code: "OFFSET_PARTY_MISMATCH" },
        );
      }
      const counterOccurredOn = assertIsoDay(
        String(counterClaim.occurred_on).slice(0, 10),
      );
      if (entry.day < counterOccurredOn) {
        throw new ValidationError(
          `Offset settlement date (${entry.day}) cannot precede counter claim occurred_on (${counterOccurredOn})`,
          {
            code: "SETTLEMENT_BEFORE_CLAIM",
            details: {
              counterClaimId: counterClaim.id,
              occurredOn: counterOccurredOn,
              settledOn: entry.day,
            },
          },
        );
      }
      const counterIsReceivable =
        counterClaim.kind === "expense" || counterClaim.kind === "lent";
      if (claimIsReceivable === counterIsReceivable) {
        throw new ValidationError(
          "Offset requires opposite claim directions (receivable vs payable)",
          { code: "OFFSET_DIRECTION_MISMATCH" },
        );
      }
      if (entry.currency !== normalizeCurrency(counterClaim.currency)) {
        throw new ValidationError(
          "Offset settlement currency must match counter claim currency",
          { code: "CURRENCY_MISMATCH" },
        );
      }
    }

    let writeOffBaseMinor: bigint | null = null;
    if (entry.kind === "write_off") {
      if (!claimIsReceivable) {
        throw new ValidationError(
          "Write-off is only valid for receivable claims (expense or lent)",
          { code: "WRITE_OFF_RECEIVABLE_ONLY" },
        );
      }
      if (entry.currency !== claimCurrency) {
        throw new ValidationError(
          "Write-off currency must match claim currency",
          { code: "CURRENCY_MISMATCH" },
        );
      }
      if (entry.categoryId !== null) {
        const catRes = await tx.client.query<{ id: Id; kind: string }>(
          `SELECT id, kind
           FROM public.categories
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           LIMIT 1`,
          [claim.workspace_id, claim.scope_id, entry.categoryId],
        );
        const cat = catRes.rows[0];
        if (!cat) {
          throw new NotFoundError("Category not found in claim scope", {
            code: "CATEGORY_NOT_FOUND",
          });
        }
        if (cat.kind !== "expense") {
          throw new ValidationError(
            "Write-off category must have kind = 'expense'",
            { code: "INVALID_WRITE_OFF_CATEGORY" },
          );
        }
      }
      const wsBase = await getWorkspaceBaseCurrency();
      if (claimCurrency === wsBase) {
        writeOffBaseMinor = entry.amountMinor;
      } else {
        const preQuote = options.writeOffBaseFx?.get(
          `${claimCurrency}|${entry.day}`,
        );
        const baseQuote = await resolveBaseCurrencyQuoteForCash(
          tx,
          claimScope,
          claimCurrency,
          wsBase,
          entry.day,
          preQuote ?? null,
        );
        const convertedBase = convertMoney(
          { minor: entry.amountMinor, currency: claimCurrency },
          baseQuote,
        ).minor;
        if (convertedBase <= 0n) {
          throw new ValidationError(
            "Foreign-currency write-off converted to zero base minor units",
            { code: "INVALID_FX_CONVERSION" },
          );
        }
        writeOffBaseMinor = convertedBase;
      }
    }

    if (entry.kind === "bank" || entry.kind === "cash") {
      const linkedTx = txsById.get(effectiveTxKey!)!;
      if (
        linkedTx.workspaceId !== claim.workspace_id ||
        linkedTx.scopeId !== claim.scope_id
      ) {
        throw new ValidationError(
          "Linked transaction must belong to the same scope as the claim",
          { code: "SCOPE_MISMATCH" },
        );
      }
      if (entry.day !== linkedTx.bookedOn) {
        throw new ValidationError(
          `Settlement date (${entry.day}) must match linked transaction booked_on (${linkedTx.bookedOn})`,
          {
            code: "SETTLEMENT_DATE_MISMATCH",
            details: {
              transactionId: usesAutoCash ? null : linkedTx.id,
              bookedOn: linkedTx.bookedOn,
              settledOn: entry.day,
            },
          },
        );
      }
      if (entry.currency !== linkedTx.currency) {
        throw new ValidationError(
          "Settlement currency must match linked transaction currency",
          { code: "CURRENCY_MISMATCH" },
        );
      }
      if (
        (claimIsReceivable && linkedTx.amountMinor <= 0n) ||
        (!claimIsReceivable && linkedTx.amountMinor >= 0n)
      ) {
        throw new ValidationError(
          "Linked transaction sign is incompatible with claim direction",
          { code: "PERSONAL_SETTLEMENT_SIGN_MISMATCH" },
        );
      }
    }

    // FX conversion (exact bigint via convertMoney, zero floats!)
    let convertedClaimMinor: bigint;
    let reducedFxRate: { readonly n: bigint; readonly d: bigint } | null = null;
    let fxSource: string | null = null;
    let fxAsOf: Day | null = null;
    let fxBasis: "raw" | "adjusted" | "fixing" = "fixing";
    let fxQuotedAt: string | null = null;

    if (entry.currency === claimCurrency) {
      convertedClaimMinor = entry.amountMinor;
    } else {
      if (!entry.fx) {
        throw new ValidationError(
          `Cross-currency settlement (${entry.currency} -> ${claimCurrency}) requires an explicit FX quote`,
          { code: "FX_REQUIRED" },
        );
      }
      if (normalizeCurrency(entry.fx.currency) !== claimCurrency) {
        throw new ValidationError(
          `FX quote target currency (${entry.fx.currency}) must match claim currency (${claimCurrency})`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      reducedFxRate = reducePositiveRatio(entry.fx.value.n, entry.fx.value.d);
      const converted = convertMoney(
        { minor: entry.amountMinor, currency: entry.currency },
        entry.fx,
      );
      if (converted.minor <= 0n) {
        throw new ValidationError(
          "FX-converted settlement amount must be strictly positive",
          { code: "INVALID_FX_CONVERSION" },
        );
      }
      convertedClaimMinor = converted.minor;
      fxSource = entry.fx.source.trim().slice(0, 64) || "manual";
      fxAsOf = assertIsoDay(entry.fx.at.slice(0, 10));
      fxBasis = normalizeFxSnapshotBasis(entry.fx.basis);
      fxQuotedAt = entry.fx.at;
    }

    const remainingClaimOpen = simOpenByClaimId.get(claim.id)!;
    if (remainingClaimOpen <= 0n) {
      throw new ConflictError("Claim is already fully settled", {
        code: "CLAIM_ALREADY_SETTLED",
        details: { claimId: claim.id },
      });
    }

    let appliedPaymentMinor = entry.amountMinor;
    let appliedClaimMinor = convertedClaimMinor;
    let surplusPaymentMinor = 0n;
    let surplusAction: PersonalSettlementSurplusAction | null = null;

    if (entry.kind === "offset") {
      const remainingCounterOpen = simOpenByClaimId.get(counterClaim!.id)!;
      if (
        convertedClaimMinor > remainingClaimOpen ||
        entry.amountMinor > remainingCounterOpen
      ) {
        throw new ConflictError(
          "Offset exceeds remaining open balance on claim or counter claim",
          {
            code: "SETTLEMENT_EXCEEDS_OPEN_BALANCE",
            details: {
              claimId: claim.id,
              counterClaimId: counterClaim!.id,
              remainingClaimOpenMinor: remainingClaimOpen.toString(10),
              remainingCounterOpenMinor: remainingCounterOpen.toString(10),
            },
          },
        );
      }
    } else if (entry.kind === "write_off") {
      if (convertedClaimMinor > remainingClaimOpen) {
        throw new ConflictError(
          "Write-off amount exceeds remaining open balance on claim",
          {
            code: "SETTLEMENT_EXCEEDS_OPEN_BALANCE",
            details: {
              claimId: claim.id,
              remainingOpenMinor: remainingClaimOpen.toString(10),
              attemptedMinor: convertedClaimMinor.toString(10),
            },
          },
        );
      }
    } else {
      // bank or cash
      const txAvail = simTxRemainingAvailById.get(effectiveTxKey!)!;
      if (entry.amountMinor > txAvail) {
        throw new ConflictError(
          "Settlement amount exceeds remaining unallocated amount on linked transaction",
          {
            code: "PERSONAL_SETTLEMENT_OVER_ALLOCATION",
            details: {
              transactionId: usesAutoCash ? null : effectiveTxKey,
              remainingTxMinor: txAvail.toString(10),
              attemptedMinor: entry.amountMinor.toString(10),
            },
          },
        );
      }

      if (convertedClaimMinor > remainingClaimOpen) {
        if (!entry.surplusDecision) {
          throw new ConflictError(
            "Overpayment detected: explicit surplus decision ('separate' or 'return') is required before settling",
            {
              code: "OVERPAYMENT_REQUIRES_DECISION",
              details: {
                claimId: claim.id,
                remainingOpenMinor: remainingClaimOpen.toString(10),
                attemptedClaimMinor: convertedClaimMinor.toString(10),
                surplusClaimMinor: (
                  convertedClaimMinor - remainingClaimOpen
                ).toString(10),
              },
            },
          );
        }

        surplusAction = entry.surplusDecision.action;
        appliedClaimMinor = remainingClaimOpen;

        if (entry.currency === claimCurrency) {
          appliedPaymentMinor = remainingClaimOpen;
          surplusPaymentMinor = entry.amountMinor - appliedPaymentMinor;
        } else {
          // Cross-currency overpayment: require exact monetary conservation in integer minor units!
          // Find p in (0, entry.amountMinor) such that convertMoney(p, entry.fx) === remainingClaimOpen
          // and appliedPaymentMinor + surplusPaymentMinor === entry.amountMinor.
          const inverseQuote: Quote = {
            instrument: `${claimCurrency}/${entry.currency}`,
            currency: entry.currency,
            value: { n: reducedFxRate!.d, d: reducedFxRate!.n },
            at: fxQuotedAt!,
            source: fxSource!,
            basis: fxBasis,
          };
          const approxPayment = convertMoney(
            { minor: remainingClaimOpen, currency: claimCurrency },
            inverseQuote,
          ).minor;
          let exactPayment: bigint | null = null;
          for (const candidate of [
            approxPayment,
            approxPayment - 1n,
            approxPayment + 1n,
          ]) {
            if (candidate <= 0n || candidate >= entry.amountMinor) continue;
            const checkConverted = convertMoney(
              { minor: candidate, currency: entry.currency },
              entry.fx!,
            ).minor;
            if (checkConverted === remainingClaimOpen) {
              exactPayment = candidate;
              break;
            }
          }
          if (exactPayment === null) {
            throw new ValidationError(
              "Cross-currency overpayment split cannot conserve exact minor units under the supplied FX ratio",
              {
                code: "UNREPRESENTABLE_SURPLUS_SPLIT",
                details: {
                  claimId: claim.id,
                  remainingOpenMinor: remainingClaimOpen.toString(10),
                  paymentMinor: entry.amountMinor.toString(10),
                  paymentCurrency: entry.currency,
                  claimCurrency,
                },
              },
            );
          }
          appliedPaymentMinor = exactPayment;
          surplusPaymentMinor = entry.amountMinor - appliedPaymentMinor;
        }
      }
    }

    // Advance simulated open balances & tx capacity for subsequent entries in the same batch
    simOpenByClaimId.set(claim.id, remainingClaimOpen - appliedClaimMinor);
    if (counterClaim !== null) {
      const remainingCounterOpen = simOpenByClaimId.get(counterClaim.id)!;
      simOpenByClaimId.set(
        counterClaim.id,
        remainingCounterOpen - appliedPaymentMinor,
      );
    }
    if (effectiveTxKey !== null) {
      const txAvail = simTxRemainingAvailById.get(effectiveTxKey)!;
      const afterSett = txAvail - appliedPaymentMinor;
      if (surplusAction === "return" && surplusPaymentMinor > 0n) {
        simTxRemainingAvailById.set(
          effectiveTxKey,
          afterSett > surplusPaymentMinor ? afterSett - surplusPaymentMinor : 0n,
        );
      } else {
        simTxRemainingAvailById.set(effectiveTxKey, afterSett);
      }
    }

    plannedExecutions.push({
      entry,
      claim,
      claimCurrency,
      claimIsReceivable,
      claimScope,
      counterClaim,
      usesAutoCash,
      appliedPaymentMinor,
      appliedClaimMinor,
      writeOffBaseMinor,
      surplusPaymentMinor,
      surplusAction,
      reducedFxRate,
      fxSource,
      fxAsOf,
      fxBasis,
      fxQuotedAt,
    });
  }

  // 6B. Execute DB mutations strictly AFTER all entries validated cleanly
  let createdCashTransactionId: Id | null = null;
  if (plannedCashBatch !== null) {
    createdCashTransactionId = await post(
      tx,
      plannedCashBatch.resolvedCashAccountId,
      {
        booked: plannedCashBatch.cashDay,
        occurred: plannedCashBatch.cashDay,
        amount: {
          minor: plannedCashBatch.signedCashMinor,
          currency: plannedCashBatch.cashCurrency,
        },
        payee: "Cash settlement",
        title: plannedCashBatch.title,
        sourceId: null,
      },
      plannedCashBatch.cashBaseQuote,
    );
  }

  const insertedSettlements: PersonalSettlementDto[] = [];
  const createdSurplusClaimIds: Id[] = [];
  const dirtyEntries: Array<{ readonly scopeId: Id; readonly day: Day }> = [];

  for (const plan of plannedExecutions) {
    const {
      entry,
      claim,
      claimCurrency,
      claimIsReceivable,
      claimScope,
      counterClaim,
      usesAutoCash,
      appliedPaymentMinor,
      appliedClaimMinor,
      writeOffBaseMinor,
      surplusPaymentMinor,
      surplusAction,
      reducedFxRate,
      fxSource,
      fxAsOf,
      fxBasis,
      fxQuotedAt,
    } = plan;
    const effectiveTxId = usesAutoCash
      ? createdCashTransactionId
      : entry.transactionId;

    // Persist frozen fx_snapshot for cross-currency settlement
    let fxSnapshotId: Id | null = null;
    if (reducedFxRate !== null) {
      const snapRes = await tx.client.query<{ id: Id }>(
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
           NULL,
           $6::date,
           $7::date,
           'ledger',
           $8::text,
           $9::text,
           $10::text,
           $11::numeric(78, 0),
           $12::numeric(78, 0),
           $13::bigint,
           $14::bigint,
           $15::timestamptz
         )
         RETURNING id`,
        [
          claim.workspace_id,
          claim.scope_id,
          claim.owner_user_id,
          claim.visibility,
          fxSource!,
          fxAsOf!,
          entry.day,
          fxBasis,
          entry.currency,
          claimCurrency,
          reducedFxRate.n.toString(10),
          reducedFxRate.d.toString(10),
          appliedPaymentMinor.toString(10),
          appliedClaimMinor.toString(10),
          fxQuotedAt!,
        ],
      );
      fxSnapshotId = snapRes.rows[0]!.id;
    }

    const insRes = await tx.client.query<PersonalSettlementDbRow>(
      `INSERT INTO public.personal_settlements (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         claim_id,
         counter_claim_id,
         kind,
         settled_on,
         amount_minor,
         currency,
         settled_claim_minor,
         base_minor,
         fx_snapshot_id,
         fx_n,
         fx_d,
         fx_source,
         fx_as_of,
         transaction_id,
         category_id,
         surplus_action,
         note
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::uuid,
         $6::uuid,
         $7::text,
         $8::date,
         $9::bigint,
         $10::text,
         $11::bigint,
         $12::bigint,
         $13::uuid,
         $14::numeric(78, 0),
         $15::numeric(78, 0),
         $16::text,
         $17::date,
         $18::uuid,
         $19::uuid,
         $20::text,
         $21::text
       )
       RETURNING
         id, workspace_id, scope_id, owner_user_id, visibility,
         claim_id, counter_claim_id, kind, settled_on::text AS settled_on,
         amount_minor::text AS amount_minor, currency,
         settled_claim_minor::text AS settled_claim_minor,
         base_minor::text AS base_minor,
         fx_snapshot_id, fx_n::text AS fx_n, fx_d::text AS fx_d,
         fx_source, fx_as_of::text AS fx_as_of,
         transaction_id, category_id, surplus_action, note,
         created_at, revision::text AS revision`,
      [
        claim.workspace_id,
        claim.scope_id,
        claim.owner_user_id,
        claim.visibility,
        claim.id,
        counterClaim?.id ?? null,
        entry.kind,
        entry.day,
        appliedPaymentMinor.toString(10),
        entry.currency,
        appliedClaimMinor.toString(10),
        writeOffBaseMinor !== null ? writeOffBaseMinor.toString(10) : null,
        fxSnapshotId,
        reducedFxRate ? reducedFxRate.n.toString(10) : null,
        reducedFxRate ? reducedFxRate.d.toString(10) : null,
        fxSource,
        fxAsOf,
        effectiveTxId,
        entry.categoryId,
        surplusAction,
        entry.note,
      ],
    );

    insertedSettlements.push(mapPersonalSettlementDto(insRes.rows[0]!));

    // If explicit surplusAction === 'return', record reverse claim for exact surplus minor on same party & tx
    if (
      surplusAction === "return" &&
      surplusPaymentMinor > 0n &&
      effectiveTxId !== null
    ) {
      const reverseKind: PersonalLoanKind = claimIsReceivable
        ? "borrowed"
        : "lent";
      const revRes = await tx.client.query<{ id: Id }>(
        `INSERT INTO public.personal_loans (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           party_id,
           kind,
           principal_minor,
           currency,
           due_on,
           transaction_id,
           split_id,
           own_minor,
           occurred_on,
           note
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           $5::uuid,
           $6::text,
           $7::bigint,
           $8::text,
           NULL,
           $9::uuid,
           NULL,
           0,
           $10::date,
           $11::text
         )
         RETURNING id`,
        [
          claim.workspace_id,
          claim.scope_id,
          claim.owner_user_id,
          claim.visibility,
          claim.party_id,
          reverseKind,
          surplusPaymentMinor.toString(10),
          entry.currency,
          effectiveTxId,
          entry.day,
          entry.note ?? "Overpayment surplus to return",
        ],
      );
      createdSurplusClaimIds.push(revRes.rows[0]!.id);
    }

    dirtyEntries.push({ scopeId: claimScope.scope_id, day: entry.day });
  }

  // 7. Compute updated ClaimBalance[] for all affected claims strictly as of maxSettlementDay
  //    (separated from lifetime capacity validation so future settlements > maxSettlementDay do not leak into asOf balance!)
  const settledAsOfRes = await tx.client.query<{
    claim_ref: Id;
    settled_minor: string;
  }>(
    `SELECT claim_ref, COALESCE(SUM(settled_minor), 0)::text AS settled_minor
     FROM (
       SELECT claim_id AS claim_ref, settled_claim_minor::numeric(78, 0) AS settled_minor
       FROM public.personal_settlements
       WHERE claim_id = ANY($1::uuid[])
         AND settled_on <= $2::date
       UNION ALL
       SELECT counter_claim_id AS claim_ref, amount_minor::numeric(78, 0) AS settled_minor
       FROM public.personal_settlements
       WHERE counter_claim_id = ANY($1::uuid[])
         AND settled_on <= $2::date
     ) AS u
     GROUP BY claim_ref`,
    [sortedClaimIds, maxSettlementDay],
  );
  const settledAsOfByClaim = new Map<Id, bigint>();
  for (const r of settledAsOfRes.rows) {
    settledAsOfByClaim.set(r.claim_ref, BigInt(r.settled_minor));
  }

  const valsRes = await tx.client.query<{
    claim_id: Id;
    as_of: string;
    recoverable_minor: string;
  }>(
    `SELECT DISTINCT ON (claim_id)
       claim_id,
       as_of::text AS as_of,
       recoverable_minor::text AS recoverable_minor
     FROM public.claim_valuations
     WHERE claim_id = ANY($1::uuid[])
       AND as_of <= $2::date
     ORDER BY claim_id ASC, as_of DESC, id DESC`,
    [sortedClaimIds, maxSettlementDay],
  );
  const latestValByClaim = new Map<Id, bigint>();
  for (const r of valsRes.rows) {
    latestValByClaim.set(
      r.claim_id,
      assertPgBigInt(BigInt(r.recoverable_minor), "recoverable_minor"),
    );
  }

  const balances: ClaimBalance[] = affectedClaimOrder.map((claimId) => {
    const claim = claimsById.get(claimId)!;
    const ccy = normalizeCurrency(claim.currency);
    const principal = assertPgBigInt(
      BigInt(claim.principal_minor),
      "claim.principal_minor",
    );
    const settledAsOf = settledAsOfByClaim.get(claimId) ?? 0n;
    const openMinor = principal > settledAsOf ? principal - settledAsOf : 0n;
    const dueOn = toIsoDayOrNull(claim.due_on);
    const isReceivable = claim.kind === "expense" || claim.kind === "lent";
    let recoverableMinor = isReceivable ? openMinor : 0n;
    if (isReceivable && dueOn !== null && maxSettlementDay > dueOn) {
      const val = latestValByClaim.get(claimId);
      if (val !== undefined) {
        recoverableMinor = val <= openMinor ? val : openMinor;
      }
    }
    return {
      id: claim.id,
      open: { minor: openMinor, currency: ccy },
      recoverable: { minor: recoverableMinor, currency: ccy },
    };
  });

  // 8. Incrementally recalculate active published net-worth runs for touched scopes
  for (const touched of buildDirtyDaysByScope(scopesById, dirtyEntries)) {
    await recalculateScopeWealthFromDays(
      tx,
      callerCtx,
      touched.scope,
      touched.days,
    );
  }

  // 9. Post-commit audit
  const primaryScope = scopesById.get(claimsById.get(normalized[0]!.claimId)!.scope_id);
  scheduleAudit(tx, options, {
    actor: callerCtx.user_id,
    action: "personal_loans.settlement.create",
    result: "success",
    scope: primaryScope ?? null,
  });

  return {
    settlements: insertedSettlements,
    balances,
    createdCashTransactionId,
    createdSurplusClaimIds,
  };
}

/**
 * Core produced contract (M3v2-24):
 * `settleClaims(tx: Tx, entries: readonly Settlement[]): Promise<ClaimBalance[]>`
 */
export async function settleClaims(
  tx: Tx,
  entries: readonly Settlement[],
  options: SettleClaimsOptions = {},
): Promise<ClaimBalance[]> {
  const result = await settleClaimsDetailed(tx, entries, options);
  return result.balances;
}

export function formatSettleClaimsResponse(
  result: SettleClaimsDetailedResult,
): CreatePersonalLoanSettlementsResponseDto {
  return {
    settlements: result.settlements,
    balances: result.balances.map(mapClaimBalanceDto),
    createdCashTransactionId: result.createdCashTransactionId,
    createdSurplusClaimIds: result.createdSurplusClaimIds,
  };
}

/**
 * Upsert a dated recoverability estimate (`public.claim_valuations`) for an overdue receivable claim.
 */
export async function upsertClaimValuation(
  tx: Tx,
  ctx: Ctx,
  claimId: Id,
  input: UpsertClaimValuationBodyDto,
  auditOptions: PersonalLoanSettlementAuditOptions = {},
): Promise<UpsertClaimValuationResponseDto> {
  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(
      "Viewer role cannot record claim recoverability valuations",
      { code: "FORBIDDEN_ROLE" },
    );
  }
  if (!isUuid(claimId)) {
    throw new ValidationError("Invalid claimId: expected UUID", {
      code: "INVALID_UUID",
    });
  }

  const asOf = assertIsoDay(input.asOf);
  const recoverableInput = assertPgBigInt(
    BigInt(input.recoverableMinor),
    "recoverableMinor",
  );
  if (recoverableInput < 0n) {
    throw new ValidationError("recoverableMinor must be non-negative", {
      code: "INVALID_RECOVERABLE_AMOUNT",
    });
  }
  const note =
    input.note !== undefined &&
    input.note !== null &&
    input.note.trim().length > 0
      ? input.note.trim()
      : null;
  if (note !== null) {
    assertNoCardSecretsInText(note, "note");
  }

  // Lock claim FOR UPDATE
  const claimRes = await tx.client.query<LockedClaimRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       party_id, kind, principal_minor::text AS principal_minor,
       currency, occurred_on::text AS occurred_on, due_on::text AS due_on, transaction_id
     FROM public.personal_loans
     WHERE id = $1::uuid
     FOR UPDATE`,
    [claimId],
  );
  const claim = claimRes.rows[0];
  if (!claim) {
    throw new NotFoundError("Personal loan claim not found in active scope", {
      code: "PERSONAL_LOAN_NOT_FOUND",
    });
  }
  if (claim.kind !== "expense" && claim.kind !== "lent") {
    throw new ValidationError(
      "Recoverability valuation is only valid for receivable claims (expense or lent)",
      { code: "CLAIM_VALUATION_RECEIVABLE_ONLY" },
    );
  }

  const principal = assertPgBigInt(
    BigInt(claim.principal_minor),
    "claim.principal_minor",
  );
  if (recoverableInput > principal) {
    throw new ValidationError(
      "recoverableMinor cannot exceed claim principalMinor",
      { code: "CLAIM_VALUATION_EXCEEDS_PRINCIPAL" },
    );
  }

  if (input.expectedRevision !== undefined) {
    const expectedRev = assertPgBigInt(
      BigInt(input.expectedRevision),
      "expectedRevision",
    );
    const existingValRes = await tx.client.query<{ id: Id; revision: string }>(
      `SELECT id, revision::text AS revision
       FROM public.claim_valuations
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND claim_id = $3::uuid
         AND as_of = $4::date
       FOR UPDATE`,
      [claim.workspace_id, claim.scope_id, claim.id, asOf],
    );
    const existingVal = existingValRes.rows[0];
    if (!existingVal || BigInt(existingVal.revision) !== expectedRev) {
      throw new ConflictError("Claim valuation was modified concurrently", {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: expectedRev.toString(10),
          currentRevision: existingVal ? existingVal.revision : null,
        },
      });
    }
  }

  const upsertRes = await tx.client.query<ClaimValuationDbRow>(
    `INSERT INTO public.claim_valuations (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       claim_id,
       as_of,
       recoverable_minor,
       note
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::date,
       $7::bigint,
       $8::text
     )
     ON CONFLICT (workspace_id, scope_id, claim_id, as_of)
     DO UPDATE SET
       recoverable_minor = EXCLUDED.recoverable_minor,
       note = EXCLUDED.note,
       revision = public.claim_valuations.revision + 1
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       claim_id, as_of::text AS as_of,
       recoverable_minor::text AS recoverable_minor,
       note, created_at, revision::text AS revision`,
    [
      claim.workspace_id,
      claim.scope_id,
      claim.owner_user_id,
      claim.visibility,
      claim.id,
      asOf,
      recoverableInput.toString(10),
      note,
    ],
  );

  // Compute updated balance as of `asOf`
  const settledRes = await tx.client.query<{ settled_minor: string }>(
    `SELECT COALESCE(SUM(
       CASE
         WHEN claim_id = $1::uuid THEN settled_claim_minor::numeric(78, 0)
         WHEN counter_claim_id = $1::uuid THEN amount_minor::numeric(78, 0)
         ELSE 0
       END
     ), 0)::text AS settled_minor
     FROM public.personal_settlements
     WHERE workspace_id = $2::uuid
       AND scope_id = $3::uuid
       AND settled_on <= $4::date
       AND (claim_id = $1::uuid OR counter_claim_id = $1::uuid)`,
    [claim.id, claim.workspace_id, claim.scope_id, asOf],
  );
  const settled = BigInt(settledRes.rows[0]?.settled_minor ?? "0");
  const openMinor = principal > settled ? principal - settled : 0n;
  const dueOn = toIsoDayOrNull(claim.due_on);
  const recoverableEffective =
    dueOn !== null && asOf > dueOn
      ? recoverableInput <= openMinor
        ? recoverableInput
        : openMinor
      : openMinor;
  const ccy = normalizeCurrency(claim.currency);

  const scope: Scope = {
    workspace_id: claim.workspace_id,
    scope_id: claim.scope_id,
    owner_user_id: claim.owner_user_id,
    visibility: claim.visibility,
  };
  await recalculateScopeWealthFromDays(tx, ctx, scope, [asOf]);

  scheduleAudit(tx, auditOptions, {
    actor: ctx.user_id,
    action: "personal_loans.valuation.upsert",
    result: "success",
    scope,
  });

  return {
    valuation: mapClaimValuationDto(upsertRes.rows[0]!),
    balance: {
      id: claim.id,
      open: { minor: openMinor.toString(10), currency: ccy },
      recoverable: { minor: recoverableEffective.toString(10), currency: ccy },
    },
  };
}

/**
 * M2 Selective Sharing bridge (`POST /api/v1/personal-loans/:id/share`):
 * Publishes ONLY the confirmed shareable portion of a private claim's source
 * transaction via existing M2 `share(...)`, sealing a minimal 4-key payload
 * (`amount`, `day`, `id`, `label`) under the workspace shared DEK without
 * exposing any local pseudonym (`local_parties`), private claim history,
 * private notes, or source transaction details.
 */
export async function sharePersonalLoan(
  tx: Tx,
  ctx: Ctx,
  claimId: Id,
  input: SharePersonalLoanBodyDto,
  options: SharePersonalLoanOptions = {},
): Promise<SharePersonalLoanResponseDto> {
  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(
      "Viewer role cannot publish shared settlement snapshots",
      { code: "FORBIDDEN_ROLE" },
    );
  }
  if (!isUuid(claimId)) {
    throw new ValidationError("Invalid claimId: expected UUID", {
      code: "INVALID_UUID",
    });
  }

  const householdEnabled = await enabled(tx, "household");
  if (!householdEnabled) {
    throw new ForbiddenError(
      "The household module must be enabled to share settlement snapshots",
      { code: "MODULE_DISABLED" },
    );
  }

  // Lock personal_loans row FOR UPDATE before computing remaining open balance
  const claimRes = await tx.client.query<LockedClaimRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       party_id, kind, principal_minor::text AS principal_minor,
       currency, occurred_on::text AS occurred_on, due_on::text AS due_on, transaction_id
     FROM public.personal_loans
     WHERE id = $1::uuid
     FOR UPDATE`,
    [claimId],
  );
  const claim = claimRes.rows[0];
  if (!claim) {
    throw new NotFoundError("Personal loan claim not found in active scope", {
      code: "PERSONAL_LOAN_NOT_FOUND",
    });
  }
  if (
    claim.visibility !== "private" ||
    claim.owner_user_id.toLowerCase() !== ctx.user_id.toLowerCase()
  ) {
    throw new ValidationError(
      "Only claims in your private scope can be selectively shared into household settlements",
      { code: "PRIVATE_CLAIM_REQUIRED" },
    );
  }
  if (!claim.transaction_id) {
    throw new ValidationError(
      "Only claims linked to a private transaction can be selectively shared via M2 settlements",
      { code: "PRIVATE_TRANSACTION_REQUIRED" },
    );
  }

  if (input.includeReceipt) {
    if (!input.sourceDocumentId || !isUuid(input.sourceDocumentId)) {
      throw new ValidationError(
        "sourceDocumentId is required when includeReceipt is true",
        { code: "SOURCE_DOCUMENT_REQUIRED" },
      );
    }
    const docLinkRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.document_transaction_links
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND document_id = $3::uuid
         AND transaction_id = $4::uuid
       LIMIT 1`,
      [claim.workspace_id, claim.scope_id, input.sourceDocumentId, claim.transaction_id],
    );
    if (!docLinkRes.rows[0]) {
      throw new ValidationError(
        "Receipt document must be explicitly associated with the claim's source transaction",
        { code: "DOCUMENT_NOT_LINKED_TO_TRANSACTION" },
      );
    }
  }

  const txRes = await tx.client.query<{
    amount_minor: string;
    currency: string;
  }>(
    `SELECT amount_minor::text AS amount_minor, currency
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [claim.workspace_id, claim.scope_id, claim.transaction_id],
  );
  const sourceTx = txRes.rows[0];
  if (!sourceTx) {
    throw new NotFoundError("Linked private transaction not found", {
      code: "TRANSACTION_NOT_FOUND",
    });
  }

  const principalMinor = assertPgBigInt(
    BigInt(claim.principal_minor),
    "claim.principal_minor",
  );
  const settledRes = await tx.client.query<{ settled_minor: string }>(
    `SELECT COALESCE(SUM(
       CASE
         WHEN claim_id = $1::uuid THEN settled_claim_minor::numeric(78, 0)
         WHEN counter_claim_id = $1::uuid THEN amount_minor::numeric(78, 0)
         ELSE 0
       END
     ), 0)::text AS settled_minor
     FROM public.personal_settlements
     WHERE workspace_id = $2::uuid
       AND scope_id = $3::uuid
       AND (claim_id = $1::uuid OR counter_claim_id = $1::uuid)`,
    [claim.id, claim.workspace_id, claim.scope_id],
  );
  const settledMinor = BigInt(settledRes.rows[0]?.settled_minor ?? "0");
  const openMinor =
    principalMinor > settledMinor ? principalMinor - settledMinor : 0n;

  if (openMinor <= 0n) {
    throw new ConflictError(
      "Settled personal loan claims have no remaining open balance to share",
      { code: "CLAIM_ALREADY_SETTLED" },
    );
  }

  if (input.amountMinor === undefined || input.amountMinor === null) {
    throw new ValidationError(
      "An explicit positive confirmed amountMinor is required to share a claim",
      { code: "INVALID_SHARE_AMOUNT" },
    );
  }

  const confirmedAbsMinor = assertPgBigInt(
    BigInt(input.amountMinor),
    "share.amountMinor",
  );

  if (confirmedAbsMinor <= 0n || confirmedAbsMinor > openMinor) {
    throw new ValidationError(
      "Confirmed shared amount must be positive and cannot exceed the remaining open claim balance",
      {
        code: "INVALID_SHARE_AMOUNT",
        details: {
          openMinor: openMinor.toString(10),
          requestedMinor: confirmedAbsMinor.toString(10),
        },
      },
    );
  }

  const sourceMinor = assertPgBigInt(
    BigInt(sourceTx.amount_minor),
    "sourceTx.amount_minor",
  );
  const signedConfirmedMinor =
    sourceMinor < 0n ? -confirmedAbsMinor : confirmedAbsMinor;
  const claimCurrency = normalizeCurrency(claim.currency);

  // Neutral default label — NEVER expose local party pseudonym, claim note, or private tx payee/title!
  const safeLabel =
    input.label !== undefined && input.label.trim().length > 0
      ? input.label.trim()
      : claim.kind === "expense"
        ? "Shared expense"
        : "Shared settlement";
  assertNoCardSecretsInText(safeLabel, "label");

  const shareId = await share(
    tx,
    claim.transaction_id,
    input.includeReceipt ?? false,
    {
      label: safeLabel,
      amount: { minor: signedConfirmedMinor, currency: claimCurrency },
      requireLinkedDocument: true,
      ...(input.sourceDocumentId
        ? { sourceDocumentId: input.sourceDocumentId }
        : {}),
      ...(options.keyring ? { keyring: options.keyring } : {}),
      ...(options.storage ? { storage: options.storage } : {}),
      ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
      ...(options.auditDb ? { auditDb: options.auditDb } : {}),
      ...(options.auditEnabled !== undefined
        ? { auditEnabled: options.auditEnabled }
        : {}),
      ...(options.auditIp !== undefined ? { auditIp: options.auditIp } : {}),
      ...(options.auditUserAgent !== undefined
        ? { auditUserAgent: options.auditUserAgent }
        : {}),
    },
  );

  const settlement = await getSharedSettlement(tx, shareId, {
    ...(options.keyring ? { keyring: options.keyring } : {}),
  });
  const link = await getSharedSettlementLink(tx, shareId);

  if (!settlement || !link) {
    throw new NotFoundError("Shared settlement snapshot not found after publish", {
      code: "NOT_FOUND",
    });
  }

  return {
    shareId,
    settlement,
    link,
  };
}
