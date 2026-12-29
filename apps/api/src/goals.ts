import {
  type CreateGoalAllocationBodyDto,
  CreateGoalAllocationBodySchema,
  type CreateGoalBodyDto,
  CreateGoalBodySchema,
  type GetGoalQueryDto,
  GetGoalQuerySchema,
  type GoalAccountAllocationDto,
  type GoalAccountAvailabilityDto,
  type GoalAllocationEntryDto,
  type GoalAllocationResponseDto,
  GoalAllocationResponseSchema,
  type GoalDetailResponseDto,
  GoalDetailResponseSchema,
  type GoalDto,
  GoalIdParamsSchema,
  GoalResponseSchema,
  type ListGoalsQueryDto,
  ListGoalsQuerySchema,
  type ListGoalsResponseDto,
  ListGoalsResponseSchema,
  NoContentResponseSchema,
  type UpdateGoalBodyDto,
  UpdateGoalBodySchema,
} from "@tresorium/contracts";
import {
  type AccountKind,
  addCalendarDays,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  balance,
  computeGoalProgressBps,
  computeGoalTrailingPace,
  ConflictError,
  convertMoney,
  type Ctx,
  type Day,
  DEFAULT_IMPACT_FX_LOOKBACK_DAYS,
  DomainError,
  enabled,
  ForbiddenError,
  getTrailingCompletedMonths,
  type GoalFundingMode,
  goal,
  type Id,
  isGoalFundingMode,
  isRole,
  isUuid,
  type MoneyTx,
  monthsUntilTarget,
  NotFoundError,
  normalizeCurrency,
  type Quote,
  reducePositiveRatio,
  resolveGoalStatus,
  type Role,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  type View,
  type Visibility,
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
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export {
  computeGoalProgressBps,
  computeGoalTrailingPace,
  goal,
  monthsUntilTarget,
  resolveGoalStatus,
};

export interface GoalAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface GoalReadOptions {
  readonly quotes?:
    | ReadonlyMap<SupportedCurrency, Quote>
    | Readonly<Record<string, Quote>>;
  readonly lookbackDays?: number;
}

export interface RegisterGoalRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

interface WorkspaceMeta {
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
  readonly country: string;
}

interface CallerContext {
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}

interface ResolvedQuoteEntry {
  readonly quote: Quote;
  readonly effectiveDay: Day;
}

interface GoalJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly target_minor: string;
  readonly currency: string;
  readonly target_on: string | null;
  readonly funding_mode: GoalFundingMode;
  readonly dedicated_account_id: string | null;
  readonly dedicated_account_name: string | null;
  readonly dedicated_account_currency: string | null;
  readonly dedicated_account_opening_state: "known" | "unknown" | null;
  readonly notes: string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface AllocationEntryJoinedRow {
  readonly id: string;
  readonly goal_id: string;
  readonly account_id: string;
  readonly account_name: string;
  readonly currency: string;
  readonly amount_minor: string;
  readonly allocated_on: string;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface AccountRowBasic {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: AccountKind;
  readonly currency: string;
  readonly opening_state: "known" | "unknown";
  readonly archived_at: Date | string | null;
}

const GOAL_SELECT_SQL = `
  SELECT
    g.id,
    g.workspace_id,
    g.scope_id,
    g.owner_user_id,
    g.visibility,
    g.name,
    g.target_minor::text AS target_minor,
    g.currency,
    g.target_on::text AS target_on,
    g.funding_mode,
    g.dedicated_account_id,
    da.name AS dedicated_account_name,
    da.currency AS dedicated_account_currency,
    da.opening_state AS dedicated_account_opening_state,
    g.notes,
    g.archived_at,
    g.created_at,
    g.updated_at,
    g.revision::text AS revision
  FROM public.goals AS g
  LEFT JOIN public.accounts AS da
    ON da.workspace_id = g.workspace_id
   AND da.scope_id = g.scope_id
   AND da.id = g.dedicated_account_id
`;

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

async function emitGoalAuditEvent(
  options: GoalAuditOptions,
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

function scheduleGoalAudit(
  tx: Tx,
  options: GoalAuditOptions,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  registerAfterCommit(tx, () => emitGoalAuditEvent(options, params));
}

async function getWorkspaceMeta(tx: Tx): Promise<WorkspaceMeta> {
  const res = await tx.client.query<{
    base_currency: string;
    timezone: string;
    country: string;
  }>(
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
      "Viewers cannot create, modify, allocate, archive, or delete goals",
      { code: "FORBIDDEN" },
    );
  }
  return caller;
}

async function assertGoalsModuleEnabled(tx: Tx): Promise<void> {
  const isEnabled = await enabled(tx, "goals");
  if (!isEnabled) {
    throw new ForbiddenError("Module 'goals' is disabled for this workspace", {
      code: "MODULE_DISABLED",
    });
  }
}

function normalizeNotes(notes: string | null | undefined): string | null {
  if (notes === undefined || notes === null) return null;
  const trimmed = notes.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 500) {
    throw new ValidationError("Notes must be at most 500 characters", {
      code: "INVALID_NOTES",
    });
  }
  assertNoCardSecretsInText(trimmed, "notes");
  return trimmed;
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "23505"
  );
}

// =============================================================================
// FX Quote Resolution Helpers (strictly outside DB write locks in prepare())
// =============================================================================

