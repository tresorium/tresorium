import {
  type CreateInstrumentBodyDto,
  CreateInstrumentBodySchema,
  type CreatePortfolioBodyDto,
  CreatePortfolioBodySchema,
  type CreateTradeBodyDto,
  CreateTradeBodySchema,
  type InstrumentDto,
  InstrumentResponseSchema,
  type LinkTradeCashBodyDto,
  LinkTradeCashBodySchema,
  ListInstrumentsQuerySchema,
  type ListInstrumentsResponseDto,
  ListInstrumentsResponseSchema,
  ListPortfoliosQuerySchema,
  type ListPortfoliosResponseDto,
  ListPortfoliosResponseSchema,
  ListTradesQuerySchema,
  type ListTradesResponseDto,
  ListTradesResponseSchema,
  PortfolioDetailQuerySchema,
  type PortfolioDetailResponseDto,
  PortfolioDetailResponseSchema,
  type PortfolioDto,
  PortfolioIdParamsSchema,
  type PortfolioPositionDto,
  PortfolioPositionsQuerySchema,
  PortfolioPositionsResponseSchema,
  PortfolioResponseSchema,
  PortfolioTradesQuerySchema,
  PortfolioTradesResponseSchema,
  type PortfolioWithPositionsDto,
  type TradeDto,
  TradeIdParamsSchema,
  TradeResponseSchema,
  type UpdatePortfolioBodyDto,
  UpdatePortfolioBodySchema,
  VoidTradeBodySchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertValidTradePayload,
  computeTradeCashDeltaMinor,
  ConflictError,
  createPortfolio,
  type Ctx,
  type Day,
  enabled,
  ForbiddenError,
  getInstrument,
  getPortfolio,
  getTrade,
  type Id,
  type InstrumentRecord,
  type InstrumentSpec,
  isRole,
  isUuid,
  linkTradeCash,
  listInstruments,
  listPortfolioPositions,
  listPortfolioTrades,
  listPositionsForPortfolios,
  listPortfolios,
  type MoneyTx,
  NotFoundError,
  normalizeCurrency,
  type PortfolioPositionRecord,
  type PortfolioRecord,
  type Quote,
  record,
  type Role,
  type Scope,
  type SupportedCurrency,
  type Trade,
  type TradeRecord,
  updatePortfolio,
  upsertInstrument,
  ValidationError,
  type View,
  voidTrade,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import {
  enqueueMarketGap,
  type FixOptions,
  fix,
  IDENTITY_FX_SOURCE,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { recalculateScopeWealthFromDay } from "./backfill.js";
import {
  createOkiAccountInTx,
  loadOkiAccountsByPortfolioIds,
  mapOkiAccountSummaryDto,
  type OkiAccountRecord,
} from "./oki.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface RegisterPortfolioRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

interface PortfolioAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

interface CallerContext {
  readonly workspaceId: Id;
  readonly userId: Id;
  readonly role: Role;
}

export function getRequestAuditMeta(request: FastifyRequest): {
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

export function schedulePortfolioAudit(
  tx: Tx,
  options: PortfolioAuditOptions,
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
      // Post-commit audit logging must not break already-committed responses
    }
  });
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

export async function assertWriterRole(tx: Tx): Promise<CallerContext> {
  const caller = await readCallerContext(tx);
  if (caller.role !== "owner" && caller.role !== "member") {
    throw new ForbiddenError(
      "Viewers cannot modify brokerage portfolios, instruments, or trades",
      { code: "FORBIDDEN" },
    );
  }
  return caller;
}

export async function assertInvestmentsModuleEnabled(tx: Tx): Promise<void> {
  const isEnabled = await enabled(tx, "investments_net_worth");
  if (!isEnabled) {
    throw new ForbiddenError(
      "Module 'investments_net_worth' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
}

export function scopeFromPortfolio(portfolio: PortfolioRecord): Scope {
  return {
    workspace_id: portfolio.workspaceId,
    scope_id: portfolio.scopeId,
    owner_user_id: portfolio.ownerUserId,
    visibility: portfolio.visibility,
  };
}

function mapInstrumentDto(inst: InstrumentRecord): InstrumentDto {
  return {
    id: inst.id,
    isin: inst.isin,
    mic: inst.mic,
    symbol: inst.symbol,
    name: inst.name,
    kind: inst.kind,
    currency: inst.currency,
    scale: inst.scale,
    createdAt: inst.createdAt,
    updatedAt: inst.updatedAt,
  };
}

function mapPortfolioDto(
  portfolio: PortfolioRecord,
  settlementAccountName: string | null,
  okiAccount: OkiAccountRecord | null = null,
): PortfolioDto {
  return {
    id: portfolio.id,
    workspaceId: portfolio.workspaceId,
    scopeId: portfolio.scopeId,
    ownerUserId: portfolio.ownerUserId,
    visibility: portfolio.visibility,
    name: portfolio.name,
    taxWrapper: portfolio.taxWrapper,
    assetClass: portfolio.assetClass,
    currency: portfolio.currency,
    brokerName: portfolio.brokerName,
    settlementAccountId: portfolio.settlementAccountId,
    settlementAccountName,
    notes: portfolio.notes,
    archivedAt: portfolio.archivedAt,
    createdAt: portfolio.createdAt,
    updatedAt: portfolio.updatedAt,
    revision: portfolio.revision.toString(10),
    oki: okiAccount ? mapOkiAccountSummaryDto(okiAccount) : null,
  };
}

function mapPositionDto(pos: PortfolioPositionRecord): PortfolioPositionDto {
  return {
    portfolioId: pos.portfolioId,
    instrument: mapInstrumentDto(pos.instrument),
    quantity: {
      atoms: pos.quantity.atoms.toString(10),
      scale: pos.quantity.scale,
    },
  };
}

export function mapTradeDto(trade: TradeRecord): TradeDto {
  return {
    id: trade.id,
    workspaceId: trade.workspaceId,
    scopeId: trade.scopeId,
    ownerUserId: trade.ownerUserId,
    visibility: trade.visibility,
    portfolioId: trade.portfolioId,
    instrumentId: trade.instrumentId,
    instrumentSymbol: trade.instrumentSymbol,
    instrumentIsin: trade.instrumentIsin,
    instrumentMic: trade.instrumentMic,
    instrumentName: trade.instrumentName,
    instrumentKind: trade.instrumentKind,
    kind: trade.kind,
    occurredAt: trade.occurredAt,
    sequence: trade.sequence,
    taxDay: trade.taxDay,
    quantity: trade.quantity
      ? {
          atoms: trade.quantity.atoms.toString(10),
          scale: trade.quantity.scale,
        }
      : null,
    gross: trade.gross
      ? {
          minor: trade.gross.minor.toString(10),
          currency: trade.gross.currency,
        }
      : null,
    fee: trade.fee
      ? {
          minor: trade.fee.minor.toString(10),
          currency: trade.fee.currency,
        }
      : null,
    splitRatio: trade.splitRatio
      ? {
          n: trade.splitRatio.n.toString(10),
          d: trade.splitRatio.d.toString(10),
        }
      : null,
    externalId: trade.externalId,
    settlementAccountId: trade.settlementAccountId,
    linkedTransactionId: trade.linkedTransactionId,
    cashPosted: trade.cashPosted,
    status: trade.status,
    version: trade.version,
    supersedesTradeId: trade.supersedesTradeId,
    createdAt: trade.createdAt,
    revision: trade.revision.toString(10),
  };
}

async function loadAccountNamesById(
  tx: Tx,
  accountIds: readonly Id[],
): Promise<Map<Id, string>> {
  const uniqueIds = [...new Set(accountIds)];
  const map = new Map<Id, string>();
  if (uniqueIds.length === 0) return map;
  const res = await tx.client.query<{ id: string; name: string }>(
    `SELECT id, name
     FROM public.accounts
     WHERE id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  for (const row of res.rows) {
    map.set(row.id, row.name);
  }
  return map;
}

async function loadActiveTradeCountsByPortfolio(
  tx: Tx,
  portfolioIds: readonly Id[],
): Promise<Map<Id, number>> {
  const map = new Map<Id, number>();
  if (portfolioIds.length === 0) return map;
  const res = await tx.client.query<{ portfolio_id: string; cnt: string }>(
    `SELECT portfolio_id, COUNT(*)::text AS cnt
     FROM public.trades
     WHERE portfolio_id = ANY($1::uuid[])
       AND status = 'active'
     GROUP BY portfolio_id`,
    [[...portfolioIds]],
  );
  for (const row of res.rows) {
    map.set(row.portfolio_id, Number(row.cnt));
  }
  return map;
}

async function buildPortfolioWithPositions(
  tx: Tx,
  portfolio: PortfolioRecord,
  accountName: string | null,
  tradeCount: number,
  okiAccount: OkiAccountRecord | null = null,
): Promise<PortfolioWithPositionsDto> {
  const positions = await listPortfolioPositions(tx, portfolio.id);
  return {
    ...mapPortfolioDto(portfolio, accountName, okiAccount),
    positions: positions.map(mapPositionDto),
    tradeCount,
  };
}

export async function prepareTradeCashFx(
  runScoped: ScopedRunner,
  body: CreateTradeBodyDto,
  fxOptions: FixOptions = {},
): Promise<Quote | undefined> {
  if (body.postCashMovement !== true || body.linkedTransactionId) {
    return undefined;
  }

  // Validate trade payload structure & currency consistency BEFORE any FX lookup or market gap write
  const candidateTrade = buildTradeInput(body);
  assertValidTradePayload(candidateTrade);

  const cashDelta = computeTradeCashDeltaMinor({
    kind: body.kind,
    gross: candidateTrade.gross ?? null,
    fee: candidateTrade.fee ?? null,
  });
  if (cashDelta === 0n) {
    return undefined;
  }

  if (
    candidateTrade.gross &&
    candidateTrade.fee &&
    candidateTrade.fee.minor > 0n &&
    candidateTrade.gross.currency !== candidateTrade.fee.currency
  ) {
    throw new ValidationError(
      `Fee currency (${candidateTrade.fee.currency}) must match gross currency (${candidateTrade.gross.currency}) when posting single cash movement`,
      { code: "CURRENCY_MISMATCH" },
    );
  }

  const preRead = await runScoped(async (rtx) => {
    await assertInvestmentsModuleEnabled(rtx);
    const portfolio = await getPortfolio(rtx, body.portfolioId);
    if (portfolio.archivedAt !== null) {
      throw new ConflictError("Cannot record trade on an archived portfolio", {
        code: "PORTFOLIO_ARCHIVED",
      });
    }
    if (body.instrumentId !== undefined && body.instrumentId !== null) {
      await getInstrument(rtx, body.instrumentId);
    }

    const settlementAccId =
      body.settlementAccountId ?? portfolio.settlementAccountId;
    if (!settlementAccId) {
      throw new ValidationError(
        "settlementAccountId is required to post trade cash movement",
        { code: "SETTLEMENT_ACCOUNT_REQUIRED" },
      );
    }

    const wsRes = await rtx.client.query<{
      base_currency: string;
      country: string;
    }>(
      `SELECT base_currency, country
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       LIMIT 1`,
    );
    const accRes = await rtx.client.query<{
      id: string;
      scope_id: string;
      visibility: string;
      currency: string;
      archived_at: Date | string | null;
    }>(
      `SELECT id, scope_id, visibility, currency, archived_at
       FROM public.accounts
       WHERE id = $1::uuid
       LIMIT 1`,
      [settlementAccId],
    );
    const ws = wsRes.rows[0];
    const acc = accRes.rows[0];
    if (!acc) {
      throw new NotFoundError("Settlement account not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (acc.archived_at !== null) {
      throw new ConflictError(
        "Cannot settle trade cash on an archived account",
        { code: "ACCOUNT_ARCHIVED" },
      );
    }
    if (
      acc.scope_id !== portfolio.scopeId ||
      acc.visibility !== portfolio.visibility
    ) {
      throw new ValidationError(
        "Settlement account must belong to the same scope as the portfolio",
        { code: "SCOPE_MISMATCH" },
      );
    }

    const settlementCurrency = normalizeCurrency(acc.currency);
    const tradeCurrency = normalizeCurrency(
      candidateTrade.gross?.currency ??
        candidateTrade.fee?.currency ??
        portfolio.currency,
    );
    if (tradeCurrency !== settlementCurrency) {
      throw new ValidationError(
        `Trade currency (${tradeCurrency}) does not match settlement account currency (${settlementCurrency})`,
        { code: "CURRENCY_MISMATCH" },
      );
    }
    if (!ws) {
      return null;
    }

    return {
      fromCurrency: settlementCurrency,
      toCurrency: normalizeCurrency(ws.base_currency),
      country: ws.country,
      day: assertIsoDay(body.taxDay),
    };
  });

  if (!preRead) {
    return undefined;
  }

  if (preRead.fromCurrency === preRead.toCurrency) {
    return {
      instrument: `${preRead.fromCurrency}/${preRead.toCurrency}`,
      currency: preRead.toCurrency,
      value: { n: 1n, d: 1n },
      at: `${preRead.day}T00:00:00.000Z`,
      source: IDENTITY_FX_SOURCE,
      basis: "fixing",
    };
  }

  const shortScopedDb: MoneyTx = {
    query: (sql, params) =>
      runScoped((rtx) => rtx.client.query(sql, params as unknown[])),
  };
  const durableGapRecorder: MarketGapRecorder = async (gap) => {
    await runScoped((gtx) => enqueueMarketGap(gtx, gap));
  };

  return fix(
    preRead.day,
    preRead.fromCurrency as SupportedCurrency,
    preRead.toCurrency as SupportedCurrency,
    "ledger",
    {
      country: preRead.country,
      ...fxOptions,
      db: fxOptions.db ?? shortScopedDb,
      gapRecorder: fxOptions.gapRecorder ?? durableGapRecorder,
    },
  );
}

function buildTradeInput(
  body: CreateTradeBodyDto,
  fxQuote?: Quote,
): Trade {
  let instrument: Id | InstrumentSpec | null = null;
  if (body.instrumentId !== undefined && body.instrumentId !== null) {
    instrument = body.instrumentId;
  } else if (body.instrument !== undefined && body.instrument !== null) {
    instrument = {
      symbol: body.instrument.symbol,
      name: body.instrument.name,
      kind: body.instrument.kind,
      currency: body.instrument.currency,
      ...(body.instrument.isin !== undefined
        ? { isin: body.instrument.isin }
        : {}),
      ...(body.instrument.mic !== undefined
        ? { mic: body.instrument.mic }
        : {}),
      ...(body.instrument.scale !== undefined
        ? { scale: body.instrument.scale }
        : {}),
    };
  }

  return {
    ...(body.id !== undefined ? { id: body.id } : {}),
    portfolioId: body.portfolioId,
    instrument,
    kind: body.kind,
    occurredAt: body.occurredAt,
    ...(body.sequence !== undefined ? { sequence: body.sequence } : {}),
    taxDay: body.taxDay,
    quantity: body.quantity
      ? { atoms: BigInt(body.quantity.atoms), scale: body.quantity.scale }
      : null,
    gross: body.gross
      ? { minor: BigInt(body.gross.minor), currency: body.gross.currency }
      : null,
    fee: body.fee
      ? { minor: BigInt(body.fee.minor), currency: body.fee.currency }
      : null,
    splitRatio: body.splitRatio
      ? { n: BigInt(body.splitRatio.n), d: BigInt(body.splitRatio.d) }
      : null,
    ...(body.externalId !== undefined ? { externalId: body.externalId } : {}),
    ...(body.settlementAccountId !== undefined
      ? { settlementAccountId: body.settlementAccountId }
      : {}),
    ...(body.linkedTransactionId !== undefined
      ? { linkedTransactionId: body.linkedTransactionId }
      : {}),
    ...(body.postCashMovement !== undefined
      ? { postCashMovement: body.postCashMovement }
      : {}),
    ...(fxQuote !== undefined ? { fxQuote } : {}),
  };
}

export async function searchInstruments(
  tx: Tx,
  query: {
    readonly q?: string;
    readonly kind?: InstrumentRecord["kind"];
    readonly limit?: number;
  } = {},
): Promise<InstrumentDto[]> {
  await assertInvestmentsModuleEnabled(tx);
  const rows = await listInstruments(tx, {
    ...(query.q !== undefined ? { q: query.q } : {}),
    ...(query.kind !== undefined ? { kind: query.kind } : {}),
    ...(query.limit !== undefined ? { limit: query.limit } : {}),
  });
  return rows.map(mapInstrumentDto);
}

export async function listPortfoliosApi(
  tx: Tx,
  query: {
    readonly view?: View;
    readonly includeArchived?: boolean;
  } = {},
): Promise<ListPortfoliosResponseDto> {
  const view: View = parseViewParam(query.view, "all");
  const includeArchived = query.includeArchived === true;
  await assertInvestmentsModuleEnabled(tx);
  const caller = await readCallerContext(tx);
  const canWrite = caller.role === "owner" || caller.role === "member";
  const scopeIds = await visibleScopes(tx, view);
  const portfolios = await listPortfolios(tx, {
    scopeIds,
    includeArchived,
  });
  const accIds = portfolios
    .map((p) => p.settlementAccountId)
    .filter((id): id is string => id !== null);
  const portfolioIds = portfolios.map((p) => p.id);
  const accNames = await loadAccountNamesById(tx, accIds);
  const tradeCounts = await loadActiveTradeCountsByPortfolio(tx, portfolioIds);
  const positionsByPortfolio = await listPositionsForPortfolios(
    tx,
    portfolioIds,
  );
  const okiByPortfolio = await loadOkiAccountsByPortfolioIds(tx, portfolioIds);

  const enriched: PortfolioWithPositionsDto[] = portfolios.map((p) => ({
    ...mapPortfolioDto(
      p,
      p.settlementAccountId ? (accNames.get(p.settlementAccountId) ?? null) : null,
      okiByPortfolio.get(p.id) ?? null,
    ),
    positions: (positionsByPortfolio.get(p.id) ?? []).map(mapPositionDto),
    tradeCount: tradeCounts.get(p.id) ?? 0,
  }));
  return {
    view,
    canWrite,
    portfolios: enriched,
  };
}

export async function createPortfolioTrade(
  tx: Tx,
  body: CreateTradeBodyDto,
  fxQuote?: Quote,
  auditOptions?: PortfolioAuditOptions,
): Promise<TradeDto> {
  const caller = await assertWriterRole(tx);
  await assertInvestmentsModuleEnabled(tx);
  const tradeId = await record(tx, buildTradeInput(body, fxQuote), {
    requireModuleEnabled: true,
  });
  const trade = await getTrade(tx, tradeId);
  if (auditOptions) {
    schedulePortfolioAudit(tx, auditOptions, {
      actor: caller.userId,
      action: AUDIT_ACTIONS.TRADE_RECORD,
      result: "success",
      scope: {
        workspace_id: trade.workspaceId,
        scope_id: trade.scopeId,
        owner_user_id: trade.ownerUserId,
        visibility: trade.visibility,
      },
    });
  }
  return mapTradeDto(trade);
}

export function registerPortfolioRoutes(
  app: FastifyInstance,
  options: RegisterPortfolioRoutesOptions = {},
): void {
  const auditCfg = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route(app, {
    method: "GET",
    path: "/instruments",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary: "Search or list public investment instruments (ISIN/MIC/symbol)",
    tags: ["investments"],
    querySchema: ListInstrumentsQuerySchema,
    responseSchema: ListInstrumentsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const instruments = await runScoped((tx) =>
        searchInstruments(tx, {
          ...(query.q !== undefined ? { q: query.q } : {}),
          ...(query.kind !== undefined ? { kind: query.kind } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        }),
      );
      return {
        statusCode: 200,
        body: { instruments } satisfies ListInstrumentsResponseDto,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/instruments",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    summary: "Upsert a financial instrument in the shared reference catalog",
    tags: ["investments"],
    bodySchema: CreateInstrumentBodySchema,
    responseSchema: InstrumentResponseSchema,
    handler: async ({ request, body, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertInvestmentsModuleEnabled(tx!);
      const inst = await upsertInstrument(tx!, {
        symbol: body.symbol,
        name: body.name,
        kind: body.kind,
        currency: body.currency,
        ...(body.isin !== undefined ? { isin: body.isin } : {}),
        ...(body.mic !== undefined ? { mic: body.mic } : {}),
        ...(body.scale !== undefined ? { scale: body.scale } : {}),
      });
      schedulePortfolioAudit(tx!, { ...auditCfg, ...getRequestAuditMeta(request) }, {
        actor: caller.userId,
        action: AUDIT_ACTIONS.INSTRUMENT_UPSERT,
        result: "success",
      });
      return {
        statusCode: 201,
        body: { instrument: mapInstrumentDto(inst) },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/portfolios",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "List visible brokerage portfolios with per-account positions (ISIN isolated per portfolio)",
    tags: ["investments"],
    querySchema: ListPortfoliosQuerySchema,
    responseSchema: ListPortfoliosResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");
      const includeArchived = query.includeArchived === "true";

      const result = await runScoped((tx) =>
        listPortfoliosApi(tx, { view, includeArchived }),
      );

      return { statusCode: 200, body: result };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/portfolios",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Create a brokerage portfolio with tax wrapper, asset class, currency, and optional settlement account",
    tags: ["investments"],
    bodySchema: CreatePortfolioBodySchema,
    responseSchema: PortfolioResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertInvestmentsModuleEnabled(tx!);
      const requestedWrapper = body.taxWrapper ?? "taxable";
      if (requestedWrapper === "oki" && !body.oki) {
        throw new ValidationError(
          "OKI portfolios require complete OKI configuration including explicit taxpayer binding",
          { code: "OKI_CONFIG_REQUIRED" },
        );
      }
      if (requestedWrapper !== "oki" && body.oki !== undefined) {
        throw new ValidationError(
          "OKI configuration is only allowed when taxWrapper='oki'",
          { code: "OKI_CONFIG_FORBIDDEN" },
        );
      }
      const created = await createPortfolio(tx!, ctx, {
        name: body.name,
        currency: body.currency,
        ...(body.taxWrapper !== undefined
          ? { taxWrapper: body.taxWrapper }
          : {}),
        ...(body.assetClass !== undefined
          ? { assetClass: body.assetClass }
          : {}),
        ...(body.brokerName !== undefined
          ? { brokerName: body.brokerName }
          : {}),
        ...(body.settlementAccountId !== undefined
          ? { settlementAccountId: body.settlementAccountId }
          : {}),
        ...(body.visibility !== undefined
          ? { visibility: body.visibility }
          : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
      });
      const okiAccount =
        created.taxWrapper === "oki"
          ? await createOkiAccountInTx(tx!, ctx, created, body.oki!)
          : null;
      const accNames = created.settlementAccountId
        ? await loadAccountNamesById(tx!, [created.settlementAccountId])
        : new Map<Id, string>();
      schedulePortfolioAudit(tx!, { ...auditCfg, ...getRequestAuditMeta(request) }, {
        actor: caller.userId,
        action: AUDIT_ACTIONS.PORTFOLIO_CREATE,
        result: "success",
        scope: scopeFromPortfolio(created),
      });
      return {
        statusCode: 201,
        body: {
          portfolio: mapPortfolioDto(
            created,
            created.settlementAccountId
              ? (accNames.get(created.settlementAccountId) ?? null)
              : null,
            okiAccount,
          ),
        },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/portfolios/:id",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Read a single brokerage portfolio with positions and ordered trade ledger (404 on foreign scope)",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    querySchema: PortfolioDetailQuerySchema,
    responseSchema: PortfolioDetailResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const detail = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const caller = await readCallerContext(tx);
        const canWrite = caller.role === "owner" || caller.role === "member";
        const portfolio = await getPortfolio(tx, params.id);
        const accNames = portfolio.settlementAccountId
          ? await loadAccountNamesById(tx, [portfolio.settlementAccountId])
          : new Map<Id, string>();
        const includeInactive = query.includeInactive === "true";
        const allTrades = await listPortfolioTrades(tx, portfolio.id, {
          includeInactive: true,
        });
        const activeCount = allTrades.filter((t) => t.status === "active").length;
        const trades = includeInactive
          ? allTrades
          : allTrades.filter((t) => t.status === "active");
        const okiMap = await loadOkiAccountsByPortfolioIds(tx, [portfolio.id]);
        const enriched = await buildPortfolioWithPositions(
          tx,
          portfolio,
          portfolio.settlementAccountId
            ? (accNames.get(portfolio.settlementAccountId) ?? null)
            : null,
          activeCount,
          okiMap.get(portfolio.id) ?? null,
        );
        return {
          portfolio: enriched,
          trades: trades.map(mapTradeDto),
          canWrite,
        } satisfies PortfolioDetailResponseDto;
      });

      return { statusCode: 200, body: detail };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/portfolios/:id",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Update brokerage portfolio metadata, tax wrapper (historical OKI regime is immutable -> 409), settlement account, or archive status with optimistic revision locking",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    bodySchema: UpdatePortfolioBodySchema,
    responseSchema: PortfolioResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertInvestmentsModuleEnabled(tx!);
      const before =
        body.settlementAccountId !== undefined
          ? await getPortfolio(tx!, params.id)
          : null;
      const updated = await updatePortfolio(tx!, params.id, {
        expectedRevision: BigInt(body.revision),
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.taxWrapper !== undefined
          ? { taxWrapper: body.taxWrapper }
          : {}),
        ...(body.assetClass !== undefined
          ? { assetClass: body.assetClass }
          : {}),
        ...(body.brokerName !== undefined
          ? { brokerName: body.brokerName }
          : {}),
        ...(body.settlementAccountId !== undefined
          ? { settlementAccountId: body.settlementAccountId }
          : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        ...(body.archived !== undefined ? { archived: body.archived } : {}),
      });
      const accNames = updated.settlementAccountId
        ? await loadAccountNamesById(tx!, [updated.settlementAccountId])
        : new Map<Id, string>();
      const okiMap = await loadOkiAccountsByPortfolioIds(tx!, [updated.id]);
      const okiRec = okiMap.get(updated.id) ?? null;
      if (
        updated.taxWrapper === "oki" &&
        okiRec !== null &&
        before !== null &&
        before.settlementAccountId !== updated.settlementAccountId
      ) {
        await recalculateScopeWealthFromDay(
          tx!,
          ctx,
          scopeFromPortfolio(updated),
          okiRec.openedOn,
        );
      }
      schedulePortfolioAudit(tx!, { ...auditCfg, ...getRequestAuditMeta(request) }, {
        actor: caller.userId,
        action: AUDIT_ACTIONS.PORTFOLIO_UPDATE,
        result: "success",
        scope: scopeFromPortfolio(updated),
      });
      return {
        statusCode: 200,
        body: {
          portfolio: mapPortfolioDto(
            updated,
            updated.settlementAccountId
              ? (accNames.get(updated.settlementAccountId) ?? null)
              : null,
            okiRec,
          ),
        },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/portfolios/:id/positions",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Compute deterministic BigInt positions for a single portfolio without cross-account aggregation",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    querySchema: PortfolioPositionsQuerySchema,
    responseSchema: PortfolioPositionsResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const positions = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const rows = await listPortfolioPositions(tx, params.id, {
          ...(query.asOf !== undefined ? { asOf: query.asOf } : {}),
          includeZero: query.includeZero === "true",
        });
        return rows.map(mapPositionDto);
      });
      return {
        statusCode: 200,
        body: { portfolioId: params.id, positions },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/portfolios/:id/trades",
    scope: "read:transactions",
    moduleKey: "investments_net_worth",
    summary:
      "List ordered trade events for a single portfolio by (occurredAt, sequence, id)",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    querySchema: PortfolioTradesQuerySchema,
    responseSchema: PortfolioTradesResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const trades = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const rows = await listPortfolioTrades(tx, params.id, {
          includeInactive: query.includeInactive === "true",
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        });
        return rows.map(mapTradeDto);
      });
      return {
        statusCode: 200,
        body: { portfolioId: params.id, trades },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/trades",
    scope: "read:transactions",
    moduleKey: "investments_net_worth",
    summary:
      "List visible trade events narrowed to caller scope view and optional portfolio/instrument filter",
    tags: ["investments"],
    querySchema: ListTradesQuerySchema,
    responseSchema: ListTradesResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");
      const includeInactive = query.includeInactive === "true";
      const limit = query.limit ?? 500;

      const result = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const caller = await readCallerContext(tx);
        const canWrite = caller.role === "owner" || caller.role === "member";
        const scopeIds = await visibleScopes(tx, view);
        if (scopeIds.length === 0) {
          return {
            view,
            canWrite,
            trades: [],
          } satisfies ListTradesResponseDto;
        }
        const res = await tx.client.query<{
          id: string;
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: "private" | "shared";
          portfolio_id: string;
          instrument_id: string | null;
          instrument_symbol: string | null;
          instrument_isin: string | null;
          instrument_mic: string | null;
          instrument_name: string | null;
          instrument_kind: InstrumentRecord["kind"] | null;
          kind: TradeRecord["kind"];
          occurred_at: Date | string;
          sequence: number;
          tax_day: string;
          qty_atoms: string | null;
          qty_scale: number | null;
          gross_minor: string | null;
          gross_currency: string | null;
          fee_minor: string;
          fee_currency: string | null;
          split_n: string | null;
          split_d: string | null;
          external_id: string | null;
          settlement_account_id: string | null;
          linked_transaction_id: string | null;
          cash_posted: boolean;
          status: TradeRecord["status"];
          version: number;
          supersedes_trade_id: string | null;
          created_at: Date | string;
          revision: string;
        }>(
          `SELECT
             t.id, t.workspace_id, t.scope_id, t.owner_user_id, t.visibility,
             t.portfolio_id, t.instrument_id,
             i.symbol AS instrument_symbol,
             i.isin AS instrument_isin,
             i.mic AS instrument_mic,
             i.name AS instrument_name,
             i.kind AS instrument_kind,
             t.kind, t.occurred_at, t.sequence,
             t.tax_day::text AS tax_day,
             t.qty_atoms::text AS qty_atoms, t.qty_scale,
             t.gross_minor::text AS gross_minor, t.gross_currency,
             t.fee_minor::text AS fee_minor, t.fee_currency,
             t.split_n::text AS split_n, t.split_d::text AS split_d,
             t.external_id, t.settlement_account_id, t.linked_transaction_id,
             t.cash_posted, t.status, t.version, t.supersedes_trade_id,
             t.created_at, t.revision::text AS revision
           FROM public.trades AS t
           LEFT JOIN public.instruments AS i ON i.id = t.instrument_id
           WHERE t.scope_id = ANY($1::uuid[])
             AND ($2::uuid IS NULL OR t.portfolio_id = $2::uuid)
             AND ($3::uuid IS NULL OR t.instrument_id = $3::uuid)
             AND ($4::boolean OR t.status = 'active')
           ORDER BY t.occurred_at ASC, t.sequence ASC, t.id ASC
           LIMIT $5::integer`,
          [
            scopeIds,
            query.portfolioId ?? null,
            query.instrumentId ?? null,
            includeInactive,
            limit,
          ],
        );

        const trades: TradeDto[] = res.rows.map((r) => ({
          id: r.id,
          workspaceId: r.workspace_id,
          scopeId: r.scope_id,
          ownerUserId: r.owner_user_id,
          visibility: r.visibility,
          portfolioId: r.portfolio_id,
          instrumentId: r.instrument_id,
          instrumentSymbol: r.instrument_symbol,
          instrumentIsin: r.instrument_isin,
          instrumentMic: r.instrument_mic,
          instrumentName: r.instrument_name,
          instrumentKind: r.instrument_kind,
          kind: r.kind,
          occurredAt:
            r.occurred_at instanceof Date
              ? r.occurred_at.toISOString()
              : new Date(r.occurred_at).toISOString(),
          sequence: Number(r.sequence),
          taxDay: assertIsoDay(String(r.tax_day).slice(0, 10)),
          quantity:
            r.qty_atoms !== null && r.qty_scale !== null
              ? { atoms: r.qty_atoms, scale: Number(r.qty_scale) }
              : null,
          gross:
            r.gross_minor !== null && r.gross_currency !== null
              ? {
                  minor: r.gross_minor,
                  currency: normalizeCurrency(r.gross_currency),
                }
              : null,
          fee:
            r.fee_currency !== null
              ? {
                  minor: r.fee_minor,
                  currency: normalizeCurrency(r.fee_currency),
                }
              : null,
          splitRatio:
            r.split_n !== null && r.split_d !== null
              ? { n: r.split_n, d: r.split_d }
              : null,
          externalId: r.external_id,
          settlementAccountId: r.settlement_account_id,
          linkedTransactionId: r.linked_transaction_id,
          cashPosted: Boolean(r.cash_posted),
          status: r.status,
          version: Number(r.version),
          supersedesTradeId: r.supersedes_trade_id,
          createdAt:
            r.created_at instanceof Date
              ? r.created_at.toISOString()
              : new Date(r.created_at).toISOString(),
          revision: BigInt(r.revision).toString(10),
        }));

        return {
          view,
          canWrite,
          trades,
        } satisfies ListTradesResponseDto;
      });

      return { statusCode: 200, body: result };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/trades",
    scope: "write:transactions",
    moduleKey: "investments_net_worth",
    summary:
      "Record an immutable versioned trade or cash event with strict kind validation, externalId idempotency, and single-attribution settlement cash posting",
    tags: ["investments"],
    bodySchema: CreateTradeBodySchema,
    responseSchema: TradeResponseSchema,
    prepare: ({ body, withScope: runScoped }) =>
      prepareTradeCashFx(runScoped, body, options.fxOptions),
    handler: async ({ request, body, prepared, tx }) => {
      const trade = await createPortfolioTrade(tx!, body, prepared, {
        ...auditCfg,
        ...getRequestAuditMeta(request),
      });
      return {
        statusCode: 201,
        body: { trade },
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/trades/:id",
    scope: "read:transactions",
    moduleKey: "investments_net_worth",
    summary: "Fetch a single visible trade event by ID",
    tags: ["investments"],
    paramsSchema: TradeIdParamsSchema,
    responseSchema: TradeResponseSchema,
    handler: async ({ params, withScope: runScoped }) => {
      const trade = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        return getTrade(tx, params.id);
      });
      return {
        statusCode: 200,
        body: { trade: mapTradeDto(trade) },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/trades/:id/link-cash",
    scope: "write:transactions",
    moduleKey: "investments_net_worth",
    summary:
      "Link an existing imported settlement account transaction to a trade exactly once without double-counting",
    tags: ["investments"],
    paramsSchema: TradeIdParamsSchema,
    bodySchema: LinkTradeCashBodySchema,
    responseSchema: TradeResponseSchema,
    handler: async ({ request, params, body, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertInvestmentsModuleEnabled(tx!);
      const updated = await linkTradeCash(tx!, params.id, body.transactionId);
      schedulePortfolioAudit(tx!, { ...auditCfg, ...getRequestAuditMeta(request) }, {
        actor: caller.userId,
        action: AUDIT_ACTIONS.TRADE_LINK_CASH,
        result: "success",
        scope: {
          workspace_id: updated.workspaceId,
          scope_id: updated.scopeId,
          owner_user_id: updated.ownerUserId,
          visibility: updated.visibility,
        },
      });
      return {
        statusCode: 200,
        body: { trade: mapTradeDto(updated) },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/trades/:id/void",
    scope: "write:transactions",
    moduleKey: "investments_net_worth",
    summary:
      "Soft-void an active trade event while preserving immutable audit history",
    tags: ["investments"],
    paramsSchema: TradeIdParamsSchema,
    bodySchema: VoidTradeBodySchema,
    responseSchema: TradeResponseSchema,
    handler: async ({ request, params, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertInvestmentsModuleEnabled(tx!);
      const updated = await voidTrade(tx!, params.id);
      schedulePortfolioAudit(tx!, { ...auditCfg, ...getRequestAuditMeta(request) }, {
        actor: caller.userId,
        action: AUDIT_ACTIONS.TRADE_VOID,
        result: "success",
        scope: {
          workspace_id: updated.workspaceId,
          scope_id: updated.scopeId,
          owner_user_id: updated.ownerUserId,
          visibility: updated.visibility,
        },
      });
      return {
        statusCode: 200,
        body: { trade: mapTradeDto(updated) },
      };
    },
  });
}

export { getInstrument, listInstruments, ValidationError };
