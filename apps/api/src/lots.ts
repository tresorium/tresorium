import {
  type LotDto,
  type LotMatchDto,
  type LotRunDto,
  PortfolioIdParamsSchema,
  PortfolioLotRunsQuerySchema,
  type PortfolioLotRunsResponseDto,
  PortfolioLotRunsResponseSchema,
  PortfolioLotsQuerySchema,
  type PortfolioLotsResponseDto,
  PortfolioLotsResponseSchema,
  type RecomputePortfolioLotsBodyDto,
  RecomputePortfolioLotsBodySchema,
  type RecomputePortfolioLotsResponseDto,
  RecomputePortfolioLotsResponseSchema,
  type TaxFxPendingReasonDto,
  type TaxLotsSummaryDto,
  type TaxSummaryStatusDto,
} from "@tresorium/contracts";
import {
  ConflictError,
  getPortfolio,
  getPortfolioLotMatches,
  getPortfolioLots,
  type Id,
  listAllActivePortfolioTrades,
  listPortfolioLotRuns,
  listPortfolioTradesByIds,
  type Lot,
  type LotMatch,
  type LotRunRecord,
  type ModuleTx,
  type Money,
  NotFoundError,
  type PortfolioTaxWrapper,
  portfolioTradeExists,
  type Ratio,
  recomputePortfolioLots,
  roundRatio,
  type TradeRecord,
  ValidationError,
} from "@tresorium/core";
import {
  detectTaxFxCorrections,
  type FrozenTaxFxRecord,
  type PriceTradesForTaxResult,
  priceTradesForTax,
  summarizeTaxBook,
  type TaxFxCorrectionDiff,
  type TaxSplitCashInLieuInput,
  type TaxTradeInput,
} from "@tresorium/country-packs/pl/taxFx";
import {
  enqueueMarketGap,
  type FixOptions,
  fix,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import { AUDIT_ACTIONS, type AuditDb } from "./audit.js";
import {
  assertInvestmentsModuleEnabled,
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
  scopeFromPortfolio,
} from "./portfolios.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";

export interface RegisterLotRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

interface PreparedLotsRecompute {
  readonly portfolioScope: ReturnType<typeof scopeFromPortfolio>;
  readonly portfolioTaxWrapper: PortfolioTaxWrapper;
  readonly expectedGeneration: number | null;
  readonly activeTradeSignature: string;
  readonly activeTrades: readonly TradeRecord[];
  readonly pricedResult: PriceTradesForTaxResult;
  readonly corrections: readonly TaxFxCorrectionDiff[];
}

const POLISH_PIT_RATE_NUM = 19n;
const POLISH_PIT_RATE_DEN = 100n;

function buildTradeSignature(trades: readonly TradeRecord[]): string {
  return trades
    .map((t) => `${t.id}:${t.revision.toString(10)}`)
    .join("|");
}

async function loadTradeLookupForEntries(
  tx: ModuleTx,
  portfolioId: Id,
  lots: readonly Lot[],
  matches: readonly LotMatch[],
): Promise<{
  readonly activeTradeCount: number;
  readonly tradeById: Map<Id, TradeRecord>;
}> {
  const activeTrades = await listAllActivePortfolioTrades(tx, portfolioId);
  const tradeById = new Map(activeTrades.map((t) => [t.id, t]));

  const missingIds = new Set<Id>();
  for (const lot of lots) {
    if (!tradeById.has(lot.buyTradeId)) {
      missingIds.add(lot.buyTradeId);
    }
  }
  for (const match of matches) {
    if (!tradeById.has(match.buyTradeId)) {
      missingIds.add(match.buyTradeId);
    }
    if (!tradeById.has(match.sellTradeId)) {
      missingIds.add(match.sellTradeId);
    }
  }

  if (missingIds.size > 0) {
    const historicalTrades = await listPortfolioTradesByIds(tx, portfolioId, [
      ...missingIds,
    ]);
    for (const trade of historicalTrades) {
      tradeById.set(trade.id, trade);
    }
  }

  return {
    activeTradeCount: activeTrades.length,
    tradeById,
  };
}

function serializeRatio(ratio: Ratio | null | undefined) {
  if (!ratio) return null;
  return {
    n: ratio.n.toString(10),
    d: ratio.d.toString(10),
  };
}

function serializeMoney(money: Money | null | undefined) {
  if (!money) return null;
  return {
    minor: money.minor.toString(10),
    currency: money.currency,
  };
}

function mapLotDto(
  lot: Lot & { readonly lotIndex?: number },
  runId: Id,
  recalcGeneration: number,
  tradeById: ReadonlyMap<Id, TradeRecord>,
): LotDto {
  const buyTrade = tradeById.get(lot.buyTradeId);
  return {
    id: lot.id,
    portfolioId: lot.portfolioId,
    instrumentId: lot.instrumentId,
    buyTradeId: lot.buyTradeId,
    runId,
    recalcGeneration,
    lotIndex: lot.lotIndex ?? 0,
    acquiredAt: lot.acquiredAt,
    acquiredSequence: lot.acquiredSequence,
    taxDay: lot.taxDay,
    originalQty: {
      atoms: lot.originalQty.atoms.toString(10),
      scale: lot.originalQty.scale,
    },
    basisQty: {
      atoms: lot.basisQty.atoms.toString(10),
      scale: lot.basisQty.scale,
    },
    remainingQty: {
      atoms: lot.remainingQty.atoms.toString(10),
      scale: lot.remainingQty.scale,
    },
    originalGross: serializeMoney(buyTrade?.gross),
    originalFee: serializeMoney(buyTrade?.fee),
    buyGrossPln: lot.buyGrossPln.toString(10),
    buyFeePln: lot.buyFeePln.toString(10),
    costBasisPln: lot.costBasisPln.toString(10),
    basisCostPln: lot.basisCostPln.toString(10),
    remainingCostBasisPln: lot.remainingCostBasisPln.toString(10),
    grossFxTableNumber: lot.grossFxTableNumber,
    grossFxEffectiveDay: lot.grossFxEffectiveDay,
    grossFxRate: serializeRatio(lot.grossFxRate),
    feeFxTableNumber: lot.feeFxTableNumber,
    feeFxEffectiveDay: lot.feeFxEffectiveDay,
    feeFxRate: serializeRatio(lot.feeFxRate),
    calcVersion: lot.calcVersion,
    fxPending: lot.fxPending,
    closed: lot.closed,
  };
}

function mapLotMatchDto(
  match: LotMatch,
  runId: Id,
  recalcGeneration: number,
  tradeById: ReadonlyMap<Id, TradeRecord>,
): LotMatchDto {
  const sellTrade = tradeById.get(match.sellTradeId);
  return {
    id: match.id,
    portfolioId: match.portfolioId,
    instrumentId: match.instrumentId,
    lotId: match.lotId,
    buyTradeId: match.buyTradeId,
    sellTradeId: match.sellTradeId,
    runId,
    recalcGeneration,
    kind: match.kind,
    matchIndex: match.matchIndex,
    acquiredAt: match.acquiredAt,
    acquiredTaxDay: match.acquiredTaxDay,
    disposedAt: match.disposedAt,
    disposedTaxDay: match.disposedTaxDay,
    matchedQty: {
      atoms: match.matchedQty.atoms.toString(10),
      scale: match.matchedQty.scale,
    },
    fractionalQty: match.fractionalQty
      ? {
          n: match.fractionalQty.n.toString(10),
          d: match.fractionalQty.d.toString(10),
          scale: match.fractionalQty.scale,
        }
      : null,
    originalTradeGross: serializeMoney(sellTrade?.gross),
    originalTradeFee: serializeMoney(sellTrade?.fee),
    costBasisPln: match.costBasisPln.toString(10),
    grossProceedsPln: match.grossProceedsPln.toString(10),
    sellFeePln: match.sellFeePln.toString(10),
    netProceedsPln: match.netProceedsPln.toString(10),
    realizedGainPln: match.realizedGainPln.toString(10),
    grossFxTableNumber: match.grossFxTableNumber,
    grossFxEffectiveDay: match.grossFxEffectiveDay,
    grossFxRate: serializeRatio(match.grossFxRate),
    feeFxTableNumber: match.feeFxTableNumber,
    feeFxEffectiveDay: match.feeFxEffectiveDay,
    feeFxRate: serializeRatio(match.feeFxRate),
    calcVersion: match.calcVersion,
    fxPending: match.fxPending,
  };
}

function mapLotRunDto(
  run: LotRunRecord,
  entries?: {
    readonly lots: LotDto[];
    readonly matches: LotMatchDto[];
  },
): LotRunDto {
  return {
    id: run.id,
    portfolioId: run.portfolioId,
    generation: run.generation,
    isCurrent: run.isCurrent,
    reason: run.reason,
    triggerTradeId: run.triggerTradeId,
    calcVersion: run.calcVersion,
    fxPendingCount: run.fxPendingCount,
    eventCount: run.eventCount,
    lotCount: run.lotCount,
    matchCount: run.matchCount,
    supersededAt: run.supersededAt,
    createdAt: run.createdAt,
    revision: run.revision.toString(10),
    ...(entries !== undefined
      ? { lots: entries.lots, matches: entries.matches }
      : {}),
  };
}

function blockedSummary(): TaxLotsSummaryDto {
  return {
    openCostBasisPln: null,
    realizedGrossProceedsPln: null,
    realizedSellFeesPln: null,
    realizedNetProceedsPln: null,
    realizedCostBasisPln: null,
    realizedGainPln: null,
    estimatedPitTaxPln: null,
  };
}

function zeroSummary(): TaxLotsSummaryDto {
  return {
    openCostBasisPln: "0",
    realizedGrossProceedsPln: "0",
    realizedSellFeesPln: "0",
    realizedNetProceedsPln: "0",
    realizedCostBasisPln: "0",
    realizedGainPln: "0",
    estimatedPitTaxPln: "0",
  };
}

function summarizePersistedPortfolioLots(params: {
  readonly currentRun: LotRunRecord | null;
  readonly lots: readonly Lot[];
  readonly matches: readonly LotMatch[];
  readonly activeTradeCount: number;
  readonly taxWrapper: PortfolioTaxWrapper;
}): {
  readonly finalTaxBlocked: boolean;
  readonly taxSummaryStatus: TaxSummaryStatusDto;
  readonly pendingFxCount: number;
  readonly pendingFxTradeIds: Id[];
  readonly summary: TaxLotsSummaryDto;
} {
  if (!params.currentRun) {
    if (params.activeTradeCount > 0) {
      return {
        finalTaxBlocked: true,
        taxSummaryStatus: "not_computed",
        pendingFxCount: 0,
        pendingFxTradeIds: [],
        summary: blockedSummary(),
      };
    }
    return {
      finalTaxBlocked: false,
      taxSummaryStatus: "ready",
      pendingFxCount: 0,
      pendingFxTradeIds: [],
      summary: zeroSummary(),
    };
  }

  const pendingSet = new Set<Id>();
  for (const l of params.lots) {
    if (l.fxPending) {
      pendingSet.add(l.buyTradeId);
    }
  }
  for (const m of params.matches) {
    if (m.fxPending) {
      pendingSet.add(m.sellTradeId);
    }
  }
  const pendingFxTradeIds = [...pendingSet].sort();
  const pendingFxCount = Math.max(
    params.currentRun.fxPendingCount,
    pendingFxTradeIds.length,
  );
  const finalTaxBlocked = pendingFxCount > 0;

  if (finalTaxBlocked) {
    return {
      finalTaxBlocked: true,
      taxSummaryStatus: "pending_fx",
      pendingFxCount,
      pendingFxTradeIds,
      summary: blockedSummary(),
    };
  }

  let openCostBasisPln = 0n;
  for (const lot of params.lots) {
    openCostBasisPln += lot.remainingCostBasisPln;
  }

  let realizedGrossProceedsPln = 0n;
  let realizedSellFeesPln = 0n;
  let realizedNetProceedsPln = 0n;
  let realizedCostBasisPln = 0n;
  let realizedGainPln = 0n;
  for (const match of params.matches) {
    realizedGrossProceedsPln += match.grossProceedsPln;
    realizedSellFeesPln += match.sellFeePln;
    realizedNetProceedsPln += match.netProceedsPln;
    realizedCostBasisPln += match.costBasisPln;
    realizedGainPln += match.realizedGainPln;
  }

  const estimatedPitTaxPln =
    params.taxWrapper === "taxable" && realizedGainPln > 0n
      ? roundRatio(realizedGainPln * POLISH_PIT_RATE_NUM, POLISH_PIT_RATE_DEN)
      : 0n;

  return {
    finalTaxBlocked: false,
    taxSummaryStatus: "ready",
    pendingFxCount: 0,
    pendingFxTradeIds: [],
    summary: {
      openCostBasisPln: openCostBasisPln.toString(10),
      realizedGrossProceedsPln: realizedGrossProceedsPln.toString(10),
      realizedSellFeesPln: realizedSellFeesPln.toString(10),
      realizedNetProceedsPln: realizedNetProceedsPln.toString(10),
      realizedCostBasisPln: realizedCostBasisPln.toString(10),
      realizedGainPln: realizedGainPln.toString(10),
      estimatedPitTaxPln: estimatedPitTaxPln.toString(10),
    },
  };
}

function extractPreviousFrozenFx(
  currentRun: LotRunRecord | null,
  lots: readonly Lot[],
  matches: readonly LotMatch[],
): FrozenTaxFxRecord[] {
  if (!currentRun) return [];
  const frozen: FrozenTaxFxRecord[] = [];

  for (const lot of lots) {
    frozen.push({
      tradeId: lot.buyTradeId,
      leg: "gross",
      tableNumber: lot.grossFxTableNumber,
      effectiveDay: lot.grossFxEffectiveDay,
      rate: lot.grossFxRate,
      fxPending: lot.fxPending,
      calcVersion: lot.calcVersion,
      recalcGeneration: currentRun.generation,
    });
    frozen.push({
      tradeId: lot.buyTradeId,
      leg: "fee",
      tableNumber: lot.feeFxTableNumber,
      effectiveDay: lot.feeFxEffectiveDay,
      rate: lot.feeFxRate,
      fxPending: lot.fxPending,
      calcVersion: lot.calcVersion,
      recalcGeneration: currentRun.generation,
    });
  }

  for (const match of matches) {
    const grossLeg =
      match.kind === "cash_in_lieu" ? "cashInLieuProceeds" : "gross";
    const feeLeg = match.kind === "cash_in_lieu" ? "cashInLieuFee" : "fee";
    frozen.push({
      tradeId: match.sellTradeId,
      leg: grossLeg,
      tableNumber: match.grossFxTableNumber,
      effectiveDay: match.grossFxEffectiveDay,
      rate: match.grossFxRate,
      fxPending: match.fxPending,
      calcVersion: match.calcVersion,
      recalcGeneration: currentRun.generation,
    });
    frozen.push({
      tradeId: match.sellTradeId,
      leg: feeLeg,
      tableNumber: match.feeFxTableNumber,
      effectiveDay: match.feeFxEffectiveDay,
      rate: match.feeFxRate,
      fxPending: match.fxPending,
      calcVersion: match.calcVersion,
      recalcGeneration: currentRun.generation,
    });
  }

  return frozen;
}

function serializeCorrections(diffs: readonly TaxFxCorrectionDiff[]) {
  return diffs.map((d) => ({
    tradeId: d.tradeId,
    leg: d.leg,
    previousTableNumber: d.previousTableNumber,
    previousEffectiveDay: d.previousEffectiveDay,
    previousRate: serializeRatio(d.previousRate),
    nextTableNumber: d.nextTableNumber,
    nextEffectiveDay: d.nextEffectiveDay,
    nextRate: serializeRatio(d.nextRate),
    previousCalcVersion: d.previousCalcVersion,
    nextCalcVersion: d.nextCalcVersion,
    previousGeneration: d.previousGeneration,
  }));
}

function applyLegOverrides(
  activeTrades: readonly TradeRecord[],
  legOverrides: RecomputePortfolioLotsBodyDto["legOverrides"],
): TaxTradeInput[] {
  const activeById = new Map(activeTrades.map((t) => [t.id, t]));
  if (legOverrides) {
    for (const tradeId of Object.keys(legOverrides)) {
      if (!activeById.has(tradeId)) {
        throw new ValidationError(
          `legOverrides tradeId "${tradeId}" is not an active trade in this portfolio`,
          { code: "INVALID_LEG_OVERRIDE", details: { tradeId } },
        );
      }
    }
  }

  return activeTrades.map((t) => {
    const ov = legOverrides?.[t.id];
    let cashInLieu: TaxSplitCashInLieuInput | null = null;
    if (ov?.cashInLieu) {
      cashInLieu = {
        proceeds: {
          minor: BigInt(ov.cashInLieu.proceeds.minor),
          currency: ov.cashInLieu.proceeds.currency,
        },
        fee: ov.cashInLieu.fee
          ? {
              minor: BigInt(ov.cashInLieu.fee.minor),
              currency: ov.cashInLieu.fee.currency,
            }
          : null,
        ...(ov.cashInLieu.taxDay !== undefined
          ? { taxDay: ov.cashInLieu.taxDay }
          : {}),
        ...(ov.cashInLieu.feeTaxDay !== undefined
          ? { feeTaxDay: ov.cashInLieu.feeTaxDay }
          : {}),
      };
    }

    return {
      ...t,
      instrument: t.instrumentId,
      ...(ov?.feeTaxDay !== undefined ? { feeTaxDay: ov.feeTaxDay } : {}),
      ...(ov?.withholdingTaxDay !== undefined
        ? { withholdingTaxDay: ov.withholdingTaxDay }
        : {}),
      ...(ov?.withholdingTax !== undefined
        ? {
            withholdingTax: ov.withholdingTax
              ? {
                  minor: BigInt(ov.withholdingTax.minor),
                  currency: ov.withholdingTax.currency,
                }
              : null,
          }
        : {}),
      ...(cashInLieu !== null ? { cashInLieu } : {}),
    };
  });
}

async function preparePortfolioLotsRecompute(
  runScoped: ScopedRunner,
  portfolioId: Id,
  body: RecomputePortfolioLotsBodyDto,
  fxOptions: FixOptions = {},
): Promise<PreparedLotsRecompute> {
  // 1. Short read-only transaction to validate role/module/portfolio & read frozen baseline
  const baseline = await runScoped(async (rtx) => {
    await assertWriterRole(rtx);
    await assertInvestmentsModuleEnabled(rtx);
    const portfolio = await getPortfolio(rtx, portfolioId);
    if (
      body.triggerTradeId !== undefined &&
      body.triggerTradeId !== null &&
      !(await portfolioTradeExists(rtx, portfolioId, body.triggerTradeId))
    ) {
      throw new ValidationError(
        `triggerTradeId "${body.triggerTradeId}" does not belong to portfolio "${portfolioId}"`,
        { code: "INVALID_TRADE_ID" },
      );
    }

    const activeTrades = await listAllActivePortfolioTrades(rtx, portfolioId);
    const runs = await listPortfolioLotRuns(rtx, portfolioId);
    const currentRun = runs.find((r) => r.isCurrent) ?? null;
    const currentLots = currentRun
      ? await getPortfolioLots(rtx, portfolioId, {
          generation: currentRun.generation,
          includeClosed: true,
        })
      : [];
    const currentMatches = currentRun
      ? await getPortfolioLotMatches(rtx, portfolioId, {
          generation: currentRun.generation,
        })
      : [];

    return {
      portfolio,
      activeTrades,
      currentRun,
      currentLots,
      currentMatches,
    };
  });

  const taxInputs = applyLegOverrides(baseline.activeTrades, body.legOverrides);

  // 2. Price ALL foreign-currency legs strictly OUTSIDE any DB transaction/lock.
  // Structurally strip `db` so NBP Table A tax mode never short-circuits via stale cache.
  const { db: _omitDb, ...safeFxOptions } = fxOptions;
  const durableGapRecorder: MarketGapRecorder = async (gap) => {
    await runScoped((gtx) => enqueueMarketGap(gtx, gap));
  };

  const pricedResult = await priceTradesForTax(taxInputs, {
    country: "PL",
    ...(safeFxOptions.nbpProvider !== undefined
      ? { nbpProvider: safeFxOptions.nbpProvider }
      : {}),
    ...(safeFxOptions.lookbackDays !== undefined
      ? { lookbackDays: safeFxOptions.lookbackDays }
      : {}),
    ...(safeFxOptions.now !== undefined ? { now: safeFxOptions.now } : {}),
    gapRecorder: safeFxOptions.gapRecorder ?? durableGapRecorder,
    ...(body.calcVersion !== undefined ? { calcVersion: body.calcVersion } : {}),
    fix: (day, from, to, mode, taxOpts) => {
      const { db: _omitTaxDb, ...safeTaxOpts } = (taxOpts ?? {}) as FixOptions;
      return fix(day, from, to, mode, {
        ...safeFxOptions,
        ...safeTaxOpts,
        country: "PL",
      });
    },
  });

  // 3. Compare newly resolved FX provenance against previously frozen active generation
  const previousFrozen = extractPreviousFrozenFx(
    baseline.currentRun,
    baseline.currentLots,
    baseline.currentMatches,
  );
  const corrections = detectTaxFxCorrections(previousFrozen, pricedResult.trades);

  if (corrections.length > 0 && body.confirmProviderCorrection !== true) {
    throw new ConflictError(
      "NBP Table A tax FX rate or table number differs from the frozen active generation; confirm provider correction to publish a new immutable revision",
      {
        code: "FX_CORRECTION_CONFIRMATION_REQUIRED",
        details: {
          currentGeneration: baseline.currentRun?.generation ?? null,
          corrections: serializeCorrections(corrections),
        },
      },
    );
  }

  return {
    portfolioScope: scopeFromPortfolio(baseline.portfolio),
    portfolioTaxWrapper: baseline.portfolio.taxWrapper,
    expectedGeneration: baseline.currentRun?.generation ?? null,
    activeTradeSignature: buildTradeSignature(baseline.activeTrades),
    activeTrades: baseline.activeTrades,
    pricedResult,
    corrections,
  };
}

export function registerLotRoutes(
  app: FastifyInstance,
  options: RegisterLotRoutesOptions = {},
): void {
  const auditCfg = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route(app, {
    method: "GET",
    path: "/portfolios/:id/lots",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Read active FIFO tax lots, realized disposal matches, frozen NBP Table A FX provenance, and blocked/ready tax summary for a portfolio",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    querySchema: PortfolioLotsQuerySchema,
    responseSchema: PortfolioLotsResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const includeClosed = query.includeClosed !== "false";

      const result = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const portfolio = await getPortfolio(tx, params.id);
        const runs = await listPortfolioLotRuns(tx, params.id);
        const currentRun = runs.find((r) => r.isCurrent) ?? null;

        const allCurrentLots = currentRun
          ? await getPortfolioLots(tx, params.id, {
              generation: currentRun.generation,
              includeClosed: true,
            })
          : [];
        const currentMatches = currentRun
          ? await getPortfolioLotMatches(tx, params.id, {
              generation: currentRun.generation,
            })
          : [];

        const { activeTradeCount, tradeById } = await loadTradeLookupForEntries(
          tx,
          params.id,
          allCurrentLots,
          currentMatches,
        );

        const visibleLots = includeClosed
          ? allCurrentLots
          : allCurrentLots.filter((l) => !l.closed);

        const summaryState = summarizePersistedPortfolioLots({
          currentRun,
          lots: allCurrentLots,
          matches: currentMatches,
          activeTradeCount,
          taxWrapper: portfolio.taxWrapper,
        });

        return {
          portfolioId: params.id,
          taxWrapper: portfolio.taxWrapper,
          calculationVersion: currentRun?.calcVersion ?? null,
          generation: currentRun?.generation ?? null,
          runId: currentRun?.id ?? null,
          finalTaxBlocked: summaryState.finalTaxBlocked,
          taxSummaryStatus: summaryState.taxSummaryStatus,
          pendingFxCount: summaryState.pendingFxCount,
          pendingFxTradeIds: summaryState.pendingFxTradeIds,
          summary: summaryState.summary,
          lots: visibleLots.map((l) =>
            mapLotDto(l, l.runId, l.recalcGeneration, tradeById),
          ),
          matches: currentMatches.map((m) =>
            mapLotMatchDto(m, m.runId, m.recalcGeneration, tradeById),
          ),
        } satisfies PortfolioLotsResponseDto;
      });

      return { statusCode: 200, body: result };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/portfolios/:id/lot-runs",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Read immutable FIFO recalculation generation history for auditability across retroactive trades and confirmed FX revisions",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    querySchema: PortfolioLotRunsQuerySchema,
    responseSchema: PortfolioLotRunsResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const includeEntries = query.includeEntries === "true";

      const result = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        await getPortfolio(tx, params.id);
        const runs = await listPortfolioLotRuns(tx, params.id);
        const currentRun = runs.find((r) => r.isCurrent) ?? null;

        if (!includeEntries) {
          return {
            portfolioId: params.id,
            currentGeneration: currentRun?.generation ?? null,
            runs: runs.map((r) => mapLotRunDto(r)),
          } satisfies PortfolioLotRunsResponseDto;
        }

        const allLots = await getPortfolioLots(tx, params.id, {
          includeHistory: true,
          includeClosed: true,
        });
        const allMatches = await getPortfolioLotMatches(tx, params.id, {
          includeHistory: true,
        });
        const { tradeById } = await loadTradeLookupForEntries(
          tx,
          params.id,
          allLots,
          allMatches,
        );

        const lotsByGen = new Map<number, LotDto[]>();
        for (const lot of allLots) {
          let list = lotsByGen.get(lot.recalcGeneration);
          if (!list) {
            list = [];
            lotsByGen.set(lot.recalcGeneration, list);
          }
          list.push(mapLotDto(lot, lot.runId, lot.recalcGeneration, tradeById));
        }

        const matchesByGen = new Map<number, LotMatchDto[]>();
        for (const match of allMatches) {
          let list = matchesByGen.get(match.recalcGeneration);
          if (!list) {
            list = [];
            matchesByGen.set(match.recalcGeneration, list);
          }
          list.push(
            mapLotMatchDto(match, match.runId, match.recalcGeneration, tradeById),
          );
        }

        return {
          portfolioId: params.id,
          currentGeneration: currentRun?.generation ?? null,
          runs: runs.map((r) =>
            mapLotRunDto(r, {
              lots: lotsByGen.get(r.generation) ?? [],
              matches: matchesByGen.get(r.generation) ?? [],
            }),
          ),
        } satisfies PortfolioLotRunsResponseDto;
      });

      return { statusCode: 200, body: result };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/portfolios/:id/lots/recompute",
    scope: "write:transactions",
    moduleKey: "investments_net_worth",
    summary:
      "Price portfolio trades with Polish art. 11a D-1 NBP Table A FX outside DB locks, require confirmation on provider rate revisions, and publish an immutable FIFO lot generation",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    bodySchema: RecomputePortfolioLotsBodySchema,
    responseSchema: RecomputePortfolioLotsResponseSchema,
    prepare: ({ params, body, withScope: runScoped }) =>
      preparePortfolioLotsRecompute(runScoped, params.id, body, options.fxOptions),
    handler: async ({ request, params, body, prepared, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertInvestmentsModuleEnabled(tx!);

      // 1. Acquire exclusive parent portfolio row lock before version/state re-checks
      const portLockRes = await tx!.client.query<{ id: string }>(
        `SELECT id
         FROM public.portfolios
         WHERE id = $1::uuid
         LIMIT 1
         FOR UPDATE`,
        [params.id],
      );
      if (portLockRes.rows.length === 0) {
        throw new NotFoundError("Portfolio not found in active scope", {
          code: "NOT_FOUND",
        });
      }

      // 2. Re-verify active trades & current generation inside the lock (prevents TOCTOU races)
      const liveActiveTrades = await listAllActivePortfolioTrades(tx!, params.id);
      if (
        buildTradeSignature(liveActiveTrades) !== prepared.activeTradeSignature
      ) {
        throw new ConflictError(
          "Portfolio trades changed concurrently during FX preparation; retry recompute",
          { code: "REVISION_CONFLICT" },
        );
      }

      const liveRuns = await listPortfolioLotRuns(tx!, params.id);
      const liveCurrentGen =
        liveRuns.find((r) => r.isCurrent)?.generation ?? null;
      if (liveCurrentGen !== prepared.expectedGeneration) {
        throw new ConflictError(
          "Portfolio lot generation changed concurrently; retry recompute",
          { code: "REVISION_CONFLICT" },
        );
      }

      const reason =
        body.reason ??
        (prepared.corrections.length > 0
          ? "fx_revision"
          : prepared.expectedGeneration === null
            ? "initial"
            : "manual");

      const recomputed = await recomputePortfolioLots(
        tx!,
        params.id,
        prepared.pricedResult.trades,
        {
          reason,
          triggerTradeId: body.triggerTradeId ?? null,
          calcVersion: prepared.pricedResult.calcVersion,
        },
      );

      const postRuns = await listPortfolioLotRuns(tx!, params.id);
      const createdRun = postRuns.find((r) => r.id === recomputed.runId);
      if (!createdRun) {
        throw new Error("Recomputed lot run header missing after persistence");
      }

      const tradeById = new Map(prepared.activeTrades.map((t) => [t.id, t]));
      const taxSummary = summarizeTaxBook(recomputed.book, {
        taxWrapper: prepared.portfolioTaxWrapper,
      });

      const pendingReasons: TaxFxPendingReasonDto[] = [];
      for (const [tradeId, reasons] of Object.entries(
        prepared.pricedResult.pendingReasonsByTradeId,
      )) {
        for (const r of reasons) {
          pendingReasons.push({
            tradeId,
            leg: r.leg,
            legTaxDay: r.legTaxDay,
            fromCurrency: r.fromCurrency,
            toCurrency: r.toCurrency,
            code: r.code,
            message: r.message.slice(0, 512),
          });
        }
      }

      const lotDtos = recomputed.book.lots.map((l) =>
        mapLotDto(l, recomputed.runId, recomputed.generation, tradeById),
      );
      const matchDtos = recomputed.book.matches.map((m) =>
        mapLotMatchDto(m, recomputed.runId, recomputed.generation, tradeById),
      );

      schedulePortfolioAudit(
        tx!,
        { ...auditCfg, ...getRequestAuditMeta(request) },
        {
          actor: caller.userId,
          action: AUDIT_ACTIONS.PORTFOLIO_LOTS_RECOMPUTE,
          result: "success",
          scope: prepared.portfolioScope,
        },
      );

      const bodyOut: RecomputePortfolioLotsResponseDto = {
        portfolioId: params.id,
        taxWrapper: prepared.portfolioTaxWrapper,
        calculationVersion: prepared.pricedResult.calcVersion,
        generation: recomputed.generation,
        runId: recomputed.runId,
        finalTaxBlocked: taxSummary.finalTaxBlocked,
        taxSummaryStatus: taxSummary.taxSummaryStatus,
        pendingFxCount: recomputed.book.totals.fxPendingCount,
        pendingFxTradeIds: [...prepared.pricedResult.pendingFxTradeIds],
        pendingReasons,
        appliedCorrectionCount: prepared.corrections.length,
        run: mapLotRunDto(createdRun),
        summary: {
          openCostBasisPln:
            taxSummary.openCostBasisPln !== null
              ? taxSummary.openCostBasisPln.toString(10)
              : null,
          realizedGrossProceedsPln:
            taxSummary.realizedGrossProceedsPln !== null
              ? taxSummary.realizedGrossProceedsPln.toString(10)
              : null,
          realizedSellFeesPln:
            taxSummary.realizedSellFeesPln !== null
              ? taxSummary.realizedSellFeesPln.toString(10)
              : null,
          realizedNetProceedsPln:
            taxSummary.realizedNetProceedsPln !== null
              ? taxSummary.realizedNetProceedsPln.toString(10)
              : null,
          realizedCostBasisPln:
            taxSummary.realizedCostBasisPln !== null
              ? taxSummary.realizedCostBasisPln.toString(10)
              : null,
          realizedGainPln:
            taxSummary.realizedGainPln !== null
              ? taxSummary.realizedGainPln.toString(10)
              : null,
          estimatedPitTaxPln:
            taxSummary.estimatedPitTaxPln !== null
              ? taxSummary.estimatedPitTaxPln.toString(10)
              : null,
        },
        lots: lotDtos,
        matches: matchDtos,
      };

      return { statusCode: 200, body: bodyOut };
    },
  });
}