function readProvidedQuote(
  quotes: GoalReadOptions["quotes"],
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
    readonly providedQuotes?: GoalReadOptions["quotes"];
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

// =============================================================================
// Goal Valuation & Account Availability Helpers
// =============================================================================

async function evaluateGoalRow(
  tx: Tx,
  row: GoalJoinedRow,
  params: {
    readonly baseCurrency: SupportedCurrency;
    readonly asOf: Day;
    readonly quoteByCurrency: ReadonlyMap<SupportedCurrency, ResolvedQuoteEntry>;
    readonly onFxDay?: (day: Day, isForeign: boolean) => void;
  },
): Promise<GoalDto> {
  const goalCurrency = normalizeCurrency(row.currency);
  const targetMinor = assertPgBigInt(
    BigInt(row.target_minor),
    "goals.target_minor",
  );
  const targetConv = convertToBaseOrThrow(
    targetMinor,
    goalCurrency,
    params.baseCurrency,
    params.asOf,
    params.quoteByCurrency,
  );
  params.onFxDay?.(targetConv.fxEffectiveDay, goalCurrency !== params.baseCurrency);
  const targetBaseMinor = targetConv.baseMinor;

  const trailing = getTrailingCompletedMonths(params.asOf, 3);
  const trailingFrom = trailing[0]!.from;
  const trailingTo = trailing[trailing.length - 1]!.to;
  const trailingIndexByMonth = new Map<string, number>(
    trailing.map((m, idx) => [m.month, idx]),
  );

  let savedBaseMinor = 0n;
  let balanceUnknown = false;
  const monthlyBaseDeltas: [bigint, bigint, bigint] = [0n, 0n, 0n];
  const allocations: GoalAccountAllocationDto[] = [];

  if (row.funding_mode === "dedicated_account" && row.dedicated_account_id) {
    if (row.dedicated_account_opening_state === "unknown") {
      balanceUnknown = true;
    } else {
      const accMoney = await balance(tx, row.dedicated_account_id, params.asOf);
      const accCcy = normalizeCurrency(accMoney.currency);
      const balConv = convertToBaseOrThrow(
        accMoney.minor,
        accCcy,
        params.baseCurrency,
        params.asOf,
        params.quoteByCurrency,
      );
      params.onFxDay?.(
        balConv.fxEffectiveDay,
        accCcy !== params.baseCurrency && accMoney.minor !== 0n,
      );
      savedBaseMinor = balConv.baseMinor > 0n ? balConv.baseMinor : 0n;

      // Net posted transaction delta across trailing 3 completed calendar months
      const txDeltaRes = await tx.client.query<{
        ym: string;
        delta_minor: string;
      }>(
        `SELECT
           to_char(t.booked_on, 'YYYY-MM') AS ym,
           COALESCE(SUM(t.amount_minor), 0)::text AS delta_minor
         FROM public.transactions AS t
         JOIN public.accounts AS a
           ON a.workspace_id = t.workspace_id
          AND a.scope_id = t.scope_id
          AND a.id = t.account_id
         WHERE t.workspace_id = $1::uuid
           AND t.scope_id = $2::uuid
           AND t.account_id = $3::uuid
           AND t.status = 'posted'
           AND t.posting_kind = 'ordinary'
           AND t.booked_on >= GREATEST(a.opening_balance_on, $4::date)
           AND t.booked_on < $5::date
         GROUP BY to_char(t.booked_on, 'YYYY-MM')`,
        [
          row.workspace_id,
          row.scope_id,
          row.dedicated_account_id,
          trailingFrom,
          trailingTo,
        ],
      );

      for (const dRow of txDeltaRes.rows) {
        const idx = trailingIndexByMonth.get(dRow.ym);
        if (idx === undefined) continue;
        const deltaMinor = assertPgBigInt(
          BigInt(dRow.delta_minor),
          "dedicated account monthly delta",
        );
        const conv = convertToBaseOrThrow(
          deltaMinor,
          accCcy,
          params.baseCurrency,
          params.asOf,
          params.quoteByCurrency,
        );
        params.onFxDay?.(
          conv.fxEffectiveDay,
          accCcy !== params.baseCurrency && deltaMinor !== 0n,
        );
        monthlyBaseDeltas[idx] = assertPgBigInt(
          monthlyBaseDeltas[idx]! + conv.baseMinor,
          "goal monthly base delta",
        );
      }
    }
  } else {
    // Envelope mode: sum net allocations per account on or before `asOf`
    const allocRes = await tx.client.query<{
      account_id: string;
      account_name: string;
      account_currency: string;
      allocated_minor: string;
    }>(
      `SELECT
         al.account_id,
         a.name AS account_name,
         a.currency AS account_currency,
         COALESCE(SUM(al.amount_minor), 0)::text AS allocated_minor
       FROM public.allocations AS al
       JOIN public.accounts AS a
         ON a.workspace_id = al.workspace_id
        AND a.scope_id = al.scope_id
        AND a.id = al.account_id
       WHERE al.workspace_id = $1::uuid
         AND al.scope_id = $2::uuid
         AND al.goal_id = $3::uuid
         AND al.allocated_on <= $4::date
       GROUP BY al.account_id, a.name, a.currency
       HAVING COALESCE(SUM(al.amount_minor), 0) <> 0
       ORDER BY a.name ASC, al.account_id ASC`,
      [row.workspace_id, row.scope_id, row.id, params.asOf],
    );

    let totalEnvelopeBase = 0n;
    for (const aRow of allocRes.rows) {
      const accCcy = normalizeCurrency(aRow.account_currency);
      const allocMinor = assertPgBigInt(
        BigInt(aRow.allocated_minor),
        "goal account allocated_minor",
      );
      const conv = convertToBaseOrThrow(
        allocMinor,
        accCcy,
        params.baseCurrency,
        params.asOf,
        params.quoteByCurrency,
      );
      params.onFxDay?.(
        conv.fxEffectiveDay,
        accCcy !== params.baseCurrency && allocMinor !== 0n,
      );
      totalEnvelopeBase = assertPgBigInt(
        totalEnvelopeBase + conv.baseMinor,
        "goal savedBaseMinor",
      );
      allocations.push({
        accountId: aRow.account_id,
        accountName: aRow.account_name,
        currency: accCcy,
        allocatedMinor: allocMinor.toString(10),
        allocatedBaseMinor: conv.baseMinor.toString(10),
      });
    }
    savedBaseMinor = totalEnvelopeBase > 0n ? totalEnvelopeBase : 0n;

    // Trailing 3 completed calendar months net allocations for this envelope goal
    const paceRes = await tx.client.query<{
      ym: string;
      account_currency: string;
      delta_minor: string;
    }>(
      `SELECT
         to_char(al.allocated_on, 'YYYY-MM') AS ym,
         a.currency AS account_currency,
         COALESCE(SUM(al.amount_minor), 0)::text AS delta_minor
       FROM public.allocations AS al
       JOIN public.accounts AS a
         ON a.workspace_id = al.workspace_id
        AND a.scope_id = al.scope_id
        AND a.id = al.account_id
       WHERE al.workspace_id = $1::uuid
         AND al.scope_id = $2::uuid
         AND al.goal_id = $3::uuid
         AND al.allocated_on >= $4::date
         AND al.allocated_on < $5::date
       GROUP BY to_char(al.allocated_on, 'YYYY-MM'), a.currency`,
      [row.workspace_id, row.scope_id, row.id, trailingFrom, trailingTo],
    );

    for (const pRow of paceRes.rows) {
      const idx = trailingIndexByMonth.get(pRow.ym);
      if (idx === undefined) continue;
      const accCcy = normalizeCurrency(pRow.account_currency);
      const deltaMinor = assertPgBigInt(
        BigInt(pRow.delta_minor),
        "envelope monthly delta",
      );
      const conv = convertToBaseOrThrow(
        deltaMinor,
        accCcy,
        params.baseCurrency,
        params.asOf,
        params.quoteByCurrency,
      );
      params.onFxDay?.(
        conv.fxEffectiveDay,
        accCcy !== params.baseCurrency && deltaMinor !== 0n,
      );
      monthlyBaseDeltas[idx] = assertPgBigInt(
        monthlyBaseDeltas[idx]! + conv.baseMinor,
        "envelope monthly base delta",
      );
    }
  }

  const targetOn = row.target_on
    ? assertIsoDay(String(row.target_on).slice(0, 10))
    : null;
  const remainingMonths =
    targetOn !== null ? monthsUntilTarget(params.asOf, targetOn) : null;

  if (balanceUnknown) {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      scopeId: row.scope_id,
      ownerUserId: row.owner_user_id,
      visibility: row.visibility,
      name: row.name,
      targetMinor: targetMinor.toString(10),
      currency: goalCurrency,
      targetOn,
      fundingMode: row.funding_mode,
      dedicatedAccountId: row.dedicated_account_id,
      dedicatedAccountName: row.dedicated_account_name,
      dedicatedAccountCurrency: row.dedicated_account_currency
        ? normalizeCurrency(row.dedicated_account_currency)
        : null,
      notes: row.notes,
      baseCurrency: params.baseCurrency,
      balanceUnknown: true,
      targetBaseMinor: targetBaseMinor.toString(10),
      savedBaseMinor: null,
      remainingBaseMinor: null,
      progressBps: null,
      remainingMonths,
      requiredMonthlyBaseMinor: null,
      paceMonthlyBaseMinor: null,
      etaMonths: null,
      status: null,
      allocations,
      archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
      createdAt: toIsoInstant(row.created_at),
      updatedAt: toIsoInstant(row.updated_at),
      revision: BigInt(row.revision).toString(10),
    };
  }

  const paceMonthlyBaseMinor = computeGoalTrailingPace(monthlyBaseDeltas);
  const calc = goal(
    targetBaseMinor,
    savedBaseMinor,
    remainingMonths ?? 0,
    paceMonthlyBaseMinor,
  );
  const remainingBaseMinor =
    savedBaseMinor >= targetBaseMinor
      ? 0n
      : assertPgBigInt(targetBaseMinor - savedBaseMinor, "goal remainingBaseMinor");
  const progressBps = computeGoalProgressBps(savedBaseMinor, targetBaseMinor);
  const status = resolveGoalStatus({
    targetMinor: targetBaseMinor,
    savedMinor: savedBaseMinor,
    asOf: params.asOf,
    targetOn,
    paceMonthlyMinor: paceMonthlyBaseMinor,
    requiredMonthlyMinor: calc.monthly,
  });

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    targetMinor: targetMinor.toString(10),
    currency: goalCurrency,
    targetOn,
    fundingMode: row.funding_mode,
    dedicatedAccountId: row.dedicated_account_id,
    dedicatedAccountName: row.dedicated_account_name,
    dedicatedAccountCurrency: row.dedicated_account_currency
      ? normalizeCurrency(row.dedicated_account_currency)
      : null,
    notes: row.notes,
    baseCurrency: params.baseCurrency,
    balanceUnknown: false,
    targetBaseMinor: targetBaseMinor.toString(10),
    savedBaseMinor: savedBaseMinor.toString(10),
    remainingBaseMinor: remainingBaseMinor.toString(10),
    progressBps,
    remainingMonths,
    requiredMonthlyBaseMinor:
      calc.monthly !== null ? calc.monthly.toString(10) : null,
    paceMonthlyBaseMinor: paceMonthlyBaseMinor.toString(10),
    etaMonths: calc.etaMonths,
    status,
    allocations,
    archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

async function dedicatedAccountRequiresFx(
  tx: Tx,
  workspaceId: Id,
  scopeId: Id,
  accountId: Id,
  asOf: Day,
  trailingFrom: Day,
  trailingTo: Day,
): Promise<boolean> {
  const stateRes = await tx.client.query<{ opening_state: "known" | "unknown" }>(
    `SELECT opening_state FROM public.accounts WHERE id = $1::uuid LIMIT 1`,
    [accountId],
  );
  if (stateRes.rows[0]?.opening_state === "unknown") {
    return false;
  }
  const accBal = await balance(tx, accountId, asOf);
  if (accBal.minor !== 0n) {
    return true;
  }
  const deltaCheck = await tx.client.query<{ has_delta: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM public.transactions AS t
       JOIN public.accounts AS a
         ON a.workspace_id = t.workspace_id
        AND a.scope_id = t.scope_id
        AND a.id = t.account_id
       WHERE t.workspace_id = $1::uuid
         AND t.scope_id = $2::uuid
         AND t.account_id = $3::uuid
         AND t.status = 'posted'
         AND t.posting_kind = 'ordinary'
         AND t.booked_on >= GREATEST(a.opening_balance_on, $4::date)
         AND t.booked_on < $5::date
       GROUP BY to_char(t.booked_on, 'YYYY-MM')
       HAVING COALESCE(SUM(t.amount_minor), 0) <> 0
     ) AS has_delta`,
    [workspaceId, scopeId, accountId, trailingFrom, trailingTo],
  );
  return Boolean(deltaCheck.rows[0]?.has_delta);
}

async function collectRequiredForeignCurrenciesForGoals(
  tx: Tx,
  rows: readonly GoalJoinedRow[],
  baseCurrency: SupportedCurrency,
  asOf: Day,
): Promise<Set<SupportedCurrency>> {
  const foreign = new Set<SupportedCurrency>();
  if (rows.length === 0) return foreign;

  const trailing = getTrailingCompletedMonths(asOf, 3);
  const trailingFrom = trailing[0]!.from;
  const trailingTo = trailing[trailing.length - 1]!.to;
  const envelopeGoalIds: string[] = [];

  for (const row of rows) {
    const goalCcy = normalizeCurrency(row.currency);
    if (goalCcy !== baseCurrency) {
      foreign.add(goalCcy);
    }
    if (
      row.funding_mode === "dedicated_account" &&
      row.dedicated_account_id &&
      row.dedicated_account_currency
    ) {
      const accCcy = normalizeCurrency(row.dedicated_account_currency);
      if (accCcy !== baseCurrency) {
        const needsFx = await dedicatedAccountRequiresFx(
          tx,
          row.workspace_id,
          row.scope_id,
          row.dedicated_account_id,
          asOf,
          trailingFrom,
          trailingTo,
        );
        if (needsFx) {
          foreign.add(accCcy);
        }
      }
    } else if (row.funding_mode === "envelope") {
      envelopeGoalIds.push(row.id);
    }
  }

  if (envelopeGoalIds.length > 0) {
    const allocCcyRes = await tx.client.query<{ currency: string }>(
      `SELECT DISTINCT currency
       FROM (
         SELECT a.currency
         FROM public.allocations AS al
         JOIN public.accounts AS a
           ON a.workspace_id = al.workspace_id
          AND a.scope_id = al.scope_id
          AND a.id = al.account_id
         WHERE al.goal_id = ANY($1::uuid[])
           AND al.allocated_on <= $2::date
           AND a.currency <> $3::text
         GROUP BY al.goal_id, al.account_id, a.currency
         HAVING COALESCE(SUM(al.amount_minor), 0) <> 0
         UNION
         SELECT a.currency
         FROM public.allocations AS al
         JOIN public.accounts AS a
           ON a.workspace_id = al.workspace_id
          AND a.scope_id = al.scope_id
          AND a.id = al.account_id
         WHERE al.goal_id = ANY($1::uuid[])
           AND al.allocated_on >= $4::date
           AND al.allocated_on < $5::date
           AND a.currency <> $3::text
         GROUP BY al.goal_id, to_char(al.allocated_on, 'YYYY-MM'), a.currency
         HAVING COALESCE(SUM(al.amount_minor), 0) <> 0
       ) AS c`,
      [envelopeGoalIds, asOf, baseCurrency, trailingFrom, trailingTo],
    );
    for (const r of allocCcyRes.rows) {
      foreign.add(normalizeCurrency(r.currency));
    }
  }

  return foreign;
}

async function computeAccountAvailability(
  tx: Tx,
  account: AccountRowBasic,
  asOf: Day,
): Promise<GoalAccountAvailabilityDto> {
  const accMoney = await balance(tx, account.id, asOf);
  const dedRes = await tx.client.query<{ id: string; name: string }>(
    `SELECT id, name
     FROM public.goals
     WHERE workspace_id = $1::uuid
       AND dedicated_account_id = $2::uuid
       AND archived_at IS NULL
     LIMIT 1`,
    [account.workspace_id, account.id],
  );
  const dedicated = dedRes.rows[0] ?? null;

  const allocRes = await tx.client.query<{ total_allocated: string }>(
    `SELECT COALESCE(SUM(al.amount_minor), 0)::text AS total_allocated
     FROM public.allocations AS al
     JOIN public.goals AS g
       ON g.workspace_id = al.workspace_id
      AND g.scope_id = al.scope_id
      AND g.id = al.goal_id
     WHERE al.workspace_id = $1::uuid
       AND al.scope_id = $2::uuid
       AND al.account_id = $3::uuid
       AND al.allocated_on <= $4::date
       AND g.archived_at IS NULL
       AND g.funding_mode = 'envelope'`,
    [account.workspace_id, account.scope_id, account.id, asOf],
  );
  const allocatedMinor = assertPgBigInt(
    BigInt(allocRes.rows[0]?.total_allocated ?? "0"),
    "account allocatedMinor",
  );
  const unallocatedMinor = dedicated
    ? 0n
    : assertPgBigInt(accMoney.minor - allocatedMinor, "account unallocatedMinor");

  return {
    accountId: account.id,
    scopeId: account.scope_id,
    visibility: account.visibility,
    name: account.name,
    kind: account.kind,
    currency: normalizeCurrency(account.currency),
    balanceMinor: accMoney.minor.toString(10),
    allocatedMinor: allocatedMinor.toString(10),
    unallocatedMinor: unallocatedMinor.toString(10),
    dedicatedGoalId: dedicated?.id ?? null,
    dedicatedGoalName: dedicated?.name ?? null,
  };
}

async function loadEvaluatedGoalById(
  tx: Tx,
  goalId: Id,
  asOf: Day,
  options: GoalReadOptions = {},
): Promise<GoalDto> {
  if (!isUuid(goalId)) {
    throw new ValidationError("Invalid goal id: expected UUID", {
      code: "INVALID_GOAL_ID",
    });
  }
  const meta = await getWorkspaceMeta(tx);
  const res = await tx.client.query<GoalJoinedRow>(
    `${GOAL_SELECT_SQL}
     WHERE g.id = $1::uuid
     LIMIT 1`,
    [goalId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Goal not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const foreignCurrencies = await collectRequiredForeignCurrenciesForGoals(
    tx,
    [row],
    meta.baseCurrency,
    asOf,
  );
  const quoteByCurrency = await resolveCachedFixingQuotes(tx, {
    scopeIds: [row.scope_id],
    baseCurrency: meta.baseCurrency,
    valuationDate: asOf,
    lookbackDays: options.lookbackDays ?? DEFAULT_IMPACT_FX_LOOKBACK_DAYS,
    foreignCurrencies,
    providedQuotes: options.quotes,
  });

  return evaluateGoalRow(tx, row, {
    baseCurrency: meta.baseCurrency,
    asOf,
    quoteByCurrency,
  });
}

function mapAllocationEntryDto(
  row: AllocationEntryJoinedRow,
): GoalAllocationEntryDto {
  return {
    id: row.id,
    goalId: row.goal_id,
    accountId: row.account_id,
    accountName: row.account_name,
    currency: normalizeCurrency(row.currency),
    amountMinor: assertPgBigInt(
      BigInt(row.amount_minor),
      "allocations.amount_minor",
    ).toString(10),
    allocatedOn: assertIsoDay(String(row.allocated_on).slice(0, 10)),
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(10),
  };
}

// =============================================================================
// 1. Read Operations (RLS-scoped, readable even when goals module is disabled)
// =============================================================================

export async function listGoals(
  tx: Tx,
  query: ListGoalsQueryDto = {},
  options: GoalReadOptions = {},
): Promise<ListGoalsResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const caller = await readCallerContext(tx);
  const view: View = parseViewParam(query.view, "all");
  const asOf = query.asOf
    ? assertIsoDay(query.asOf)
    : getTodayInTimeZone(meta.timezone);
  const includeArchived = query.includeArchived === "true";
  const scopeIds = await visibleScopes(tx, view);
  const moduleEnabled = await enabled(tx, "goals");
  const canWrite = caller.role === "owner" || caller.role === "member";

  if (scopeIds.length === 0) {
    return {
      view,
      asOf,
      fxEffectiveDay: asOf,
      baseCurrency: meta.baseCurrency,
      moduleEnabled,
      canWrite,
      summary: {
        totalGoalsCount: 0,
        activeGoalsCount: 0,
        completedGoalsCount: 0,
        overdueGoalsCount: 0,
        unknownBalanceGoalsCount: 0,
        totalTargetBaseMinor: "0",
        totalSavedBaseMinor: "0",
        totalRemainingBaseMinor: "0",
        earmarkedInExistingAccounts: true,
      },
      goals: [],
      accounts: [],
    };
  }

  const goalsRes = await tx.client.query<GoalJoinedRow>(
    `${GOAL_SELECT_SQL}
     WHERE g.scope_id = ANY($1::uuid[])
       AND ($2::boolean OR g.archived_at IS NULL)
     ORDER BY g.archived_at NULLS FIRST, g.created_at ASC, g.id ASC`,
    [scopeIds, includeArchived],
  );

  const foreignCurrencies = await collectRequiredForeignCurrenciesForGoals(
    tx,
    goalsRes.rows,
    meta.baseCurrency,
    asOf,
  );
  const quoteByCurrency = await resolveCachedFixingQuotes(tx, {
    scopeIds,
    baseCurrency: meta.baseCurrency,
    valuationDate: asOf,
    lookbackDays: options.lookbackDays ?? DEFAULT_IMPACT_FX_LOOKBACK_DAYS,
    foreignCurrencies,
    providedQuotes: options.quotes,
  });

  let earliestFxDay: Day | null = null;
  const noteFxDay = (day: Day, isForeign: boolean): void => {
    if (!isForeign) return;
    if (earliestFxDay === null || day < earliestFxDay) {
      earliestFxDay = day;
    }
  };

  const goals: GoalDto[] = [];
  for (const row of goalsRes.rows) {
    goals.push(
      await evaluateGoalRow(tx, row, {
        baseCurrency: meta.baseCurrency,
        asOf,
        quoteByCurrency,
        onFxDay: noteFxDay,
      }),
    );
  }

  const activeGoals = goals.filter((g) => g.archivedAt === null);
  let totalTargetBase = 0n;
  let totalSavedBase = 0n;
  let totalRemainingBase = 0n;
  let completedGoalsCount = 0;
  let overdueGoalsCount = 0;
  let unknownBalanceGoalsCount = 0;

  for (const g of activeGoals) {
    totalTargetBase = assertPgBigInt(
      totalTargetBase + BigInt(g.targetBaseMinor),
      "goals summary target",
    );
    if (g.balanceUnknown || g.savedBaseMinor === null || g.remainingBaseMinor === null) {
      unknownBalanceGoalsCount += 1;
    } else {
      totalSavedBase = assertPgBigInt(
        totalSavedBase + BigInt(g.savedBaseMinor),
        "goals summary saved",
      );
      totalRemainingBase = assertPgBigInt(
        totalRemainingBase + BigInt(g.remainingBaseMinor),
        "goals summary remaining",
      );
    }
    if (g.status === "completed") completedGoalsCount += 1;
    if (g.status === "overdue") overdueGoalsCount += 1;
  }

  // Visible active accounts with known opening balance, allocated, unallocated & dedicated link
  const accountsRes = await tx.client.query<AccountRowBasic>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, kind, currency, opening_state, archived_at
     FROM public.accounts
     WHERE scope_id = ANY($1::uuid[])
       AND archived_at IS NULL
       AND opening_state = 'known'
     ORDER BY created_at ASC, id ASC`,
    [scopeIds],
  );

  const accounts: GoalAccountAvailabilityDto[] = [];
  for (const accRow of accountsRes.rows) {
    accounts.push(await computeAccountAvailability(tx, accRow, asOf));
  }

  return {
    view,
    asOf,
    fxEffectiveDay: earliestFxDay ?? asOf,
    baseCurrency: meta.baseCurrency,
    moduleEnabled,
    canWrite,
    summary: {
      totalGoalsCount: goals.length,
      activeGoalsCount: activeGoals.length,
      completedGoalsCount,
      overdueGoalsCount,
      unknownBalanceGoalsCount,
      totalTargetBaseMinor: totalTargetBase.toString(10),
      totalSavedBaseMinor: totalSavedBase.toString(10),
      totalRemainingBaseMinor: totalRemainingBase.toString(10),
      earmarkedInExistingAccounts: true,
    },
    goals,
    accounts,
  };
}

