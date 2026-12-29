import {
  type DividendDto,
  type DividendFxLegProvenanceDto,
  type PortfolioDividendsResponseDto,
  PortfolioDividendsQuerySchema,
  PortfolioDividendsResponseSchema,
  PortfolioIdParamsSchema,
  PortfolioMarkPricesMapSchema,
  type PortfolioMarkPriceInputDto,
  type RecordDividendBodyDto,
  RecordDividendBodySchema,
  RecordDividendResponseSchema,
  type UnrealizedPositionDto,
  validateInput,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  computeMarkValueMinor,
  computeTradeCashDeltaMinor,
  ConflictError,
  convertMoney,
  type Currency,
  type Day,
  type DividendFxLegProvenance,
  type DividendRecord,
  dividend,
  getInstrument,
  getPortfolio,
  getPortfolioLotMatches,
  getPortfolioLots,
  type Id,
  listAllActivePortfolioTrades,
  listPortfolioDividends,
  listPortfolioLotRuns,
  type Money,
  type MoneyTx,
  normalizeCurrency,
  NotFoundError,
  type PortfolioRecord,
  type Qty,
  type Quote,
  type Ratio,
  recordDividend,
  roundRatio,
  summarizeDividends,
  summarizePortfolioPnl,
  type SupportedCurrency,
  type TradeRecord,
  type UnrealizedValuationStatus,
  ValidationError,
} from "@tresorium/core";
import {
  priceForTax,
  type TaxPricedTrade,
} from "@tresorium/country-packs/pl/taxFx";
import {
  enqueueMarketGap,
  type FixOptions,
  fix,
  IDENTITY_FX_SOURCE,
  type MarketGapRecorder,
  MissingFixError,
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

export interface RegisterDividendRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

interface PreparedDividendRecord {
  readonly priced: TaxPricedTrade;
  readonly reinvestFxQuote?: Quote;
}

const POLISH_PIT_RATE_NUM = 19n;
const POLISH_PIT_RATE_DEN = 100n;

function serializeRatio(ratio: Ratio | null | undefined) {
  if (!ratio) return null;
  return {
    n: ratio.n.toString(10),
    d: ratio.d.toString(10),
  };
}

function mapProvenanceDto(
  prov: DividendFxLegProvenance,
): DividendFxLegProvenanceDto {
  return {
    source: prov.source,
    tableNumber: prov.tableNumber,
    effectiveDay: prov.effectiveDay,
    rate: serializeRatio(prov.rate),
  };
}

function mapDividendDto(div: DividendRecord): DividendDto {
  return {
    id: div.id,
    workspaceId: div.workspaceId,
    scopeId: div.scopeId,
    ownerUserId: div.ownerUserId,
    visibility: div.visibility,
    portfolioId: div.portfolioId,
    instrumentId: div.instrumentId,
    instrumentSymbol: div.instrumentSymbol,
    instrumentIsin: div.instrumentIsin,
    instrumentMic: div.instrumentMic,
    instrumentName: div.instrumentName,
    instrumentKind: div.instrumentKind,
    country: div.country,
    exDay: div.exDay,
    payDay: div.payDay,
    withholdingTaxDay: div.withholdingTaxDay,
    feeTaxDay: div.feeTaxDay,
    gross: {
      minor: div.gross.minor.toString(10),
      currency: div.gross.currency,
    },
    withheld: {
      minor: div.withheld.minor.toString(10),
      currency: div.withheld.currency,
    },
    fee: {
      minor: div.fee.minor.toString(10),
      currency: div.fee.currency,
    },
    net: {
      minor: div.net.minor.toString(10),
      currency: div.net.currency,
    },
    grossPln: div.grossPln !== null ? div.grossPln.toString(10) : null,
    withheldPln:
      div.withheldPln !== null ? div.withheldPln.toString(10) : null,
    feePln: div.feePln !== null ? div.feePln.toString(10) : null,
    netPln: div.netPln !== null ? div.netPln.toString(10) : null,
    grossFx: mapProvenanceDto(div.grossFx),
    withheldFx: mapProvenanceDto(div.withheldFx),
    feeFx: mapProvenanceDto(div.feeFx),
    calcVersion: div.calcVersion,
    fxPending: div.fxPending,
    reinvestTradeId: div.reinvestTradeId,
    reinvestQuantity: div.reinvestQuantity
      ? {
          atoms: div.reinvestQuantity.atoms.toString(10),
          scale: div.reinvestQuantity.scale,
        }
      : null,
    externalId: div.externalId,
    notes: div.notes,
    createdAt: div.createdAt,
    revision: div.revision.toString(10),
  };
}

function buildSafeTaxFxOptions(
  runScoped: ScopedRunner,
  fxOptions: FixOptions = {},
  calcVersion?: string,
) {
  // Structurally strip `db` so NBP Table A tax mode never short-circuits via stale cache.
  const { db: _omitDb, ...safeFxOptions } = fxOptions;
  const durableGapRecorder: MarketGapRecorder = async (gap) => {
    await runScoped((gtx) => enqueueMarketGap(gtx, gap));
  };

  return {
    country: "PL" as const,
    ...(safeFxOptions.nbpProvider !== undefined
      ? { nbpProvider: safeFxOptions.nbpProvider }
      : {}),
    ...(safeFxOptions.lookbackDays !== undefined
      ? { lookbackDays: safeFxOptions.lookbackDays }
      : {}),
    ...(safeFxOptions.now !== undefined ? { now: safeFxOptions.now } : {}),
    ...(calcVersion !== undefined ? { calcVersion } : {}),
    gapRecorder: safeFxOptions.gapRecorder ?? durableGapRecorder,
    fix: (
      day: Day,
      from: Currency,
      to: Currency,
      mode: "tax",
      taxOpts?: unknown,
    ) => {
      const { db: _omitTaxDb, ...safeTaxOpts } = (taxOpts ?? {}) as FixOptions;
      return fix(day, from, to, mode, {
        ...safeFxOptions,
        ...safeTaxOpts,
        country: "PL",
      });
    },
  };
}

function parseMarksParam(
  rawMarks: string | undefined,
): Record<Id, PortfolioMarkPriceInputDto> {
  if (!rawMarks || rawMarks.trim().length === 0) {
    return {};
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawMarks);
  } catch (cause) {
    throw new ValidationError("marks query parameter must be valid JSON", {
      code: "INVALID_MARKS",
      cause,
    });
  }
  return validateInput(PortfolioMarkPricesMapSchema, parsedJson, {
    code: "INVALID_MARKS",
    message: "Invalid marks query parameter",
  });
}

