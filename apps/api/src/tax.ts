import {
  type ExportPit38WorkingPaperQueryDto,
  ExportPit38WorkingPaperQuerySchema,
  type GetPit38ReportQueryDto,
  GetPit38ReportQuerySchema,
  type Pit38ReportDto,
  type Pit38ReportResponseDto,
  Pit38ReportResponseSchema,
  type Pit38WorkingPaperExportResponseDto,
  Pit38WorkingPaperExportResponseSchema,
} from "@tresorium/contracts";
import {
  type Book,
  type Ctx,
  DomainError,
  type FeeRecord,
  fifo,
  getPortfolioLotMatches,
  getPortfolioLots,
  type Id,
  type InstrumentKind,
  isUuid,
  listAllActivePortfolioTrades,
  listPortfolioDividends,
  listPortfolioLotRuns,
  type Lot,
  type LotMatch,
  type LotRunRecord,
  NotFoundError,
  normalizeCurrency,
  type PortfolioAssetClass,
  type PortfolioTaxWrapper,
  pricePlnTrades,
  type TaxAccountInput,
  type TaxDividendInput,
  type TaxInstrumentMeta,
  type TaxNonSecuritiesEntry,
  type TaxSummary,
  type TradeRecord,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import { getPack } from "@tresorium/country-packs";
import "@tresorium/country-packs/pl";
import {
  formatPlPit38WorkingPaper,
  plPit38TaxEstimator,
} from "@tresorium/country-packs/pl/pit38";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import { AUDIT_ACTIONS, type AuditDb } from "./audit.js";
import {
  assertInvestmentsModuleEnabled,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import { loadOkiAccountsByPortfolioIds } from "./oki.js";
import { registerV1Route } from "./routes.js";
import {
  parseViewParam,
  readActiveMembershipEpoch,
  visibleScopes,
} from "./visibility.js";

export interface RegisterTaxRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

interface PortfolioTaxRowDb {
  readonly id: Id;
  readonly scope_id: Id;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
  readonly name: string;
  readonly tax_wrapper: PortfolioTaxWrapper;
  readonly asset_class: PortfolioAssetClass;
  readonly currency: string;
  readonly archived_at: Date | string | null;
}

interface NonSecRowDb {
  readonly id: Id;
  readonly label: string;
  readonly owner_user_id: Id;
  readonly visibility: Visibility;
}

function parseUuidCsvParam(
  raw: string | undefined,
  fieldName: string,
  maxItems: number,
): Id[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  const seen = new Set<Id>();
  const out: Id[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    if (!isUuid(trimmed)) {
      throw new ValidationError(
        `Invalid UUID in '${fieldName}': '${trimmed}'`,
        { code: "INVALID_UUID" },
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length > maxItems) {
        throw new ValidationError(
          `Parameter '${fieldName}' exceeds maximum of ${maxItems} items`,
          { code: "VALIDATION_ERROR" },
        );
      }
    }
  }
  return out;
}

function emptyBook(): Book {
  return {
    lots: [],
    matches: [],
    realized: [],
    fees: [],
    positions: [],
    totals: {
      openCostBasisPln: 0n,
      realizedGrossProceedsPln: 0n,
      realizedSellFeesPln: 0n,
      realizedNetProceedsPln: 0n,
      realizedCostBasisPln: 0n,
      realizedGainPln: 0n,
      buyFeesPln: 0n,
      sellFeesPln: 0n,
      standaloneFeesPln: 0n,
      fxPendingCount: 0,
    },
  };
}

function serializeRatio(
  ratio: { readonly n: bigint; readonly d: bigint } | null | undefined,
) {
  if (!ratio) return null;
  return {
    n: ratio.n.toString(10),
    d: ratio.d.toString(10),
  };
}

function isLotRunStale(
  currentRun: LotRunRecord,
  activeTrades: readonly TradeRecord[],
  currentLots: readonly Lot[],
  currentMatches: readonly LotMatch[],
): boolean {
  if (currentRun.eventCount !== activeTrades.length) {
    return true;
  }
  const runCreatedMs = Date.parse(currentRun.createdAt);
  if (
    !Number.isNaN(runCreatedMs) &&
    activeTrades.some((t) => {
      const tMs = Date.parse(t.createdAt);
      return !Number.isNaN(tMs) && tMs > runCreatedMs;
    })
  ) {
    return true;
  }

  const activeTradeIds = new Set<Id>();
  const activeBuyIds = new Set<Id>();
  const activeSellIds = new Set<Id>();
  for (const t of activeTrades) {
    activeTradeIds.add(t.id);
    if (t.kind === "buy") activeBuyIds.add(t.id);
    else if (t.kind === "sell") activeSellIds.add(t.id);
  }

  const lotBuyIds = new Set<Id>();
  for (const l of currentLots) {
    if (!activeBuyIds.has(l.buyTradeId)) {
      return true;
    }
    lotBuyIds.add(l.buyTradeId);
  }
  if (lotBuyIds.size !== activeBuyIds.size) {
    return true;
  }

  const sellMatchIds = new Set<Id>();
  for (const m of currentMatches) {
    if (!activeTradeIds.has(m.buyTradeId) || !activeTradeIds.has(m.sellTradeId)) {
      return true;
    }
    if (m.kind === "sell") {
      sellMatchIds.add(m.sellTradeId);
    }
  }
  if (sellMatchIds.size !== activeSellIds.size) {
    return true;
  }

  return false;
}

function projectStandaloneFeeRecords(
  activeTrades: readonly TradeRecord[],
  calcVersion: string,
  runHasPendingFx: boolean,
): FeeRecord[] {
  const fees: FeeRecord[] = [];
  for (const t of activeTrades) {
    if (t.kind !== "fee") continue;
    const feeCcy = t.fee ? normalizeCurrency(t.fee.currency) : "PLN";
    const isPln = feeCcy === "PLN";
    fees.push({
      tradeId: t.id,
      portfolioId: t.portfolioId,
      instrumentId: t.instrumentId,
      occurredAt: t.occurredAt,
      sequence: t.sequence,
      taxDay: t.taxDay,
      amountPln: isPln ? (t.fee?.minor ?? 0n) : 0n,
      feeFxTableNumber: null,
      feeFxEffectiveDay: null,
      feeFxRate: isPln ? { n: 1n, d: 1n } : null,
      calcVersion,
      fxPending: !isPln && runHasPendingFx,
    });
  }
  return fees;
}

function mapPit38SummaryToDto(
  summary: TaxSummary,
  view: View,
  country: string,
): Pit38ReportDto {
  return {
    year: summary.year,
    ownerId: summary.ownerId,
    view,
    country,
    currency: summary.currency,
    complete: summary.complete,
    draftOnly: summary.draftOnly,
    filingSupported: summary.filingSupported,
    regulationsVersion: summary.regulationsVersion,
    sources: summary.sources.map((s) => ({ title: s.title, url: s.url })),
    proceedsMinor:
      summary.proceeds !== null ? summary.proceeds.toString(10) : null,
    costsMinor: summary.costs !== null ? summary.costs.toString(10) : null,
    costBasisMinor:
      summary.costBasis !== null ? summary.costBasis.toString(10) : null,
    sellFeesMinor:
      summary.sellFees !== null ? summary.sellFees.toString(10) : null,
    gainMinor: summary.gain !== null ? summary.gain.toString(10) : null,
    taxableBaseMinor:
      summary.taxableBase !== null ? summary.taxableBase.toString(10) : null,
    estimateMinor:
      summary.estimate !== null ? summary.estimate.toString(10) : null,
    totalEstimateMinor:
      summary.totalEstimate !== null
        ? summary.totalEstimate.toString(10)
        : null,
    matches: summary.matches.map((m) => ({
      accountId: m.accountId,
      accountName: m.accountName,
      sellTradeId: m.sellTradeId,
      buyTradeId: m.buyTradeId,
      lotId: m.lotId,
      instrumentId: m.instrumentId,
      instrumentSymbol: m.instrumentSymbol,
      instrumentIsin: m.instrumentIsin,
      kind: m.kind,
      matchedQty: {
        atoms: m.matchedQty.atoms.toString(10),
        scale: m.matchedQty.scale,
      },
      fractionalQty: m.fractionalQty
        ? {
            n: m.fractionalQty.n.toString(10),
            d: m.fractionalQty.d.toString(10),
            scale: m.fractionalQty.scale,
          }
        : null,
      acquiredDay: m.acquiredDay,
      sellDay: m.sellDay,
      proceedsPlnMinor:
        m.proceedsPln !== null ? m.proceedsPln.toString(10) : null,
      costBasisPlnMinor:
        m.costBasisPln !== null ? m.costBasisPln.toString(10) : null,
      sellFeePlnMinor:
        m.sellFeePln !== null ? m.sellFeePln.toString(10) : null,
      totalCostPlnMinor:
        m.totalCostPln !== null ? m.totalCostPln.toString(10) : null,
      gainPlnMinor: m.gainPln !== null ? m.gainPln.toString(10) : null,
      fxPending: m.fxPending,
      sellFxTableNumber: m.sellFxTableNumber,
      sellFxEffectiveDay: m.sellFxEffectiveDay,
      sellFxRate: serializeRatio(m.sellFxRate),
      buyFxTableNumber: m.buyFxTableNumber,
      buyFxEffectiveDay: m.buyFxEffectiveDay,
      buyFxRate: serializeRatio(m.buyFxRate),
    })),
    foreign: {
      complete: summary.foreign.complete,
      items: summary.foreign.items.map((d) => ({
        dividendId: d.dividendId,
        accountId: d.accountId,
        accountName: d.accountName,
        instrumentId: d.instrumentId,
        instrumentSymbol: d.instrumentSymbol,
        country: d.country,
        payDay: d.payDay,
        grossPlnMinor: d.grossPln !== null ? d.grossPln.toString(10) : null,
        withheldPlnMinor:
          d.withheldPln !== null ? d.withheldPln.toString(10) : null,
        domesticTaxPlnMinor:
          d.domesticTaxPln !== null ? d.domesticTaxPln.toString(10) : null,
        treatyDocumented: d.treatyDocumented,
        treatyCapBps: d.treatyCapBps,
        treatyLimitPlnMinor:
          d.treatyLimitPln !== null ? d.treatyLimitPln.toString(10) : null,
        creditedTaxPlnMinor:
          d.creditedTaxPln !== null ? d.creditedTaxPln.toString(10) : null,
        taxDuePlnMinor: d.taxDuePln !== null ? d.taxDuePln.toString(10) : null,
        fxPending: d.fxPending,
      })),
      grossPlnMinor:
        summary.foreign.grossPln !== null
          ? summary.foreign.grossPln.toString(10)
          : null,
      withheldPlnMinor:
        summary.foreign.withheldPln !== null
          ? summary.foreign.withheldPln.toString(10)
          : null,
      domesticTaxPlnMinor:
        summary.foreign.domesticTaxPln !== null
          ? summary.foreign.domesticTaxPln.toString(10)
          : null,
      creditedTaxPlnMinor:
        summary.foreign.creditedTaxPln !== null
          ? summary.foreign.creditedTaxPln.toString(10)
          : null,
      taxDuePlnMinor:
        summary.foreign.taxDuePln !== null
          ? summary.foreign.taxDuePln.toString(10)
          : null,
    },
    exclusions: summary.exclusions.map((e) => ({
      accountId: e.accountId,
      itemId: e.itemId,
      name: e.name,
      ownerUserId: e.ownerUserId,
      visibility: e.visibility,
      taxWrapper: e.taxWrapper,
      assetClass: e.assetClass,
      reason: e.reason,
      isolatedProceedsPlnMinor:
        e.isolatedProceedsPln !== null
          ? e.isolatedProceedsPln.toString(10)
          : null,
      isolatedGainPlnMinor:
        e.isolatedGainPln !== null ? e.isolatedGainPln.toString(10) : null,
      isolatedDividendsCount: e.isolatedDividendsCount,
      isolatedForeignWithheldPlnMinor:
        e.isolatedForeignWithheldPln !== undefined &&
        e.isolatedForeignWithheldPln !== null
          ? e.isolatedForeignWithheldPln.toString(10)
          : null,
      note: e.note,
    })),
    warnings: summary.warnings.map((w) => ({
      code: w.code,
      message: w.message,
      itemIds: [...w.itemIds],
    })),
    missingFxItemIds: [...summary.missingFxItemIds],
  };
}

/**
 * Computes a read-only, strictly RLS-scoped Polish PIT-38 draft working report
 * inside `tx`. All DB queries run strictly sequentially on `tx`.
 */
export async function computeWorkspacePit38(
  tx: Tx,
  ctx: Ctx,
  params: {
    readonly view?: View;
    readonly year?: number;
    readonly documentedDividendIds?: readonly Id[];
    readonly assignedSharedPortfolioIds?: readonly Id[];
  } = {},
): Promise<{
  readonly summary: TaxSummary;
  readonly report: Pit38ReportDto;
}> {
  await readActiveMembershipEpoch(tx);
  const view = parseViewParam(params.view, "all");

  const wsRes = await tx.client.query<{
    base_currency: string;
    timezone: string;
    country: string;
  }>(
    `SELECT base_currency, timezone, country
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

  const country = ws.country.trim().toUpperCase();
  const baseCurrency = normalizeCurrency(ws.base_currency);
  const today = getTodayInTimeZone(ws.timezone);
  const defaultYear = Number.parseInt(today.slice(0, 4), 10);
  const year = params.year ?? defaultYear;

  if (country !== "PL") {
    throw new ValidationError(
      `Polish PIT-38 working report is only supported for country="PL", received "${country}"`,
      { code: "UNSUPPORTED_TAX_COUNTRY" },
    );
  }
  const estimator = getPack("pl")?.taxEstimators[0] ?? plPit38TaxEstimator;

  const assignedSharedSet = new Set(params.assignedSharedPortfolioIds ?? []);
  if (assignedSharedSet.size > 0) {
    const okiOverrideRes = await tx.client.query<{ id: string }>(
      `SELECT p.id
       FROM public.portfolios AS p
       WHERE p.id = ANY($1::uuid[])
         AND p.tax_wrapper = 'oki'
       UNION
       SELECT oa.id
       FROM public.oki_accounts AS oa
       WHERE oa.id = ANY($1::uuid[]) OR oa.portfolio_id = ANY($1::uuid[])
       LIMIT 1`,
      [[...assignedSharedSet]],
    );
    if (okiOverrideRes.rows.length > 0) {
      throw new ValidationError(
        "Taxpayer attribution for OKI accounts is bound on the account record and cannot be overridden via report parameters",
        { code: "OKI_TAXPAYER_OVERRIDE_FORBIDDEN" },
      );
    }
  }
  const scopeIds = await visibleScopes(tx, view);

  const accounts: TaxAccountInput[] = [];
  const nonSecurities: TaxNonSecuritiesEntry[] = [];

  if (scopeIds.length > 0) {
    const pfRes = await tx.client.query<PortfolioTaxRowDb>(
      `SELECT id, scope_id, owner_user_id, visibility, name,
              tax_wrapper, asset_class, currency, archived_at
       FROM public.portfolios
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND scope_id = ANY($1::uuid[])
       ORDER BY created_at ASC, id ASC`,
      [scopeIds],
    );
    const okiByPortfolioId = await loadOkiAccountsByPortfolioIds(
      tx,
      pfRes.rows.map((pf) => pf.id),
    );

    for (const pf of pfRes.rows) {
      const runs = await listPortfolioLotRuns(tx, pf.id);
      const currentRun = runs.find((r) => r.isCurrent) ?? null;
      const currentLots = currentRun
        ? await getPortfolioLots(tx, pf.id, {
            generation: currentRun.generation,
            includeClosed: true,
          })
        : [];
      const currentMatches = currentRun
        ? await getPortfolioLotMatches(tx, pf.id, {
            generation: currentRun.generation,
          })
        : [];
      const activeTrades = await listAllActivePortfolioTrades(tx, pf.id);
      const dividends = await listPortfolioDividends(tx, pf.id);

      const hasYearActivity =
        currentMatches.some(
          (m) => Number.parseInt(m.disposedTaxDay.slice(0, 4), 10) === year,
        ) ||
        activeTrades.some(
          (t) => Number.parseInt(t.taxDay.slice(0, 4), 10) === year,
        ) ||
        dividends.some(
          (d) => Number.parseInt(d.payDay.slice(0, 4), 10) === year,
        );

      if (pf.archived_at !== null && !hasYearActivity) {
        continue;
      }

      const instrumentMeta: Record<Id, TaxInstrumentMeta> = {};
      const missingInstIds = new Set<Id>();

      for (const tr of activeTrades) {
        if (tr.instrumentId && tr.instrumentSymbol && tr.instrumentKind) {
          instrumentMeta[tr.instrumentId] = {
            symbol: tr.instrumentSymbol,
            isin: tr.instrumentIsin,
            kind: tr.instrumentKind,
          };
        }
      }
      for (const dv of dividends) {
        if (!instrumentMeta[dv.instrumentId]) {
          instrumentMeta[dv.instrumentId] = {
            symbol: dv.instrumentSymbol,
            isin: dv.instrumentIsin,
            kind: dv.instrumentKind,
          };
        }
      }
      for (const m of currentMatches) {
        if (!instrumentMeta[m.instrumentId]) {
          missingInstIds.add(m.instrumentId);
        }
      }
      for (const l of currentLots) {
        if (!instrumentMeta[l.instrumentId]) {
          missingInstIds.add(l.instrumentId);
        }
      }

      if (missingInstIds.size > 0) {
        const instRes = await tx.client.query<{
          id: Id;
          symbol: string;
          isin: string | null;
          kind: InstrumentKind;
        }>(
          `SELECT id, symbol, isin, kind
           FROM public.instruments
           WHERE id = ANY($1::uuid[])`,
          [[...missingInstIds]],
        );
        for (const inst of instRes.rows) {
          instrumentMeta[inst.id] = {
            symbol: inst.symbol,
            isin: inst.isin,
            kind: inst.kind,
          };
        }
      }

      const relevantTrades = activeTrades.filter(
        (t) =>
          t.kind === "buy" ||
          t.kind === "sell" ||
          t.kind === "split" ||
          t.kind === "fee",
      );
      const allPln = relevantTrades.every(
        (t) =>
          (!t.gross || normalizeCurrency(t.gross.currency) === "PLN") &&
          (!t.fee || normalizeCurrency(t.fee.currency) === "PLN"),
      );

      let book: Book;
      const pendingFxTradeIds: Id[] = [];
      let staleLotRun = false;

      if (currentRun) {
        const stale = isLotRunStale(
          currentRun,
          activeTrades,
          currentLots,
          currentMatches,
        );
        if (!stale) {
          book = {
            ...emptyBook(),
            lots: currentLots,
            matches: currentMatches,
            fees: projectStandaloneFeeRecords(
              activeTrades,
              currentRun.calcVersion,
              currentRun.fxPendingCount > 0,
            ),
          };
        } else if (relevantTrades.length === 0) {
          book = emptyBook();
        } else if (allPln) {
          try {
            const priced = pricePlnTrades(
              relevantTrades.map((t) => ({ ...t, instrument: t.instrumentId })),
            );
            book = fifo(priced);
          } catch (err) {
            if (err instanceof DomainError) {
              book = emptyBook();
              staleLotRun = true;
            } else {
              throw err;
            }
          }
        } else {
          book = emptyBook();
          staleLotRun = true;
        }
      } else {
        const hasYearSellOrFee = relevantTrades.some(
          (t) =>
            (t.kind === "sell" || t.kind === "fee") &&
            Number.parseInt(t.taxDay.slice(0, 4), 10) === year,
        );
        if (relevantTrades.length === 0 || !hasYearSellOrFee) {
          book = emptyBook();
        } else if (allPln) {
          const priced = pricePlnTrades(
            relevantTrades.map((t) => ({ ...t, instrument: t.instrumentId })),
          );
          book = fifo(priced);
        } else {
          book = emptyBook();
          for (const t of relevantTrades) {
            if (
              (t.gross && normalizeCurrency(t.gross.currency) !== "PLN") ||
              (t.fee && normalizeCurrency(t.fee.currency) !== "PLN")
            ) {
              pendingFxTradeIds.push(t.id);
            }
          }
        }
      }

      const taxDividends: TaxDividendInput[] = dividends.map((d) => ({
        id: d.id,
        portfolioId: d.portfolioId,
        instrumentId: d.instrumentId,
        instrumentSymbol: d.instrumentSymbol,
        instrumentIsin: d.instrumentIsin,
        country: d.country,
        payDay: d.payDay,
        withholdingTaxDay: d.withholdingTaxDay,
        grossMinor: d.gross.minor,
        grossCurrency: d.gross.currency,
        withheldMinor: d.withheld.minor,
        withheldCurrency: d.withheld.currency,
        grossBaseMinor: d.grossPln,
        withheldBaseMinor: d.withheldPln,
        feeBaseMinor: d.feePln,
        fxPending: d.fxPending,
      }));

      const boundOki =
        pf.tax_wrapper === "oki"
          ? (okiByPortfolioId.get(pf.id) ?? null)
          : null;

      accounts.push({
        accountId: pf.id,
        name: pf.name,
        ownerUserId: pf.owner_user_id,
        ...(pf.tax_wrapper === "oki"
          ? {
              assignedTaxpayerId: boundOki ? boundOki.taxpayerUserId : null,
            }
          : pf.visibility === "shared"
            ? {
                assignedTaxpayerId: assignedSharedSet.has(pf.id)
                  ? ctx.user_id
                  : null,
              }
            : {}),
        visibility: pf.visibility,
        taxWrapper: pf.tax_wrapper,
        assetClass: pf.asset_class,
        book,
        dividends: taxDividends,
        instrumentMeta,
        ...(pendingFxTradeIds.length > 0 ? { pendingFxTradeIds } : {}),
        ...(staleLotRun ? { staleLotRun: true } : {}),
      });
    }

    const walletRes = await tx.client.query<NonSecRowDb>(
      `SELECT id, label, owner_user_id, visibility
       FROM public.crypto_addresses
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND scope_id = ANY($1::uuid[])
         AND archived_at IS NULL
       ORDER BY created_at ASC, id ASC`,
      [scopeIds],
    );
    for (const w of walletRes.rows) {
      nonSecurities.push({
        id: w.id,
        name: w.label,
        kind: "crypto_wallet",
        ownerUserId: w.owner_user_id,
        visibility: w.visibility,
        ...(w.visibility === "shared" ? { assignedTaxpayerId: null } : {}),
      });
    }

    const metalRes = await tx.client.query<{
      id: Id;
      name: string;
      owner_user_id: Id;
      visibility: Visibility;
    }>(
      `SELECT id, name, owner_user_id, visibility
       FROM public.metal_lots
       WHERE workspace_id = app_rls.ctx_workspace_id()
         AND scope_id = ANY($1::uuid[])
         AND archived_at IS NULL
       ORDER BY created_at ASC, id ASC`,
      [scopeIds],
    );
    for (const m of metalRes.rows) {
      nonSecurities.push({
        id: m.id,
        name: m.name,
        kind: "physical_metal",
        ownerUserId: m.owner_user_id,
        visibility: m.visibility,
        ...(m.visibility === "shared" ? { assignedTaxpayerId: null } : {}),
      });
    }
  }

  const summary = estimator.run({
    year,
    ownerId: ctx.user_id,
    baseCurrency,
    accounts,
    nonSecurities,
    ...(params.documentedDividendIds
      ? { documentedDividendIds: params.documentedDividendIds }
      : {}),
  });

  return {
    summary,
    report: mapPit38SummaryToDto(summary, view, country),
  };
}

export function registerTaxRoutes(
  app: FastifyInstance,
  options: RegisterTaxRoutesOptions = {},
): void {
  const auditCfg = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route<unknown, GetPit38ReportQueryDto, unknown, Pit38ReportResponseDto>(
    app,
    {
      method: "GET",
      path: "/tax/pit38",
      scope: "read:accounts",
      moduleKey: "investments_net_worth",
      summary:
        "Compute draft informational Polish PIT-38 working report isolated by taxpayer, preferential wrapper, and asset regime",
      tags: ["investments"],
      querySchema: GetPit38ReportQuerySchema,
      responseSchema: Pit38ReportResponseSchema,
      handler: async ({ ctx, query, withScope: runScoped }) => {
        const documentedDividendIds = parseUuidCsvParam(
          query.documentedDividendIds,
          "documentedDividendIds",
          500,
        );
        const assignedSharedPortfolioIds = parseUuidCsvParam(
          query.assignedSharedPortfolioIds,
          "assignedSharedPortfolioIds",
          100,
        );
        const result = await runScoped(async (tx) => {
          await assertInvestmentsModuleEnabled(tx);
          return computeWorkspacePit38(tx, ctx, {
            ...(query.view !== undefined ? { view: query.view } : {}),
            ...(query.year !== undefined ? { year: query.year } : {}),
            documentedDividendIds,
            assignedSharedPortfolioIds,
          });
        });

        return {
          statusCode: 200,
          body: {
            report: result.report,
          },
        };
      },
    },
  );

  registerV1Route<
    unknown,
    ExportPit38WorkingPaperQueryDto,
    unknown,
    Pit38WorkingPaperExportResponseDto
  >(app, {
    method: "GET",
    path: "/tax/pit38/export",
    scope: "read:accounts",
    moduleKey: "investments_net_worth",
    summary:
      "Export draft Polish PIT-38 working paper (JSON and formula-neutralized CSV following MF brochure sections, marked non-filing)",
    tags: ["investments"],
    querySchema: ExportPit38WorkingPaperQuerySchema,
    responseSchema: Pit38WorkingPaperExportResponseSchema,
    handler: async ({ request, ctx, query, withScope: runScoped }) => {
      const documentedDividendIds = parseUuidCsvParam(
        query.documentedDividendIds,
        "documentedDividendIds",
        500,
      );
      const assignedSharedPortfolioIds = parseUuidCsvParam(
        query.assignedSharedPortfolioIds,
        "assignedSharedPortfolioIds",
        100,
      );

      const exported = await runScoped(async (tx) => {
        await assertInvestmentsModuleEnabled(tx);
        const computed = await computeWorkspacePit38(tx, ctx, {
          ...(query.view !== undefined ? { view: query.view } : {}),
          ...(query.year !== undefined ? { year: query.year } : {}),
          documentedDividendIds,
          assignedSharedPortfolioIds,
        });
        const formatted = formatPlPit38WorkingPaper(computed.summary);
        const wp = formatted.workingPaper;
        const reqMeta = getRequestAuditMeta(request);
        schedulePortfolioAudit(
          tx,
          { ...auditCfg, ...reqMeta },
          {
            actor: ctx.user_id,
            action: AUDIT_ACTIONS.TAX_PIT38_EXPORT,
            result: "success",
            scope: null,
          },
        );
        const ext = query.format === "csv" ? "csv" : "json";
        return {
          format: query.format,
          filename: `pit38-draft-working-paper-${computed.summary.year}.${ext}`,
          mimeType:
            query.format === "csv"
              ? ("text/csv" as const)
              : ("application/json" as const),
          generatedAt: new Date().toISOString(),
          workingPaper: {
            ...wp,
            sources: wp.sources.map((s) => ({ ...s })),
            sectionC: {
              ...wp.sectionC,
              matches: wp.sectionC.matches.map((m) => ({ ...m })),
            },
            sectionG: {
              ...wp.sectionG,
              items: wp.sectionG.items.map((d) => ({ ...d })),
            },
            exclusions: wp.exclusions.map((e) => ({ ...e })),
            warnings: wp.warnings.map((w) => ({
              ...w,
              itemIds: [...w.itemIds],
            })),
            missingFxItemIds: [...wp.missingFxItemIds],
          },
          csv: formatted.csv,
        };
      });

      return {
        statusCode: 200,
        body: exported,
      };
    },
  });
}