export async function getGoalDetail(
  tx: Tx,
  goalId: Id,
  query: GetGoalQueryDto = {},
  options: GoalReadOptions = {},
): Promise<GoalDetailResponseDto> {
  const meta = await getWorkspaceMeta(tx);
  const asOf = query.asOf
    ? assertIsoDay(query.asOf)
    : getTodayInTimeZone(meta.timezone);
  const evaluated = await loadEvaluatedGoalById(tx, goalId, asOf, options);

  const historyRes = await tx.client.query<AllocationEntryJoinedRow>(
    `SELECT
       al.id,
       al.goal_id,
       al.account_id,
       a.name AS account_name,
       a.currency,
       al.amount_minor::text AS amount_minor,
       al.allocated_on::text AS allocated_on,
       al.notes,
       al.created_at,
       al.revision::text AS revision
     FROM public.allocations AS al
     JOIN public.accounts AS a
       ON a.workspace_id = al.workspace_id
      AND a.scope_id = al.scope_id
      AND a.id = al.account_id
     WHERE al.goal_id = $1::uuid
     ORDER BY al.allocated_on DESC, al.created_at DESC, al.id ASC
     LIMIT 200`,
    [goalId],
  );

  return {
    goal: evaluated,
    history: historyRes.rows.map(mapAllocationEntryDto),
  };
}