async function prepareRecordDividend(
  runScoped: ScopedRunner,
  portfolioId: Id,
  body: RecordDividendBodyDto,
  fxOptions: FixOptions = {},
): Promise<PreparedDividendRecord> {
  const grossMinor = BigInt(body.gross.minor);
  const grossCurrency = normalizeCurrency(body.gross.currency);
  const withheldMinor = body.withheld ? BigInt(body.withheld.minor) : 0n;
  const withheldCurrency = body.withheld
    ? normalizeCurrency(body.withheld.currency)
    : grossCurrency;
  const feeMinor = body.fee ? BigInt(body.fee.minor) : 0n;
  const feeCurrency = body.fee
    ? normalizeCurrency(body.fee.currency)
    : grossCurrency;

  if (grossMinor <= 0n) {
    throw new ValidationError("Dividend gross must be strictly positive", {
      code: "INVALID_DIVIDEND_AMOUNT",
    });
  }
  if (withheldMinor > 0n && withheldCurrency !== grossCurrency) {
    throw new ValidationError(
      `Withholding tax currency (${withheldCurrency}) must match gross currency (${grossCurrency})`,
      { code: "CURRENCY_MISMATCH" },
    );
  }
  if (feeMinor > 0n && feeCurrency !== grossCurrency) {
    throw new ValidationError(
      `Dividend fee currency (${feeCurrency}) must match gross currency (${grossCurrency})`,
      { code: "CURRENCY_MISMATCH" },
    );
  }
  const divBreakdown = dividend(grossMinor, withheldMinor, feeMinor);

  const payDay = assertIsoDay(body.payDay);
  const withholdingTaxDay = body.withholdingTaxDay
    ? assertIsoDay(body.withholdingTaxDay)
    : payDay;
  const feeTaxDay = body.feeTaxDay ? assertIsoDay(body.feeTaxDay) : payDay;

  const wantsReinvestCash = Boolean(body.reinvest?.postCashMovement === true);
  let reinvestGrossMinor = divBreakdown.net;
  let reinvestGrossCurrency = grossCurrency;
  let reinvestFeeMinor = 0n;
  let reinvestFeeCurrency = grossCurrency;
  let reinvestTaxDay = payDay;
  let reinvestCashDelta = 0n;

  if (body.reinvest && wantsReinvestCash) {
    reinvestGrossMinor = body.reinvest.gross
      ? BigInt(body.reinvest.gross.minor)
      : divBreakdown.net;
    reinvestGrossCurrency = body.reinvest.gross
      ? normalizeCurrency(body.reinvest.gross.currency)
      : grossCurrency;
    reinvestFeeMinor = body.reinvest.fee ? BigInt(body.reinvest.fee.minor) : 0n;
    reinvestFeeCurrency = body.reinvest.fee
      ? normalizeCurrency(body.reinvest.fee.currency)
      : reinvestGrossCurrency;
    reinvestTaxDay = body.reinvest.taxDay
      ? assertIsoDay(body.reinvest.taxDay)
      : payDay;

    if (reinvestFeeMinor > 0n && reinvestFeeCurrency !== reinvestGrossCurrency) {
      throw new ValidationError(
        `Fee currency (${reinvestFeeCurrency}) must match gross currency (${reinvestGrossCurrency}) when posting single cash movement`,
        { code: "CURRENCY_MISMATCH" },
      );
    }

    reinvestCashDelta = computeTradeCashDeltaMinor({
      kind: "buy",
      gross: { minor: reinvestGrossMinor, currency: reinvestGrossCurrency },
      fee:
        reinvestFeeMinor > 0n
          ? { minor: reinvestFeeMinor, currency: reinvestFeeCurrency }
          : null,
    });
  }

  const preRead = await runScoped(async (rtx) => {
    await assertWriterRole(rtx);
    await assertInvestmentsModuleEnabled(rtx);
    const portfolio = await getPortfolio(rtx, portfolioId);
    if (portfolio.archivedAt !== null) {
      throw new ConflictError("Cannot record dividend on an archived portfolio", {
        code: "PORTFOLIO_ARCHIVED",
      });
    }
    if (body.instrumentId !== undefined && body.instrumentId !== null) {
      await getInstrument(rtx, body.instrumentId);
    }

    if (!wantsReinvestCash || reinvestCashDelta === 0n) {
      return null;
    }

    const settlementAccId =
      body.reinvest!.settlementAccountId ?? portfolio.settlementAccountId;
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
    if (reinvestGrossCurrency !== settlementCurrency) {
      throw new ValidationError(
        `Trade currency (${reinvestGrossCurrency}) does not match settlement account currency (${settlementCurrency})`,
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
      day: reinvestTaxDay,
    };
  });

  // Resolve NBP Table A D-1 tax FX strictly OUTSIDE any DB transaction
  const priced = await priceForTax(
    {
      portfolioId,
      instrument: body.instrumentId ?? "dividend-instrument",
      kind: "dividend",
      occurredAt: `${payDay}T12:00:00.000Z`,
      taxDay: payDay,
      withholdingTaxDay,
      feeTaxDay,
      gross: { minor: grossMinor, currency: grossCurrency },
      withholdingTax: { minor: withheldMinor, currency: withheldCurrency },
      fee: { minor: feeMinor, currency: feeCurrency },
    },
    buildSafeTaxFxOptions(runScoped, fxOptions, body.calcVersion),
  );

  let reinvestFxQuote: Quote | undefined;
  if (preRead) {
    if (preRead.fromCurrency === preRead.toCurrency) {
      reinvestFxQuote = {
        instrument: `${preRead.fromCurrency}/${preRead.toCurrency}`,
        currency: preRead.toCurrency,
        value: { n: 1n, d: 1n },
        at: `${preRead.day}T00:00:00.000Z`,
        source: IDENTITY_FX_SOURCE,
        basis: "fixing",
      };
    } else {
      const shortScopedDb: MoneyTx = {
        query: (sql, params) =>
          runScoped((rtx) => rtx.client.query(sql, params as unknown[])),
      };
      const durableGapRecorder: MarketGapRecorder = async (gap) => {
        await runScoped((gtx) => enqueueMarketGap(gtx, gap));
      };
      reinvestFxQuote = await fix(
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
  }

  return {
    priced,
    ...(reinvestFxQuote !== undefined ? { reinvestFxQuote } : {}),
  };
}

interface OpenInstrumentLotAggregate {
  readonly instrumentId: Id;
  readonly symbol: string;
  readonly isin: string | null;
  readonly currency: Currency;
  remainingAtoms: bigint;
  scale: number;
  basisPln: bigint;
}

export function registerDividendRoutes(
  app: FastifyInstance,
  options: RegisterDividendRoutesOptions = {},
): void {
  const auditCfg = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route(app, {
    method: "GET",
    path: "/portfolios/:id/dividends",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "List recorded dividends with foreign withholding separation and return the 4-bucket P&L breakdown (Realized Tax FX, Unrealized Live FX, Dividends, Fees)",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    querySchema: PortfolioDividendsQuerySchema,
    responseSchema: PortfolioDividendsResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const explicitMarks = parseMarksParam(query.marks);

      // 1. Short read-only scoped transaction (strictly sequential queries; zero external FX inside tx)
      const snapshot = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const portfolio: PortfolioRecord = await getPortfolio(tx, params.id);
        const dividends = await listPortfolioDividends(tx, params.id);
        const activeTrades = await listAllActivePortfolioTrades(tx, params.id);
        const runs = await listPortfolioLotRuns(tx, params.id);
        const currentRun = runs.find((r) => r.isCurrent) ?? null;
        const currentLots = currentRun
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

        const instIds = new Set<Id>();
        for (const lot of currentLots) {
          instIds.add(lot.instrumentId);
        }
        const instMetaById = new Map<
          Id,
          { symbol: string; isin: string | null; currency: Currency }
        >();
        if (instIds.size > 0) {
          const instRes = await tx.client.query<{
            id: string;
            symbol: string;
            isin: string | null;
            currency: string;
          }>(
            `SELECT id, symbol, isin, currency
             FROM public.instruments
             WHERE id = ANY($1::uuid[])`,
            [[...instIds]],
          );
          for (const row of instRes.rows) {
            instMetaById.set(row.id, {
              symbol: row.symbol,
              isin: row.isin,
              currency: normalizeCurrency(row.currency),
            });
          }
        }

        return {
          portfolio,
          dividends,
          activeTrades,
          currentRun,
          currentLots,
          currentMatches,
          instMetaById,
        };
      });

      // 2. Price any standalone foreign-currency fee trades via Tax FX OUTSIDE DB tx
      const standaloneFeeTrades = snapshot.activeTrades.filter(
        (t: TradeRecord) => t.kind === "fee",
      );
      let standaloneFeesPln: bigint | null = 0n;
      let standaloneFeePending = false;
      const taxFxOpts = buildSafeTaxFxOptions(runScoped, options.fxOptions);

      for (const feeTrade of standaloneFeeTrades) {
        if (!feeTrade.fee || feeTrade.fee.minor === 0n) continue;
        if (feeTrade.fee.currency === "PLN") {
          standaloneFeesPln = (standaloneFeesPln ?? 0n) + feeTrade.fee.minor;
          continue;
        }
        const pricedFee = await priceForTax(
          {
            ...feeTrade,
            instrument: feeTrade.instrumentId,
          },
          taxFxOpts,
        );
        if (pricedFee.fxPending) {
          standaloneFeePending = true;
          standaloneFeesPln = null;
          break;
        }
        standaloneFeesPln = (standaloneFeesPln ?? 0n) + pricedFee.feePln;
      }

      // 3. Realized P&L & FIFO open cost basis (strictly Tax FX)
      let pendingLotsCount = 0;
      if (snapshot.currentRun) {
        const pendingIds = new Set<Id>();
        for (const l of snapshot.currentLots) {
          if (l.fxPending) pendingIds.add(l.buyTradeId);
        }
        for (const m of snapshot.currentMatches) {
          if (m.fxPending) pendingIds.add(m.sellTradeId);
        }
        pendingLotsCount = Math.max(
          snapshot.currentRun.fxPendingCount,
          pendingIds.size,
        );
      }

      const lotsNotComputed =
        !snapshot.currentRun && snapshot.activeTrades.length > 0;
      const lotsBlocked = lotsNotComputed || pendingLotsCount > 0;

      let openCostBasisPln = 0n;
      let buyFeesPln = 0n;
      for (const lot of snapshot.currentLots) {
        openCostBasisPln += lot.remainingCostBasisPln;
        buyFeesPln += lot.buyFeePln;
      }

      let realizedGrossProceedsPln = 0n;
      let realizedSellFeesPln = 0n;
      let realizedNetProceedsPln = 0n;
      let realizedCostBasisPln = 0n;
      let realizedGainPln = 0n;
      for (const match of snapshot.currentMatches) {
        realizedGrossProceedsPln += match.grossProceedsPln;
        realizedSellFeesPln += match.sellFeePln;
        realizedNetProceedsPln += match.netProceedsPln;
        realizedCostBasisPln += match.costBasisPln;
        realizedGainPln += match.realizedGainPln;
      }

      const estimatedPitTaxPln =
        snapshot.portfolio.taxWrapper === "taxable" && realizedGainPln > 0n
          ? roundRatio(
              realizedGainPln * POLISH_PIT_RATE_NUM,
              POLISH_PIT_RATE_DEN,
            )
          : 0n;

      const realizedBucket = !snapshot.currentRun
        ? lotsNotComputed
          ? {
              status: "not_computed" as const,
              finalTaxBlocked: true,
              pendingFxCount: 0,
              openCostBasisPln: null,
              grossProceedsPln: null,
              sellFeesPln: null,
              netProceedsPln: null,
              costBasisPln: null,
              gainPln: null,
              estimatedPitTaxPln: null,
            }
          : {
              status: "ready" as const,
              finalTaxBlocked: false,
              pendingFxCount: 0,
              openCostBasisPln: 0n,
              grossProceedsPln: 0n,
              sellFeesPln: 0n,
              netProceedsPln: 0n,
              costBasisPln: 0n,
              gainPln: 0n,
              estimatedPitTaxPln: 0n,
            }
        : lotsBlocked
          ? {
              status: "pending_fx" as const,
              finalTaxBlocked: true,
              pendingFxCount: pendingLotsCount,
              openCostBasisPln: null,
              grossProceedsPln: null,
              sellFeesPln: null,
              netProceedsPln: null,
              costBasisPln: null,
              gainPln: null,
              estimatedPitTaxPln: null,
            }
          : {
              status: "ready" as const,
              finalTaxBlocked: false,
              pendingFxCount: 0,
              openCostBasisPln,
              grossProceedsPln: realizedGrossProceedsPln,
              sellFeesPln: realizedSellFeesPln,
              netProceedsPln: realizedNetProceedsPln,
              costBasisPln: realizedCostBasisPln,
              gainPln: realizedGainPln,
              estimatedPitTaxPln,
            };

      // 4. Unrealized Market Change (strictly Live/Mark FX OUTSIDE DB tx, NEVER tax FX!)
      const openByInst = new Map<Id, OpenInstrumentLotAggregate>();
      if (!lotsBlocked) {
        for (const lot of snapshot.currentLots) {
          if (lot.remainingQty.atoms <= 0n) continue;
          const meta = snapshot.instMetaById.get(lot.instrumentId);
          const prev = openByInst.get(lot.instrumentId);
          if (!prev) {
            openByInst.set(lot.instrumentId, {
              instrumentId: lot.instrumentId,
              symbol: meta?.symbol ?? lot.instrumentId,
              isin: meta?.isin ?? null,
              currency: meta?.currency ?? snapshot.portfolio.currency,
              remainingAtoms: lot.remainingQty.atoms,
              scale: lot.remainingQty.scale,
              basisPln: lot.remainingCostBasisPln,
            });
          } else {
            prev.remainingAtoms += lot.remainingQty.atoms;
            prev.basisPln += lot.remainingCostBasisPln;
          }
        }
      }

      const openInstruments = [...openByInst.values()].sort((a, b) =>
        a.symbol.localeCompare(b.symbol),
      );
      const todayDay = (
        options.fxOptions?.now
          ? options.fxOptions.now()
          : new Date().toISOString()
      ).slice(0, 10);

      const liveFxCache = new Map<
        string,
        Awaited<ReturnType<typeof fix>> | null
      >();
      const resolveLiveFx = async (fromCcy: Currency) => {
        if (fromCcy === "PLN") {
          return {
            instrument: "PLN/PLN",
            currency: "PLN" as const,
            value: { n: 1n, d: 1n },
            at: options.fxOptions?.now
              ? options.fxOptions.now()
              : new Date().toISOString(),
            source: "identity",
            basis: "fixing" as const,
            effectiveDay: todayDay,
            tableNumber: null,
          };
        }
        if (liveFxCache.has(fromCcy)) {
          return liveFxCache.get(fromCcy)!;
        }
        const { db: _omitDb, ...safeFx } = options.fxOptions ?? {};
        try {
          const quote = await fix(todayDay, fromCcy, "PLN", "live", {
            ...safeFx,
            country: "PL",
          });
          liveFxCache.set(fromCcy, quote);
          return quote;
        } catch (err) {
          if (
            err instanceof MissingFixError ||
            (err instanceof Error &&
              "code" in err &&
              (err as { code?: unknown }).code === "MISSING_FIX")
          ) {
            liveFxCache.set(fromCcy, null);
            return null;
          }
          throw err;
        }
      };

      let unrealizedStatus: UnrealizedValuationStatus = "ready";
      let totalBasisPln: bigint | null = null;
      let totalMarkPln: bigint | null = null;
      const missingMarkInstrumentIds: Id[] = [];
      const unrealizedPositions: UnrealizedPositionDto[] = [];
      let valuedInstrumentCount = 0;

      if (lotsBlocked) {
        unrealizedStatus = "blocked_tax_basis";
      } else if (openInstruments.length === 0) {
        unrealizedStatus = "ready";
        totalBasisPln = 0n;
        totalMarkPln = 0n;
      } else {
        totalBasisPln = openCostBasisPln;
        let runningMarkPln = 0n;
        let hasMissingMark = false;
        let hasMissingLiveFx = false;

        for (const agg of openInstruments) {
          const qty: Qty = { atoms: agg.remainingAtoms, scale: agg.scale };
          const markInput = explicitMarks[agg.instrumentId];
          if (!markInput) {
            hasMissingMark = true;
            missingMarkInstrumentIds.push(agg.instrumentId);
            unrealizedPositions.push({
              instrumentId: agg.instrumentId,
              symbol: agg.symbol,
              isin: agg.isin,
              remainingQty: {
                atoms: agg.remainingAtoms.toString(10),
                scale: agg.scale,
              },
              basisPln: agg.basisPln.toString(10),
              markUnitPrice: null,
              markNative: null,
              markPln: null,
              deltaPln: null,
              liveFxSource: null,
              liveFxEffectiveDay: null,
              liveFxRate: null,
              liveFxAt: null,
            });
            continue;
          }

          const markCurrency = normalizeCurrency(markInput.currency);
          const unitPriceMinor =
            markInput.unitPriceMinor !== undefined
              ? BigInt(markInput.unitPriceMinor)
              : null;
          const markNativeMinor =
            markInput.totalMarkMinor !== undefined
              ? BigInt(markInput.totalMarkMinor)
              : computeMarkValueMinor(qty, unitPriceMinor!);

          if (markNativeMinor < 0n) {
            throw new ValidationError("Mark valuation must be non-negative", {
              code: "INVALID_MARKS",
            });
          }

          const markNative: Money = {
            minor: markNativeMinor,
            currency: markCurrency,
          };
          const liveQuote = await resolveLiveFx(markCurrency);
          if (!liveQuote) {
            hasMissingLiveFx = true;
            unrealizedPositions.push({
              instrumentId: agg.instrumentId,
              symbol: agg.symbol,
              isin: agg.isin,
              remainingQty: {
                atoms: agg.remainingAtoms.toString(10),
                scale: agg.scale,
              },
              basisPln: agg.basisPln.toString(10),
              markUnitPrice:
                unitPriceMinor !== null
                  ? {
                      minor: unitPriceMinor.toString(10),
                      currency: markCurrency,
                    }
                  : null,
              markNative: {
                minor: markNative.minor.toString(10),
                currency: markNative.currency,
              },
              markPln: null,
              deltaPln: null,
              liveFxSource: null,
              liveFxEffectiveDay: null,
              liveFxRate: null,
              liveFxAt: null,
            });
            continue;
          }

          const converted = convertMoney(markNative, liveQuote);
          valuedInstrumentCount += 1;
          runningMarkPln += converted.minor;

          unrealizedPositions.push({
            instrumentId: agg.instrumentId,
            symbol: agg.symbol,
            isin: agg.isin,
            remainingQty: {
              atoms: agg.remainingAtoms.toString(10),
              scale: agg.scale,
            },
            basisPln: agg.basisPln.toString(10),
            markUnitPrice:
              unitPriceMinor !== null
                ? {
                    minor: unitPriceMinor.toString(10),
                    currency: markCurrency,
                  }
                : null,
            markNative: {
              minor: markNative.minor.toString(10),
              currency: markNative.currency,
            },
            markPln: converted.minor.toString(10),
            deltaPln: (converted.minor - agg.basisPln).toString(10),
            liveFxSource: liveQuote.source,
            liveFxEffectiveDay: liveQuote.effectiveDay,
            liveFxRate: serializeRatio(liveQuote.value),
            liveFxAt: liveQuote.at,
          });
        }

        if (hasMissingLiveFx) {
          unrealizedStatus = "missing_live_fx";
          totalMarkPln = null;
        } else if (hasMissingMark) {
          unrealizedStatus = "awaiting_marks";
          totalMarkPln = null;
        } else {
          unrealizedStatus = "ready";
          totalMarkPln = runningMarkPln;
        }
      }

      // 5. Assemble 4-bucket separated P&L summary
      const dividendSummary = summarizeDividends(snapshot.dividends);
      const feesBlocked = lotsBlocked || standaloneFeePending;
      const pnl = summarizePortfolioPnl({
        realized: realizedBucket,
        unrealized: {
          status: unrealizedStatus,
          basisPln: totalBasisPln,
          markPln: totalMarkPln,
          valuedInstrumentCount,
          totalOpenInstrumentCount: openInstruments.length,
          missingMarkInstrumentIds,
          positions: [],
        },
        dividends: dividendSummary,
        fees: {
          finalTaxBlocked: feesBlocked,
          standaloneFeesPln: feesBlocked ? null : standaloneFeesPln,
          buyFeesPln: lotsBlocked ? null : buyFeesPln,
          sellFeesPln: lotsBlocked ? null : realizedSellFeesPln,
        },
      });

      const bodyOut: PortfolioDividendsResponseDto = {
        portfolioId: snapshot.portfolio.id,
        taxWrapper: snapshot.portfolio.taxWrapper,
        portfolioCurrency: snapshot.portfolio.currency,
        dividends: snapshot.dividends.map(mapDividendDto),
        pnl: {
          realized: {
            fxMode: pnl.realized.fxMode,
            status: pnl.realized.status,
            finalTaxBlocked: pnl.realized.finalTaxBlocked,
            pendingFxCount: pnl.realized.pendingFxCount,
            openCostBasisPln:
              pnl.realized.openCostBasisPln !== null
                ? pnl.realized.openCostBasisPln.toString(10)
                : null,
            grossProceedsPln:
              pnl.realized.grossProceedsPln !== null
                ? pnl.realized.grossProceedsPln.toString(10)
                : null,
            sellFeesPln:
              pnl.realized.sellFeesPln !== null
                ? pnl.realized.sellFeesPln.toString(10)
                : null,
            netProceedsPln:
              pnl.realized.netProceedsPln !== null
                ? pnl.realized.netProceedsPln.toString(10)
                : null,
            costBasisPln:
              pnl.realized.costBasisPln !== null
                ? pnl.realized.costBasisPln.toString(10)
                : null,
            gainPln:
              pnl.realized.gainPln !== null
                ? pnl.realized.gainPln.toString(10)
                : null,
            estimatedPitTaxPln:
              pnl.realized.estimatedPitTaxPln !== null
                ? pnl.realized.estimatedPitTaxPln.toString(10)
                : null,
          },
          unrealized: {
            fxMode: pnl.unrealized.fxMode,
            status: pnl.unrealized.status,
            basisPln:
              pnl.unrealized.basisPln !== null
                ? pnl.unrealized.basisPln.toString(10)
                : null,
            markPln:
              pnl.unrealized.markPln !== null
                ? pnl.unrealized.markPln.toString(10)
                : null,
            deltaPln:
              pnl.unrealized.deltaPln !== null
                ? pnl.unrealized.deltaPln.toString(10)
                : null,
            valuedInstrumentCount: pnl.unrealized.valuedInstrumentCount,
            totalOpenInstrumentCount: pnl.unrealized.totalOpenInstrumentCount,
            missingMarkInstrumentIds: [...pnl.unrealized.missingMarkInstrumentIds],
            positions: unrealizedPositions,
          },
          dividends: {
            fxMode: pnl.dividends.fxMode,
            count: pnl.dividends.count,
            reinvestedCount: pnl.dividends.reinvestedCount,
            finalTaxBlocked: pnl.dividends.finalTaxBlocked,
            fxPendingCount: pnl.dividends.fxPendingCount,
            grossPln:
              pnl.dividends.grossPln !== null
                ? pnl.dividends.grossPln.toString(10)
                : null,
            withheldPln:
              pnl.dividends.withheldPln !== null
                ? pnl.dividends.withheldPln.toString(10)
                : null,
            feePln:
              pnl.dividends.feePln !== null
                ? pnl.dividends.feePln.toString(10)
                : null,
            netPln:
              pnl.dividends.netPln !== null
                ? pnl.dividends.netPln.toString(10)
                : null,
            byCurrency: pnl.dividends.byCurrency.map((item) => ({
              currency: item.currency,
              grossMinor: item.grossMinor.toString(10),
              withheldMinor: item.withheldMinor.toString(10),
              feeMinor: item.feeMinor.toString(10),
              netMinor: item.netMinor.toString(10),
            })),
          },
          fees: {
            fxMode: pnl.fees.fxMode,
            finalTaxBlocked: pnl.fees.finalTaxBlocked,
            standaloneFeesPln:
              pnl.fees.standaloneFeesPln !== null
                ? pnl.fees.standaloneFeesPln.toString(10)
                : null,
            buyFeesPln:
              pnl.fees.buyFeesPln !== null
                ? pnl.fees.buyFeesPln.toString(10)
                : null,
            sellFeesPln:
              pnl.fees.sellFeesPln !== null
                ? pnl.fees.sellFeesPln.toString(10)
                : null,
            dividendFeesPln:
              pnl.fees.dividendFeesPln !== null
                ? pnl.fees.dividendFeesPln.toString(10)
                : null,
            totalPln:
              pnl.fees.totalPln !== null
                ? pnl.fees.totalPln.toString(10)
                : null,
          },
        },
      };

      return { statusCode: 200, body: bodyOut };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/portfolios/:id/dividends",
    scope: "write:transactions",
    moduleKey: "investments_net_worth",
    summary:
      "Record a dividend with separated foreign withholding tax, fee, NBP Table A tax FX provenance, and optional atomic DRIP reinvest buy trade",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    bodySchema: RecordDividendBodySchema,
    responseSchema: RecordDividendResponseSchema,
    prepare: ({ params, body, withScope: runScoped }) =>
      prepareRecordDividend(runScoped, params.id, body, options.fxOptions),
    handler: async ({ request, params, body, prepared, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertInvestmentsModuleEnabled(tx!);

      const portfolio = await getPortfolio(tx!, params.id);
      const priced = prepared.priced;
      const grossCurrency = normalizeCurrency(body.gross.currency);

      const instrumentRef = body.instrumentId
        ? body.instrumentId
        : {
            symbol: body.instrument!.symbol,
            name: body.instrument!.name,
            kind: body.instrument!.kind,
            currency: body.instrument!.currency,
            ...(body.instrument!.isin !== undefined
              ? { isin: body.instrument!.isin }
              : {}),
            ...(body.instrument!.mic !== undefined
              ? { mic: body.instrument!.mic }
              : {}),
            ...(body.instrument!.scale !== undefined
              ? { scale: body.instrument!.scale }
              : {}),
          };

      const created = await recordDividend(
        tx!,
        {
          ...(body.id !== undefined ? { id: body.id } : {}),
          portfolioId: params.id,
          instrument: instrumentRef,
          country: body.country,
          ...(body.exDay !== undefined ? { exDay: body.exDay } : {}),
          payDay: body.payDay,
          ...(body.withholdingTaxDay !== undefined
            ? { withholdingTaxDay: body.withholdingTaxDay }
            : {}),
          ...(body.feeTaxDay !== undefined
            ? { feeTaxDay: body.feeTaxDay }
            : {}),
          gross: {
            minor: BigInt(body.gross.minor),
            currency: grossCurrency,
          },
          withheld: body.withheld
            ? {
                minor: BigInt(body.withheld.minor),
                currency: normalizeCurrency(body.withheld.currency),
              }
            : null,
          fee: body.fee
            ? {
                minor: BigInt(body.fee.minor),
                currency: normalizeCurrency(body.fee.currency),
              }
            : null,
          grossPln: priced.legs.gross.plnMinor,
          withheldPln:
            (body.withheld ? BigInt(body.withheld.minor) : 0n) === 0n
              ? (priced.legs.withholdingTax.plnMinor ?? 0n)
              : priced.legs.withholdingTax.plnMinor,
          feePln:
            (body.fee ? BigInt(body.fee.minor) : 0n) === 0n
              ? (priced.legs.fee.plnMinor ?? 0n)
              : priced.legs.fee.plnMinor,
          grossFx: {
            source: priced.legs.gross.source,
            tableNumber: priced.legs.gross.tableNumber,
            effectiveDay: priced.legs.gross.effectiveDay,
            rate: priced.legs.gross.rate,
          },
          withheldFx: {
            source: priced.legs.withholdingTax.source,
            tableNumber: priced.legs.withholdingTax.tableNumber,
            effectiveDay: priced.legs.withholdingTax.effectiveDay,
            rate: priced.legs.withholdingTax.rate,
          },
          feeFx: {
            source: priced.legs.fee.source,
            tableNumber: priced.legs.fee.tableNumber,
            effectiveDay: priced.legs.fee.effectiveDay,
            rate: priced.legs.fee.rate,
          },
          calcVersion: priced.calcVersion,
          fxPending: priced.fxPending,
          ...(body.externalId !== undefined
            ? { externalId: body.externalId }
            : {}),
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
          ...(body.reinvest
            ? {
                reinvest: {
                  quantity: {
                    atoms: BigInt(body.reinvest.quantity.atoms),
                    scale: body.reinvest.quantity.scale,
                  },
                  ...(body.reinvest.occurredAt !== undefined
                    ? { occurredAt: body.reinvest.occurredAt }
                    : {}),
                  ...(body.reinvest.taxDay !== undefined
                    ? { taxDay: body.reinvest.taxDay }
                    : {}),
                  ...(body.reinvest.sequence !== undefined
                    ? { sequence: body.reinvest.sequence }
                    : {}),
                  ...(body.reinvest.gross !== undefined
                    ? {
                        gross: {
                          minor: BigInt(body.reinvest.gross.minor),
                          currency: normalizeCurrency(
                            body.reinvest.gross.currency,
                          ),
                        },
                      }
                    : {}),
                  ...(body.reinvest.fee !== undefined
                    ? {
                        fee: body.reinvest.fee
                          ? {
                              minor: BigInt(body.reinvest.fee.minor),
                              currency: normalizeCurrency(
                                body.reinvest.fee.currency,
                              ),
                            }
                          : null,
                      }
                    : {}),
                  ...(body.reinvest.externalId !== undefined
                    ? { externalId: body.reinvest.externalId }
                    : {}),
                  ...(body.reinvest.settlementAccountId !== undefined
                    ? {
                        settlementAccountId:
                          body.reinvest.settlementAccountId,
                      }
                    : {}),
                  ...(body.reinvest.postCashMovement !== undefined
                    ? { postCashMovement: body.reinvest.postCashMovement }
                    : {}),
                  ...(prepared.reinvestFxQuote !== undefined
                    ? { fxQuote: prepared.reinvestFxQuote }
                    : {}),
                },
              }
            : {}),
        },
        { requireModuleEnabled: true },
      );

      schedulePortfolioAudit(
        tx!,
        { ...auditCfg, ...getRequestAuditMeta(request) },
        {
          actor: caller.userId,
          action: AUDIT_ACTIONS.DIVIDEND_RECORD,
          result: "success",
          scope: scopeFromPortfolio(portfolio),
        },
      );

      return {
        statusCode: 201,
        body: { dividend: mapDividendDto(created) },
      };
    },
  });
}