// =============================================================================
// 2. Mutations (Canonical Lock Order: accounts FOR UPDATE -> goals FOR UPDATE)
// =============================================================================

async function assertAccountAvailableForDedication(
  tx: Tx,
  account: AccountRowBasic,
  excludeGoalId?: Id,
): Promise<void> {
  if (account.archived_at !== null) {
    throw new ConflictError("Cannot link a goal to an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }
  if (account.opening_state === "unknown") {
    throw new ConflictError(
      "Cannot link a goal to an account whose opening balance is unknown",
      { code: "ACCOUNT_OPENING_BALANCE_UNKNOWN" },
    );
  }

  const existingDed = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.goals
     WHERE workspace_id = $1::uuid
       AND dedicated_account_id = $2::uuid
       AND archived_at IS NULL
       AND ($3::uuid IS NULL OR id <> $3::uuid)
     LIMIT 1`,
    [account.workspace_id, account.id, excludeGoalId ?? null],
  );
  if (existingDed.rows.length > 0) {
    throw new ConflictError(
      "This account is already dedicated to another active savings goal",
      { code: "ACCOUNT_ALREADY_DEDICATED" },
    );
  }

  const envCheck = await tx.client.query<{ net_allocated: string }>(
    `SELECT COALESCE(SUM(al.amount_minor), 0)::text AS net_allocated
     FROM public.allocations AS al
     JOIN public.goals AS g
       ON g.workspace_id = al.workspace_id
      AND g.scope_id = al.scope_id
      AND g.id = al.goal_id
     WHERE al.workspace_id = $1::uuid
       AND al.scope_id = $2::uuid
       AND al.account_id = $3::uuid
       AND g.archived_at IS NULL
       AND g.funding_mode = 'envelope'`,
    [account.workspace_id, account.scope_id, account.id],
  );
  const netAllocated = BigInt(envCheck.rows[0]?.net_allocated ?? "0");
  if (netAllocated > 0n) {
    throw new ConflictError(
      "Release active envelope allocations on this account before dedicating it to a single goal",
      { code: "ACCOUNT_HAS_ENVELOPE_ALLOCATIONS" },
    );
  }
}

export async function createGoal(
  tx: Tx,
  ctx: Ctx,
  input: CreateGoalBodyDto,
  options: GoalAuditOptions & GoalReadOptions = {},
): Promise<GoalDto> {
  const name = input.name.trim();
  if (name.length === 0 || name.length > 120) {
    throw new ValidationError("Goal name must be between 1 and 120 characters", {
      code: "INVALID_NAME",
    });
  }
  assertNoCardSecretsInText(name, "name");

  const targetMinor = assertPgBigInt(BigInt(input.targetMinor), "goal targetMinor");
  if (targetMinor <= 0n) {
    throw new ValidationError("Goal targetMinor must be strictly positive", {
      code: "INVALID_GOAL_TARGET",
    });
  }
  const currency = normalizeCurrency(input.currency);
  const targetOn =
    input.targetOn !== undefined && input.targetOn !== null
      ? assertIsoDay(input.targetOn)
      : null;
  const fundingMode: GoalFundingMode = input.fundingMode ?? "envelope";
  if (!isGoalFundingMode(fundingMode)) {
    throw new ValidationError("Invalid goal funding mode", {
      code: "INVALID_FUNDING_MODE",
    });
  }
  const dedicatedAccountId = input.dedicatedAccountId ?? null;
  if (fundingMode === "dedicated_account" && dedicatedAccountId === null) {
    throw new ValidationError(
      "dedicatedAccountId is required when fundingMode is 'dedicated_account'",
      { code: "DEDICATED_ACCOUNT_REQUIRED" },
    );
  }
  if (fundingMode === "envelope" && dedicatedAccountId !== null) {
    throw new ValidationError(
      "dedicatedAccountId must be null when fundingMode is 'envelope'",
      { code: "INVALID_FUNDING_MODE" },
    );
  }
  const notes = normalizeNotes(input.notes);

  const caller = await assertWriterRole(tx);
  await assertGoalsModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);

  let targetScope: Scope;
  if (dedicatedAccountId !== null) {
    if (!isUuid(dedicatedAccountId)) {
      throw new ValidationError("Invalid dedicatedAccountId: expected UUID", {
        code: "INVALID_ACCOUNT_ID",
      });
    }
    // Canonical lock order: lock accounts row FOR UPDATE FIRST
    const accRes = await tx.client.query<AccountRowBasic>(
      `SELECT
         id, workspace_id, scope_id, owner_user_id, visibility,
         name, kind, currency, opening_state, archived_at
       FROM public.accounts
       WHERE id = $1::uuid
       LIMIT 1
       FOR UPDATE`,
      [dedicatedAccountId],
    );
    const acc = accRes.rows[0];
    if (!acc) {
      throw new NotFoundError("Dedicated account not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (input.visibility !== undefined && input.visibility !== acc.visibility) {
      throw new ValidationError(
        "Goal visibility must match the dedicated account scope",
        { code: "SCOPE_MISMATCH" },
      );
    }
    await assertAccountAvailableForDedication(tx, acc);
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

  let insertedId: string;
  try {
    const inserted = await tx.client.query<{ id: string }>(
      `INSERT INTO public.goals (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         name,
         target_minor,
         currency,
         target_on,
         funding_mode,
         dedicated_account_id,
         notes
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::text,
         $6::bigint,
         $7::text,
         $8::date,
         $9::text,
         $10::uuid,
         $11::text
       )
       RETURNING id`,
      [
        targetScope.workspace_id,
        targetScope.scope_id,
        targetScope.owner_user_id,
        targetScope.visibility,
        name,
        targetMinor.toString(10),
        currency,
        targetOn,
        fundingMode,
        dedicatedAccountId,
        notes,
      ],
    );
    insertedId = inserted.rows[0]!.id;
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new ConflictError(
        "This account is already dedicated to another active savings goal",
        { code: "ACCOUNT_ALREADY_DEDICATED", cause: err },
      );
    }
    throw err;
  }

  scheduleGoalAudit(tx, options, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.GOAL_CREATE,
    result: "success",
    scope: targetScope,
  });

  const today = getTodayInTimeZone(meta.timezone);
  return loadEvaluatedGoalById(tx, insertedId, today, options);
}

export async function updateGoal(
  tx: Tx,
  goalId: Id,
  input: UpdateGoalBodyDto,
  options: GoalAuditOptions & GoalReadOptions = {},
): Promise<GoalDto> {
  if (!isUuid(goalId)) {
    throw new ValidationError("Invalid goal id: expected UUID", {
      code: "INVALID_GOAL_ID",
    });
  }

  const caller = await assertWriterRole(tx);
  await assertGoalsModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);

  // Canonical lock order: lock target dedicated account FIRST if one is provided
  let lockedNewDedicatedAcc: AccountRowBasic | null = null;
  if (
    input.dedicatedAccountId !== undefined &&
    input.dedicatedAccountId !== null
  ) {
    if (!isUuid(input.dedicatedAccountId)) {
      throw new ValidationError("Invalid dedicatedAccountId: expected UUID", {
        code: "INVALID_ACCOUNT_ID",
      });
    }
    const accRes = await tx.client.query<AccountRowBasic>(
      `SELECT
         id, workspace_id, scope_id, owner_user_id, visibility,
         name, kind, currency, opening_state, archived_at
       FROM public.accounts
       WHERE id = $1::uuid
       LIMIT 1
       FOR UPDATE`,
      [input.dedicatedAccountId],
    );
    lockedNewDedicatedAcc = accRes.rows[0] ?? null;
    if (!lockedNewDedicatedAcc) {
      throw new NotFoundError("Dedicated account not found in active scope", {
        code: "NOT_FOUND",
      });
    }
  }

  // Lock goal row SECOND
  const existingRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    name: string;
    target_minor: string;
    currency: string;
    target_on: string | null;
    funding_mode: GoalFundingMode;
    dedicated_account_id: string | null;
    notes: string | null;
    archived_at: Date | string | null;
    revision: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, target_minor::text AS target_minor, currency,
       target_on::text AS target_on, funding_mode, dedicated_account_id,
       notes, archived_at, revision::text AS revision
     FROM public.goals
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [goalId],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Goal not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (existing.archived_at !== null) {
    throw new ConflictError("Cannot update an archived goal; unarchive it first", {
      code: "GOAL_ARCHIVED",
    });
  }

  const expectedRevision = assertPgBigInt(
    BigInt(input.revision),
    "goal expected revision",
  );
  if (BigInt(existing.revision) !== expectedRevision) {
    throw new ConflictError("Goal revision mismatch; reload and retry", {
      code: "REVISION_CONFLICT",
    });
  }

  const nextName =
    input.name !== undefined ? input.name.trim() : existing.name;
  if (nextName.length === 0 || nextName.length > 120) {
    throw new ValidationError("Goal name must be between 1 and 120 characters", {
      code: "INVALID_NAME",
    });
  }
  assertNoCardSecretsInText(nextName, "name");

  const nextTargetMinor =
    input.targetMinor !== undefined
      ? assertPgBigInt(BigInt(input.targetMinor), "goal targetMinor")
      : BigInt(existing.target_minor);
  if (nextTargetMinor <= 0n) {
    throw new ValidationError("Goal targetMinor must be strictly positive", {
      code: "INVALID_GOAL_TARGET",
    });
  }

  const nextCurrency =
    input.currency !== undefined
      ? normalizeCurrency(input.currency)
      : normalizeCurrency(existing.currency);

  const nextTargetOn =
    input.targetOn !== undefined
      ? input.targetOn !== null
        ? assertIsoDay(input.targetOn)
        : null
      : existing.target_on
        ? assertIsoDay(String(existing.target_on).slice(0, 10))
        : null;

  const nextNotes =
    input.notes !== undefined ? normalizeNotes(input.notes) : existing.notes;

  const nextFundingMode: GoalFundingMode =
    input.fundingMode ?? existing.funding_mode;
  if (
    nextFundingMode === "envelope" &&
    input.dedicatedAccountId !== undefined &&
    input.dedicatedAccountId !== null
  ) {
    throw new ValidationError(
      "dedicatedAccountId must be null when fundingMode is 'envelope'",
      { code: "INVALID_FUNDING_MODE" },
    );
  }
  let nextDedicatedAccountId: string | null =
    nextFundingMode === "envelope"
      ? null
      : input.dedicatedAccountId !== undefined
        ? input.dedicatedAccountId
        : existing.dedicated_account_id;

  if (nextFundingMode === "dedicated_account") {
    if (nextDedicatedAccountId === null) {
      throw new ValidationError(
        "dedicatedAccountId is required when fundingMode is 'dedicated_account'",
        { code: "DEDICATED_ACCOUNT_REQUIRED" },
      );
    }
    // Switching from envelope -> dedicated_account requires zero remaining envelope allocations on this goal
    if (existing.funding_mode === "envelope") {
      const ownAllocRes = await tx.client.query<{ net_minor: string }>(
        `SELECT COALESCE(SUM(amount_minor), 0)::text AS net_minor
         FROM public.allocations
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND goal_id = $3::uuid`,
        [existing.workspace_id, existing.scope_id, existing.id],
      );
      if (BigInt(ownAllocRes.rows[0]?.net_minor ?? "0") !== 0n) {
        throw new ConflictError(
          "Release all envelope allocations on this goal before switching to a dedicated account",
          { code: "GOAL_HAS_ACTIVE_ALLOCATIONS" },
        );
      }
    }

    if (
      lockedNewDedicatedAcc !== null &&
      nextDedicatedAccountId !== existing.dedicated_account_id
    ) {
      if (
        lockedNewDedicatedAcc.workspace_id !== existing.workspace_id ||
        lockedNewDedicatedAcc.scope_id !== existing.scope_id ||
        lockedNewDedicatedAcc.owner_user_id !== existing.owner_user_id ||
        lockedNewDedicatedAcc.visibility !== existing.visibility
      ) {
        throw new ValidationError(
          "Dedicated account must belong to the exact same scope as the goal",
          { code: "SCOPE_MISMATCH" },
        );
      }
      await assertAccountAvailableForDedication(
        tx,
        lockedNewDedicatedAcc,
        existing.id,
      );
    }
  } else {
    nextDedicatedAccountId = null;
  }

  try {
    await tx.client.query(
      `UPDATE public.goals
       SET name = $2::text,
           target_minor = $3::bigint,
           currency = $4::text,
           target_on = $5::date,
           funding_mode = $6::text,
           dedicated_account_id = $7::uuid,
           notes = $8::text,
           updated_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid`,
      [
        existing.id,
        nextName,
        nextTargetMinor.toString(10),
        nextCurrency,
        nextTargetOn,
        nextFundingMode,
        nextDedicatedAccountId,
        nextNotes,
      ],
    );
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new ConflictError(
        "This account is already dedicated to another active savings goal",
        { code: "ACCOUNT_ALREADY_DEDICATED", cause: err },
      );
    }
    throw err;
  }

  scheduleGoalAudit(tx, options, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.GOAL_UPDATE,
    result: "success",
    scope: {
      workspace_id: existing.workspace_id,
      scope_id: existing.scope_id,
      owner_user_id: existing.owner_user_id,
      visibility: existing.visibility,
    },
  });

  const today = getTodayInTimeZone(meta.timezone);
  return loadEvaluatedGoalById(tx, existing.id, today, options);
}

/**
 * Allocates (`amountMinor > 0`) or releases (`amountMinor < 0`) envelope funds
 * between an account and an active `envelope`-mode goal.
 *
 * CRITICAL CONCURRENCY LOCK:
 * Locks the source `public.accounts` row (`FOR UPDATE`) FIRST inside the DB
 * transaction BEFORE reading the account balance and summing existing envelope
 * allocations across active goals. Under concurrent requests (e.g. 70 + 70
 * against 100), PostgreSQL serializes on the account row lock so at most one
 * succeeds and total allocations NEVER exceed the account balance.
 */
export async function allocateToGoal(
  tx: Tx,
  goalId: Id,
  input: CreateGoalAllocationBodyDto,
  options: GoalAuditOptions & GoalReadOptions = {},
): Promise<GoalAllocationResponseDto> {
  if (!isUuid(goalId)) {
    throw new ValidationError("Invalid goal id: expected UUID", {
      code: "INVALID_GOAL_ID",
    });
  }
  if (!isUuid(input.accountId)) {
    throw new ValidationError("Invalid accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  const amountMinor = assertPgBigInt(
    BigInt(input.amountMinor),
    "allocation amountMinor",
  );
  if (amountMinor === 0n) {
    throw new ValidationError("Allocation amountMinor must be non-zero", {
      code: "INVALID_AMOUNT",
    });
  }
  const notes = normalizeNotes(input.notes);

  const caller = await assertWriterRole(tx);
  await assertGoalsModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);
  const today = getTodayInTimeZone(meta.timezone);
  const allocatedOn = input.allocatedOn
    ? assertIsoDay(input.allocatedOn)
    : today;
  if (allocatedOn > today) {
    throw new ValidationError("Allocation date cannot be in the future", {
      code: "INVALID_ALLOCATION_DATE",
    });
  }

  // 1. Canonical lock order: LOCK source account row FOR UPDATE FIRST!
  const accRes = await tx.client.query<AccountRowBasic>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, kind, currency, opening_state, archived_at
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [input.accountId],
  );
  const account = accRes.rows[0];
  if (!account) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (account.archived_at !== null) {
    throw new ConflictError("Cannot allocate funds from an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }
  if (account.opening_state === "unknown" && amountMinor > 0n) {
    throw new ConflictError(
      "Cannot allocate funds from an account whose opening balance is unknown",
      { code: "ACCOUNT_OPENING_BALANCE_UNKNOWN" },
    );
  }

  // 2. LOCK target goal row FOR UPDATE SECOND!
  const goalRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    funding_mode: GoalFundingMode;
    archived_at: Date | string | null;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       funding_mode, archived_at
     FROM public.goals
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [goalId],
  );
  const goalRow = goalRes.rows[0];
  if (!goalRow) {
    throw new NotFoundError("Goal not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (goalRow.archived_at !== null) {
    throw new ConflictError("Cannot allocate funds to an archived goal", {
      code: "GOAL_ARCHIVED",
    });
  }
  if (goalRow.funding_mode !== "envelope") {
    throw new ConflictError(
      "Manual envelope allocations are only allowed for goals in 'envelope' funding mode",
      { code: "GOAL_NOT_ENVELOPE" },
    );
  }
  if (
    account.workspace_id !== goalRow.workspace_id ||
    account.scope_id !== goalRow.scope_id ||
    account.owner_user_id !== goalRow.owner_user_id ||
    account.visibility !== goalRow.visibility
  ) {
    throw new ValidationError(
      "Source account and goal must belong to the exact same scope",
      { code: "SCOPE_MISMATCH" },
    );
  }

  // 3. Reject allocating from an account already dedicated exclusively to a goal
  const dedCheck = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.goals
     WHERE workspace_id = $1::uuid
       AND dedicated_account_id = $2::uuid
       AND archived_at IS NULL
     LIMIT 1`,
    [account.workspace_id, account.id],
  );
  if (dedCheck.rows.length > 0) {
    throw new ConflictError(
      "This account is dedicated exclusively to a goal and cannot be used for envelope allocations",
      { code: "ACCOUNT_DEDICATED_TO_GOAL" },
    );
  }

  // 4. Under the held account FOR UPDATE lock, read fresh balance & sum all active envelope allocations
  // (write-time invariant intentionally sums across all allocation dates so cross-date over-allocation is impossible)
  const balanceDay = today;
  const accountBalance =
    account.opening_state === "unknown"
      ? { minor: 0n, currency: normalizeCurrency(account.currency) }
      : await balance(tx, account.id, balanceDay);

  const allocSumRes = await tx.client.query<{
    total_allocated_minor: string;
    goal_allocated_minor: string;
  }>(
    `SELECT
       COALESCE(SUM(al.amount_minor), 0)::text AS total_allocated_minor,
       COALESCE(SUM(CASE WHEN al.goal_id = $4::uuid THEN al.amount_minor ELSE 0 END), 0)::text AS goal_allocated_minor
     FROM public.allocations AS al
     JOIN public.goals AS g
       ON g.workspace_id = al.workspace_id
      AND g.scope_id = al.scope_id
      AND g.id = al.goal_id
     WHERE al.workspace_id = $1::uuid
       AND al.scope_id = $2::uuid
       AND al.account_id = $3::uuid
       AND g.archived_at IS NULL
       AND g.funding_mode = 'envelope'`,
    [account.workspace_id, account.scope_id, account.id, goalRow.id],
  );

  const totalAllocatedMinor = assertPgBigInt(
    BigInt(allocSumRes.rows[0]?.total_allocated_minor ?? "0"),
    "total_allocated_minor",
  );
  const goalAllocatedMinor = assertPgBigInt(
    BigInt(allocSumRes.rows[0]?.goal_allocated_minor ?? "0"),
    "goal_allocated_minor",
  );

  if (amountMinor > 0n) {
    const nextTotalAllocated = assertPgBigInt(
      totalAllocatedMinor + amountMinor,
      "next_total_allocated",
    );
    if (
      accountBalance.minor <= 0n ||
      nextTotalAllocated > accountBalance.minor
    ) {
      throw new ConflictError(
        "Insufficient unallocated balance on this account for the requested goal allocation",
        { code: "INSUFFICIENT_UNALLOCATED_BALANCE" },
      );
    }
  } else {
    const nextGoalAllocated = assertPgBigInt(
      goalAllocatedMinor + amountMinor,
      "next_goal_allocated",
    );
    if (nextGoalAllocated < 0n) {
      throw new ConflictError(
        "Cannot release more than currently allocated from this account to this goal",
        { code: "INSUFFICIENT_GOAL_ALLOCATION" },
      );
    }
  }

  const targetScope: Scope = {
    workspace_id: goalRow.workspace_id,
    scope_id: goalRow.scope_id,
    owner_user_id: goalRow.owner_user_id,
    visibility: goalRow.visibility,
  };
  await assertScope(tx, targetScope);

  const inserted = await tx.client.query<{
    id: string;
    goal_id: string;
    account_id: string;
    amount_minor: string;
    allocated_on: string;
    notes: string | null;
    created_at: Date | string;
    revision: string;
  }>(
    `INSERT INTO public.allocations (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       goal_id,
       account_id,
       amount_minor,
       allocated_on,
       notes
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::uuid,
       $7::bigint,
       $8::date,
       $9::text
     )
     RETURNING
       id,
       goal_id,
       account_id,
       amount_minor::text AS amount_minor,
       allocated_on::text AS allocated_on,
       notes,
       created_at,
       revision::text AS revision`,
    [
      targetScope.workspace_id,
      targetScope.scope_id,
      targetScope.owner_user_id,
      targetScope.visibility,
      goalRow.id,
      account.id,
      amountMinor.toString(10),
      allocatedOn,
      notes,
    ],
  );

  await tx.client.query(
    `UPDATE public.goals
     SET updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid`,
    [goalRow.id],
  );

  scheduleGoalAudit(tx, options, {
    actor: caller.userId,
    action:
      amountMinor > 0n
        ? AUDIT_ACTIONS.GOAL_ALLOCATION_CREATE
        : AUDIT_ACTIONS.GOAL_ALLOCATION_RELEASE,
    result: "success",
    scope: targetScope,
  });

  const insRow = inserted.rows[0]!;
  const allocation: GoalAllocationEntryDto = {
    id: insRow.id,
    goalId: insRow.goal_id,
    accountId: insRow.account_id,
    accountName: account.name,
    currency: normalizeCurrency(account.currency),
    amountMinor: BigInt(insRow.amount_minor).toString(10),
    allocatedOn: assertIsoDay(String(insRow.allocated_on).slice(0, 10)),
    notes: insRow.notes,
    createdAt: toIsoInstant(insRow.created_at),
    revision: BigInt(insRow.revision).toString(10),
  };

  const updatedGoal = await loadEvaluatedGoalById(
    tx,
    goalRow.id,
    balanceDay,
    options,
  );
  const accountAvail = await computeAccountAvailability(
    tx,
    account,
    balanceDay,
  );

  return {
    allocation,
    goal: updatedGoal,
    account: accountAvail,
  };
}

export async function archiveGoal(
  tx: Tx,
  goalId: Id,
  options: GoalAuditOptions &
    GoalReadOptions & { readonly expectedRevision?: bigint } = {},
): Promise<GoalDto> {
  if (!isUuid(goalId)) {
    throw new ValidationError("Invalid goal id: expected UUID", {
      code: "INVALID_GOAL_ID",
    });
  }

  const caller = await assertWriterRole(tx);
  await assertGoalsModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);
  const today = getTodayInTimeZone(meta.timezone);

  // Canonical lock order: peek the goal's immutable (workspace_id, scope_id)
  // and lock ALL accounts in that scope in ascending UUID order BEFORE locking
  // public.goals FOR UPDATE. This prevents AB-BA deadlocks (40P01) against
  // concurrent allocateToGoal() calls targeting a newly used account.
  const scopePeek = await tx.client.query<{
    workspace_id: string;
    scope_id: string;
  }>(
    `SELECT workspace_id, scope_id
     FROM public.goals
     WHERE id = $1::uuid
     LIMIT 1`,
    [goalId],
  );
  const peekedScope = scopePeek.rows[0];
  if (!peekedScope) {
    throw new NotFoundError("Goal not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  await tx.client.query(
    `SELECT id
     FROM public.accounts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
     ORDER BY id ASC
     FOR UPDATE`,
    [peekedScope.workspace_id, peekedScope.scope_id],
  );

  // Lock goal SECOND
  const goalRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    funding_mode: GoalFundingMode;
    archived_at: Date | string | null;
    revision: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       funding_mode, archived_at, revision::text AS revision
     FROM public.goals
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [goalId],
  );
  const existing = goalRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Goal not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (
    options.expectedRevision !== undefined &&
    BigInt(existing.revision) !== options.expectedRevision
  ) {
    throw new ConflictError("Goal revision mismatch; reload and retry", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: options.expectedRevision.toString(10),
        currentRevision: existing.revision,
      },
    });
  }

  if (existing.archived_at === null) {
    if (existing.funding_mode === "envelope") {
      // Insert balancing release rows for any non-zero per-account net allocations
      // so history remains auditable, funds are freed immediately, and unarchiving
      // never resurrects over-allocated balances.
      const netRes = await tx.client.query<{
        account_id: string;
        net_minor: string;
      }>(
        `SELECT account_id, COALESCE(SUM(amount_minor), 0)::text AS net_minor
         FROM public.allocations
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND goal_id = $3::uuid
         GROUP BY account_id
         HAVING COALESCE(SUM(amount_minor), 0) <> 0
         ORDER BY account_id ASC`,
        [existing.workspace_id, existing.scope_id, existing.id],
      );
      for (const row of netRes.rows) {
        const releaseMinor = assertPgBigInt(
          -BigInt(row.net_minor),
          "archive release minor",
        );
        await tx.client.query(
          `INSERT INTO public.allocations (
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             goal_id,
             account_id,
             amount_minor,
             allocated_on,
             notes
           )
           VALUES (
             $1::uuid,
             $2::uuid,
             $3::uuid,
             $4::text,
             $5::uuid,
             $6::uuid,
             $7::bigint,
             $8::date,
             $9::text
           )`,
          [
            existing.workspace_id,
            existing.scope_id,
            existing.owner_user_id,
            existing.visibility,
            existing.id,
            row.account_id,
            releaseMinor.toString(10),
            today,
            "Auto-released on goal archive",
          ],
        );
      }
    }

    await tx.client.query(
      `UPDATE public.goals
       SET archived_at = now(),
           updated_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid`,
      [existing.id],
    );

    scheduleGoalAudit(tx, options, {
      actor: caller.userId,
      action: AUDIT_ACTIONS.GOAL_ARCHIVE,
      result: "success",
      scope: {
        workspace_id: existing.workspace_id,
        scope_id: existing.scope_id,
        owner_user_id: existing.owner_user_id,
        visibility: existing.visibility,
      },
    });
  }

  return loadEvaluatedGoalById(tx, existing.id, today, options);
}

export async function unarchiveGoal(
  tx: Tx,
  goalId: Id,
  options: GoalAuditOptions &
    GoalReadOptions & { readonly expectedRevision?: bigint } = {},
): Promise<GoalDto> {
  if (!isUuid(goalId)) {
    throw new ValidationError("Invalid goal id: expected UUID", {
      code: "INVALID_GOAL_ID",
    });
  }

  const caller = await assertWriterRole(tx);
  await assertGoalsModuleEnabled(tx);
  const meta = await getWorkspaceMeta(tx);
  const today = getTodayInTimeZone(meta.timezone);

  // Pre-read dedicated_account_id so we preserve canonical lock order (accounts -> goals)
  const peekRes = await tx.client.query<{ dedicated_account_id: string | null }>(
    `SELECT dedicated_account_id
     FROM public.goals
     WHERE id = $1::uuid
     LIMIT 1`,
    [goalId],
  );
  const peekDedAccId = peekRes.rows[0]?.dedicated_account_id ?? null;

  let lockedDedAcc: AccountRowBasic | null = null;
  if (peekDedAccId !== null) {
    const accRes = await tx.client.query<AccountRowBasic>(
      `SELECT
         id, workspace_id, scope_id, owner_user_id, visibility,
         name, kind, currency, opening_state, archived_at
       FROM public.accounts
       WHERE id = $1::uuid
       LIMIT 1
       FOR UPDATE`,
      [peekDedAccId],
    );
    lockedDedAcc = accRes.rows[0] ?? null;
  }

  const goalRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    funding_mode: GoalFundingMode;
    dedicated_account_id: string | null;
    archived_at: Date | string | null;
    revision: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       funding_mode, dedicated_account_id, archived_at,
       revision::text AS revision
     FROM public.goals
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [goalId],
  );
  const existing = goalRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Goal not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (
    options.expectedRevision !== undefined &&
    BigInt(existing.revision) !== options.expectedRevision
  ) {
    throw new ConflictError("Goal revision mismatch; reload and retry", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: options.expectedRevision.toString(10),
        currentRevision: existing.revision,
      },
    });
  }

  if (existing.archived_at !== null) {
    if (
      existing.funding_mode === "dedicated_account" &&
      existing.dedicated_account_id !== null
    ) {
      if (
        !lockedDedAcc ||
        lockedDedAcc.id !== existing.dedicated_account_id
      ) {
        throw new ConflictError(
          "Dedicated account is no longer available; reload and retry",
          { code: "ACCOUNT_NOT_AVAILABLE" },
        );
      }
      await assertAccountAvailableForDedication(tx, lockedDedAcc, existing.id);
    }

    try {
      await tx.client.query(
        `UPDATE public.goals
         SET archived_at = NULL,
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid`,
        [existing.id],
      );
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ConflictError(
          "This account is already dedicated to another active savings goal",
          { code: "ACCOUNT_ALREADY_DEDICATED", cause: err },
        );
      }
      throw err;
    }

    scheduleGoalAudit(tx, options, {
      actor: caller.userId,
      action: AUDIT_ACTIONS.GOAL_UNARCHIVE,
      result: "success",
      scope: {
        workspace_id: existing.workspace_id,
        scope_id: existing.scope_id,
        owner_user_id: existing.owner_user_id,
        visibility: existing.visibility,
      },
    });
  }

  return loadEvaluatedGoalById(tx, existing.id, today, options);
}

export async function deleteGoal(
  tx: Tx,
  goalId: Id,
  options: GoalAuditOptions = {},
): Promise<void> {
  if (!isUuid(goalId)) {
    throw new ValidationError("Invalid goal id: expected UUID", {
      code: "INVALID_GOAL_ID",
    });
  }

  const caller = await assertWriterRole(tx);
  await assertGoalsModuleEnabled(tx);

  // Canonical lock order: peek immutable (workspace_id, scope_id) and lock ALL
  // accounts in that scope in ascending UUID order BEFORE locking public.goals FOR UPDATE.
  const scopePeek = await tx.client.query<{
    workspace_id: string;
    scope_id: string;
  }>(
    `SELECT workspace_id, scope_id
     FROM public.goals
     WHERE id = $1::uuid
     LIMIT 1`,
    [goalId],
  );
  const peekedScope = scopePeek.rows[0];
  if (!peekedScope) {
    throw new NotFoundError("Goal not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  await tx.client.query(
    `SELECT id
     FROM public.accounts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
     ORDER BY id ASC
     FOR UPDATE`,
    [peekedScope.workspace_id, peekedScope.scope_id],
  );

  const locked = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
  }>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility
     FROM public.goals
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [goalId],
  );
  const existing = locked.rows[0];
  if (!existing) {
    throw new NotFoundError("Goal not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  await tx.client.query(
    `DELETE FROM public.allocations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND goal_id = $3::uuid`,
    [existing.workspace_id, existing.scope_id, existing.id],
  );

  await tx.client.query(
    `DELETE FROM public.goals
     WHERE id = $1::uuid`,
    [existing.id],
  );

  scheduleGoalAudit(tx, options, {
    actor: caller.userId,
    action: AUDIT_ACTIONS.GOAL_DELETE,
    result: "success",
    scope: {
      workspace_id: existing.workspace_id,
      scope_id: existing.scope_id,
      owner_user_id: existing.owner_user_id,
      visibility: existing.visibility,
    },
  });
}

// =============================================================================
// 3. HTTP v1 Route Registration (Live FX strictly outside DB locks!)
// =============================================================================

interface GoalPatchFxOverlay {
  readonly currency?: string;
  readonly fundingMode?: GoalFundingMode;
  readonly dedicatedAccountId?: string | null;
}

async function prepareGoalsFx(params: {
  readonly view?: View;
  readonly goalId?: Id;
  readonly patchOverlay?: GoalPatchFxOverlay;
  readonly extraCurrencies?: readonly string[];
  readonly extraDedicatedAccountIds?: readonly Id[];
  readonly extraAllocationAccountIds?: readonly Id[];
  readonly allocationDate?: Day;
  readonly asOf?: Day;
  readonly includeArchived?: boolean;
  readonly requireModuleEnabled?: boolean;
  readonly recordMarketGaps: boolean;
  readonly fxOptions?: FixOptions;
  readonly withScope: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
}): Promise<{
  readonly asOf: Day;
  readonly quotes: Map<SupportedCurrency, Quote>;
}> {
  const pre = await params.withScope(async (rtx) => {
    const meta = await getWorkspaceMeta(rtx);
    const today = getTodayInTimeZone(meta.timezone);
    const asOf = params.asOf ? assertIsoDay(params.asOf) : today;

    // Short-circuit FX resolution on mutation routes when the goals module is
    // disabled so registerV1Route's module gate returns 403 MODULE_DISABLED
    // without leaking external FX lookups or returning 422 MISSING_FIX.
    if (params.requireModuleEnabled && !(await enabled(rtx, "goals"))) {
      return {
        asOf,
        baseCurrency: meta.baseCurrency,
        country: meta.country,
        uncached: [] as SupportedCurrency[],
      };
    }

    // Short-circuit FX resolution for future-dated envelope allocations so
    // allocateToGoal() rejects cleanly with 422 INVALID_ALLOCATION_DATE.
    if (
      params.allocationDate &&
      assertIsoDay(params.allocationDate) > today
    ) {
      return {
        asOf,
        baseCurrency: meta.baseCurrency,
        country: meta.country,
        uncached: [] as SupportedCurrency[],
      };
    }

    const scopeIds = await visibleScopes(rtx, params.view ?? "all");
    const trailing = getTrailingCompletedMonths(asOf, 3);
    const trailingFrom = trailing[0]!.from;
    const trailingTo = trailing[trailing.length - 1]!.to;

    const foreignSet = new Set<SupportedCurrency>();
    for (const rawCcy of params.extraCurrencies ?? []) {
      const ccy = normalizeCurrency(rawCcy);
      if (ccy !== meta.baseCurrency) foreignSet.add(ccy);
    }

    if ((params.extraDedicatedAccountIds ?? []).length > 0) {
      const dedAccRes = await rtx.client.query<{
        id: string;
        workspace_id: string;
        scope_id: string;
        currency: string;
      }>(
        `SELECT id, workspace_id, scope_id, currency
         FROM public.accounts
         WHERE id = ANY($1::uuid[])
           AND currency <> $2::text`,
        [[...(params.extraDedicatedAccountIds ?? [])], meta.baseCurrency],
      );
      for (const r of dedAccRes.rows) {
        const needsFx = await dedicatedAccountRequiresFx(
          rtx,
          r.workspace_id,
          r.scope_id,
          r.id,
          asOf,
          trailingFrom,
          trailingTo,
        );
        if (needsFx) {
          foreignSet.add(normalizeCurrency(r.currency));
        }
      }
    }

    if ((params.extraAllocationAccountIds ?? []).length > 0) {
      const accRes = await rtx.client.query<{ currency: string }>(
        `SELECT DISTINCT currency
         FROM public.accounts
         WHERE id = ANY($1::uuid[])
           AND currency <> $2::text`,
        [[...(params.extraAllocationAccountIds ?? [])], meta.baseCurrency],
      );
      for (const r of accRes.rows) {
        foreignSet.add(normalizeCurrency(r.currency));
      }
    }

    if (params.goalId && isUuid(params.goalId)) {
      const gRes = await rtx.client.query<GoalJoinedRow>(
        `${GOAL_SELECT_SQL}
         WHERE g.id = $1::uuid
         LIMIT 1`,
        [params.goalId],
      );
      let evalRows: GoalJoinedRow[] = gRes.rows;
      if (params.patchOverlay && gRes.rows.length > 0) {
        const baseRow = gRes.rows[0]!;
        const nextCurrency =
          params.patchOverlay.currency !== undefined
            ? normalizeCurrency(params.patchOverlay.currency)
            : baseRow.currency;
        const nextFundingMode: GoalFundingMode =
          params.patchOverlay.fundingMode ?? baseRow.funding_mode;
        const nextDedicatedAccountId =
          nextFundingMode === "envelope"
            ? null
            : params.patchOverlay.dedicatedAccountId !== undefined
              ? params.patchOverlay.dedicatedAccountId
              : baseRow.dedicated_account_id;

        let nextDedicatedAccountName = baseRow.dedicated_account_name;
        let nextDedicatedAccountCurrency = baseRow.dedicated_account_currency;
        let nextDedicatedAccountOpeningState =
          baseRow.dedicated_account_opening_state;
        if (nextDedicatedAccountId === null) {
          nextDedicatedAccountName = null;
          nextDedicatedAccountCurrency = null;
          nextDedicatedAccountOpeningState = null;
        } else if (nextDedicatedAccountId !== baseRow.dedicated_account_id) {
          const newAccRes = await rtx.client.query<{
            name: string;
            currency: string;
            opening_state: "known" | "unknown";
          }>(
            `SELECT name, currency, opening_state
             FROM public.accounts
             WHERE id = $1::uuid
             LIMIT 1`,
            [nextDedicatedAccountId],
          );
          nextDedicatedAccountName = newAccRes.rows[0]?.name ?? null;
          nextDedicatedAccountCurrency = newAccRes.rows[0]?.currency ?? null;
          nextDedicatedAccountOpeningState =
            newAccRes.rows[0]?.opening_state ?? null;
        }

        evalRows = [
          {
            ...baseRow,
            currency: nextCurrency,
            funding_mode: nextFundingMode,
            dedicated_account_id: nextDedicatedAccountId,
            dedicated_account_name: nextDedicatedAccountName,
            dedicated_account_currency: nextDedicatedAccountCurrency,
            dedicated_account_opening_state: nextDedicatedAccountOpeningState,
          },
        ];
      }
      const needed = await collectRequiredForeignCurrenciesForGoals(
        rtx,
        evalRows,
        meta.baseCurrency,
        asOf,
      );
      for (const ccy of needed) foreignSet.add(ccy);
    } else if (params.view !== undefined && scopeIds.length > 0) {
      const gRes = await rtx.client.query<GoalJoinedRow>(
        `${GOAL_SELECT_SQL}
         WHERE g.scope_id = ANY($1::uuid[])
           AND ($2::boolean OR g.archived_at IS NULL)`,
        [scopeIds, Boolean(params.includeArchived)],
      );
      const needed = await collectRequiredForeignCurrenciesForGoals(
        rtx,
        gRes.rows,
        meta.baseCurrency,
        asOf,
      );
      for (const ccy of needed) foreignSet.add(ccy);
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
        params.withScope((rtx) =>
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
          db: fxOptions.db ?? shortScopedDb,
          gapRecorder: resolvedGapRecorder,
        },
      );
      quotes.set(fromCcy, resolved);
    }
  }

  return { asOf: pre.asOf, quotes };
}

export function registerGoalRoutes(
  app: FastifyInstance,
  options: RegisterGoalRoutesOptions = {},
): void {
  const lookbackDays = options.fxOptions?.lookbackDays;

  // 1. List visible goals + progress in base currency + per-account availability
  registerV1Route(app, {
    method: "GET",
    path: "/goals",
    scope: "read:accounts",
    idempotent: false,
    summary:
      "List visible savings goals with base-currency progress, required monthly contribution, 3-month trailing pace ETA, and per-account unallocated balances",
    tags: ["goals"],
    querySchema: ListGoalsQuerySchema,
    responseSchema: ListGoalsResponseSchema,
    prepare: async ({ query, withScope: runScoped }) =>
      prepareGoalsFx({
        view: parseViewParam(query.view, "all"),
        ...(query.asOf ? { asOf: query.asOf } : {}),
        includeArchived: query.includeArchived === "true",
        recordMarketGaps: true,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ query, prepared, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        listGoals(
          tx,
          { ...query, asOf: prepared.asOf },
          {
            quotes: prepared.quotes,
            ...(lookbackDays !== undefined ? { lookbackDays } : {}),
          },
        ),
      );
      return { statusCode: 200, body };
    },
  });

  // 2. Get a single goal + allocation history
  registerV1Route(app, {
    method: "GET",
    path: "/goals/:id",
    scope: "read:accounts",
    idempotent: false,
    summary:
      "Inspect a single savings goal with base-currency progress and recent envelope allocation history",
    tags: ["goals"],
    paramsSchema: GoalIdParamsSchema,
    querySchema: GetGoalQuerySchema,
    responseSchema: GoalDetailResponseSchema,
    prepare: async ({ params, query, withScope: runScoped }) =>
      prepareGoalsFx({
        goalId: params.id,
        ...(query.asOf ? { asOf: query.asOf } : {}),
        recordMarketGaps: true,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ params, prepared, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        getGoalDetail(
          tx,
          params.id,
          { asOf: prepared.asOf },
          {
            quotes: prepared.quotes,
            ...(lookbackDays !== undefined ? { lookbackDays } : {}),
          },
        ),
      );
      return { statusCode: 200, body };
    },
  });

  // 3. Create goal (envelope or dedicated_account)
  registerV1Route(app, {
    method: "POST",
    path: "/goals",
    scope: "write:accounts",
    moduleKey: "goals",
    summary:
      "Create a savings goal in envelope mode or linked exclusively to an active same-scope dedicated account",
    tags: ["goals"],
    bodySchema: CreateGoalBodySchema,
    responseSchema: GoalResponseSchema,
    prepare: async ({ body, withScope: runScoped }) =>
      prepareGoalsFx({
        extraCurrencies: [body.currency],
        ...(body.fundingMode === "dedicated_account" && body.dedicatedAccountId
          ? { extraDedicatedAccountIds: [body.dedicatedAccountId] }
          : {}),
        requireModuleEnabled: true,
        recordMarketGaps: false,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ request, ctx, body, prepared, tx }) => {
      const meta = getRequestAuditMeta(request);
      const created = await createGoal(tx!, ctx, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
        quotes: prepared.quotes,
        ...(lookbackDays !== undefined ? { lookbackDays } : {}),
      });
      return { statusCode: 201, body: { goal: created } };
    },
  });

  // 4. Update goal
  registerV1Route(app, {
    method: "PATCH",
    path: "/goals/:id",
    scope: "write:accounts",
    moduleKey: "goals",
    summary:
      "Update goal metadata, target, deadline, or funding mode with optimistic revision locking",
    tags: ["goals"],
    paramsSchema: GoalIdParamsSchema,
    bodySchema: UpdateGoalBodySchema,
    responseSchema: GoalResponseSchema,
    prepare: async ({ params, body, withScope: runScoped }) =>
      prepareGoalsFx({
        goalId: params.id,
        patchOverlay: {
          ...(body.currency !== undefined ? { currency: body.currency } : {}),
          ...(body.fundingMode !== undefined
            ? { fundingMode: body.fundingMode }
            : {}),
          ...(body.dedicatedAccountId !== undefined
            ? { dedicatedAccountId: body.dedicatedAccountId }
            : {}),
        },
        requireModuleEnabled: true,
        recordMarketGaps: false,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ request, params, body, prepared, tx }) => {
      const meta = getRequestAuditMeta(request);
      const updated = await updateGoal(tx!, params.id, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
        quotes: prepared.quotes,
        ...(lookbackDays !== undefined ? { lookbackDays } : {}),
      });
      return { statusCode: 200, body: { goal: updated } };
    },
  });

  // 5. Allocate / release envelope funds (row-locked account FOR UPDATE)
  registerV1Route(app, {
    method: "POST",
    path: "/goals/:id/allocations",
    scope: "write:accounts",
    moduleKey: "goals",
    summary:
      "Allocate or release envelope funds for a goal under a row-level PostgreSQL FOR UPDATE lock on the source account to prevent double allocation",
    tags: ["goals"],
    paramsSchema: GoalIdParamsSchema,
    bodySchema: CreateGoalAllocationBodySchema,
    responseSchema: GoalAllocationResponseSchema,
    prepare: async ({ params, body, withScope: runScoped }) =>
      prepareGoalsFx({
        goalId: params.id,
        extraAllocationAccountIds: [body.accountId],
        ...(body.allocatedOn ? { allocationDate: body.allocatedOn } : {}),
        requireModuleEnabled: true,
        recordMarketGaps: false,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ request, params, body, prepared, tx }) => {
      const meta = getRequestAuditMeta(request);
      const result = await allocateToGoal(tx!, params.id, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
        quotes: prepared.quotes,
        ...(lookbackDays !== undefined ? { lookbackDays } : {}),
      });
      return { statusCode: 201, body: result };
    },
  });

  // 6. Archive goal (auto-releases remaining envelope allocations via balancing rows)
  registerV1Route(app, {
    method: "POST",
    path: "/goals/:id/archive",
    scope: "write:accounts",
    moduleKey: "goals",
    summary:
      "Archive a savings goal and release any active envelope allocations via auditable balancing rows",
    tags: ["goals"],
    paramsSchema: GoalIdParamsSchema,
    responseSchema: GoalResponseSchema,
    prepare: async ({ params, withScope: runScoped }) =>
      prepareGoalsFx({
        goalId: params.id,
        requireModuleEnabled: true,
        recordMarketGaps: false,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ request, params, prepared, tx }) => {
      const meta = getRequestAuditMeta(request);
      const archived = await archiveGoal(tx!, params.id, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
        quotes: prepared.quotes,
        ...(lookbackDays !== undefined ? { lookbackDays } : {}),
      });
      return { statusCode: 200, body: { goal: archived } };
    },
  });

  // 7. Unarchive goal
  registerV1Route(app, {
    method: "POST",
    path: "/goals/:id/unarchive",
    scope: "write:accounts",
    moduleKey: "goals",
    summary:
      "Restore a previously archived savings goal after verifying dedicated account availability",
    tags: ["goals"],
    paramsSchema: GoalIdParamsSchema,
    responseSchema: GoalResponseSchema,
    prepare: async ({ params, withScope: runScoped }) =>
      prepareGoalsFx({
        goalId: params.id,
        requireModuleEnabled: true,
        recordMarketGaps: false,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ request, params, prepared, tx }) => {
      const meta = getRequestAuditMeta(request);
      const restored = await unarchiveGoal(tx!, params.id, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...meta,
        quotes: prepared.quotes,
        ...(lookbackDays !== undefined ? { lookbackDays } : {}),
      });
      return { statusCode: 200, body: { goal: restored } };
    },
  });

  // 8. Delete goal
  registerV1Route(app, {
    method: "DELETE",
    path: "/goals/:id",
    scope: "write:accounts",
    moduleKey: "goals",
    summary:
      "Delete a savings goal and its envelope allocation history in the active scope",
    tags: ["goals"],
    paramsSchema: GoalIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, params, tx }) => {
      const meta = getRequestAuditMeta(request);
      await deleteGoal(tx!, params.id, {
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
