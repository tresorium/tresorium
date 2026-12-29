import {
  type BrokerImportCommitBodyDto,
  BrokerImportCommitBodySchema,
  type BrokerImportCommitResponseDto,
  BrokerImportCommitResponseSchema,
  type BrokerImportPreviewBodyDto,
  BrokerImportPreviewBodySchema,
  type BrokerImportPreviewResponseDto,
  BrokerImportPreviewResponseSchema,
  type BrokerMappingConfigDto,
  type BrokerParserInfoDto,
  type CsvDelimiterDto,
  type ListBrokerParsersResponseDto,
  ListBrokerParsersResponseSchema,
  PortfolioIdParamsSchema,
  type TradeDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  type BrokerImportPreview,
  type BrokerMappingConfig,
  type BrokerParser,
  ConflictError,
  computeTradeCashDeltaMinor,
  type Day,
  type DetailedBrokerParser,
  detectBrokerParser,
  getPortfolio,
  getTrade,
  type Id,
  type InstrumentSpec,
  listBrokerParsers,
  MAX_RECONCILE_ROWS,
  type MoneyTx,
  maskCardSecretsInImportedText,
  NotFoundError,
  normalizeCurrency,
  type ParseTradesOptions,
  previewBrokerImport,
  type Quote,
  record,
  type SupportedCurrency,
  type Trade,
  ValidationError,
} from "@tresorium/core";
import "@tresorium/country-packs/pl";
import { ImportValidationError, readGrid } from "@tresorium/imports";
import {
  enqueueMarketGap,
  type FixOptions,
  fix,
  IDENTITY_FX_SOURCE,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import { AUDIT_ACTIONS, type AuditDb } from "./audit.js";
import {
  decodeFileBase64,
  detectRawInputKind,
  detectSampleColumns,
  PREVIEW_JSON_BODY_LIMIT_BYTES,
  sha256HexBytes,
  sha256HexText,
  suggestDelimiterFromCsvBytes,
} from "./imports.js";
import {
  assertInvestmentsModuleEnabled,
  assertWriterRole,
  getRequestAuditMeta,
  mapTradeDto,
  schedulePortfolioAudit,
  scopeFromPortfolio,
} from "./portfolios.js";
import { loadOkiAccountsByPortfolioIds } from "./oki.js";
import {
  canonicalJsonStringify,
  registerV1Route,
  type ScopedRunner,
} from "./routes.js";

export interface RegisterBrokerImportRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

interface ParsedBrokerUpload {
  readonly detectedFormat: "csv" | "xlsx";
  readonly previewDigest: string;
  readonly preview: BrokerImportPreview;
  readonly sampleRows: string[][];
  readonly detectedColumns: string[];
  readonly suggestedDelimiter: CsvDelimiterDto | null;
}

interface PreparedBrokerCommit {
  readonly parsed: ParsedBrokerUpload;
  readonly fxQuotesByKey: ReadonlyMap<string, Quote>;
}

function toBrokerParserInfoDto(parser: BrokerParser): BrokerParserInfoDto {
  const detailed = parser as Partial<DetailedBrokerParser>;
  return {
    id: parser.id,
    version: parser.version,
    brokerKey: detailed.brokerKey ?? parser.id,
    brokerName: detailed.brokerName ?? parser.id,
    exportVersion: detailed.exportVersion ?? parser.version,
    verifiedOnRealSample: Boolean(detailed.verifiedOnRealSample),
  };
}

function toCoreBrokerMapping(
  dto: BrokerMappingConfigDto | undefined,
): BrokerMappingConfig | undefined {
  if (!dto) return undefined;
  return {
    ...(dto.delimiter !== undefined ? { delimiter: dto.delimiter } : {}),
    headerRowIndex: dto.headerRowIndex,
    ...(dto.firstDataRowIndex !== undefined
      ? { firstDataRowIndex: dto.firstDataRowIndex }
      : {}),
    columns: {
      ...(dto.columns.occurredAt !== undefined
        ? { occurredAt: dto.columns.occurredAt }
        : {}),
      ...(dto.columns.occurredDate !== undefined
        ? { occurredDate: dto.columns.occurredDate }
        : {}),
      ...(dto.columns.occurredTime !== undefined
        ? { occurredTime: dto.columns.occurredTime }
        : {}),
      ...(dto.columns.taxDay !== undefined
        ? { taxDay: dto.columns.taxDay }
        : {}),
      ...(dto.columns.kind !== undefined ? { kind: dto.columns.kind } : {}),
      ...(dto.columns.symbol !== undefined
        ? { symbol: dto.columns.symbol }
        : {}),
      ...(dto.columns.isin !== undefined ? { isin: dto.columns.isin } : {}),
      ...(dto.columns.mic !== undefined ? { mic: dto.columns.mic } : {}),
      ...(dto.columns.name !== undefined ? { name: dto.columns.name } : {}),
      ...(dto.columns.instrumentKind !== undefined
        ? { instrumentKind: dto.columns.instrumentKind }
        : {}),
      ...(dto.columns.quantity !== undefined
        ? { quantity: dto.columns.quantity }
        : {}),
      ...(dto.columns.unitPrice !== undefined
        ? { unitPrice: dto.columns.unitPrice }
        : {}),
      ...(dto.columns.gross !== undefined ? { gross: dto.columns.gross } : {}),
      ...(dto.columns.fee !== undefined ? { fee: dto.columns.fee } : {}),
      ...(dto.columns.currency !== undefined
        ? { currency: dto.columns.currency }
        : {}),
      ...(dto.columns.feeCurrency !== undefined
        ? { feeCurrency: dto.columns.feeCurrency }
        : {}),
      ...(dto.columns.externalId !== undefined
        ? { externalId: dto.columns.externalId }
        : {}),
      ...(dto.columns.splitRatio !== undefined
        ? { splitRatio: dto.columns.splitRatio }
        : {}),
      ...(dto.columns.comment !== undefined
        ? { comment: dto.columns.comment }
        : {}),
    },
    dateFormat: dto.dateFormat,
    decimalSeparator: dto.decimalSeparator,
    ...(dto.signConvention !== undefined
      ? { signConvention: dto.signConvention }
      : {}),
    ...(dto.defaultCurrency !== undefined
      ? { defaultCurrency: dto.defaultCurrency }
      : {}),
    ...(dto.defaultKind !== undefined ? { defaultKind: dto.defaultKind } : {}),
    ...(dto.defaultInstrumentKind !== undefined
      ? { defaultInstrumentKind: dto.defaultInstrumentKind }
      : {}),
  };
}

function buildParseOptions(
  portfolioId: Id,
  body: BrokerImportPreviewBodyDto | BrokerImportCommitBodyDto,
): ParseTradesOptions {
  const mapping = toCoreBrokerMapping(body.mapping);
  const confirmations =
    "confirmations" in body && body.confirmations
      ? {
          ...(body.confirmations.intradayOrder !== undefined
            ? { intradayOrder: body.confirmations.intradayOrder }
            : {}),
          ...(body.confirmations.taxDay !== undefined
            ? { taxDay: body.confirmations.taxDay }
            : {}),
        }
      : undefined;

  return {
    portfolioId,
    ...(mapping !== undefined ? { mapping } : {}),
    ...(body.isinOverrides !== undefined
      ? { isinOverrides: body.isinOverrides }
      : {}),
    ...(body.taxDayOverrides !== undefined
      ? { taxDayOverrides: body.taxDayOverrides }
      : {}),
    ...(body.sequenceOverrides !== undefined
      ? { sequenceOverrides: body.sequenceOverrides }
      : {}),
    ...(confirmations !== undefined ? { confirmations } : {}),
  };
}

async function parseUploadedBrokerGrid(
  portfolioId: Id,
  body: BrokerImportPreviewBodyDto | BrokerImportCommitBodyDto,
): Promise<ParsedBrokerUpload> {
  const rawBytes = decodeFileBase64(body.fileBase64);
  const fileSha256 = sha256HexBytes(rawBytes);
  const rawKind = detectRawInputKind(rawBytes);

  if (rawKind === "statement") {
    throw new ImportValidationError(
      "Bank XML/MT940/OFX statements are not valid brokerage statement inputs. Export your broker statement as CSV or XLSX.",
      { code: "BROKER_STATEMENT_FORMAT_UNSUPPORTED" },
    );
  }

  const detectedFormat: "csv" | "xlsx" = rawKind === "xlsx" ? "xlsx" : "csv";
  const encoding = body.encoding ?? "auto";
  const effectiveDelimiter = body.delimiter ?? body.mapping?.delimiter;

  // Parse untrusted CSV/XLSX strictly OUTSIDE any DB transaction inside isolated worker
  const grid = await readGrid(
    rawBytes,
    encoding,
    effectiveDelimiter !== undefined
      ? { delimiter: effectiveDelimiter }
      : undefined,
  );

  const sampleRows = grid
    .slice(0, 15)
    .map((row) => row.map((cell) => maskCardSecretsInImportedText(cell).slice(0, 512)));
  const detectedColumns = detectSampleColumns(sampleRows);
  const suggestedDelimiter: CsvDelimiterDto | null =
    detectedFormat === "csv"
      ? (effectiveDelimiter ?? suggestDelimiterFromCsvBytes(rawBytes, encoding))
      : null;

  const previewDigest = sha256HexText(
    canonicalJsonStringify({
      portfolioId,
      fileSha256,
      broker: body.broker,
      encoding,
      delimiter: effectiveDelimiter ?? null,
      mapping: body.mapping ?? null,
      isinOverrides: body.isinOverrides ?? null,
      taxDayOverrides: body.taxDayOverrides ?? null,
      sequenceOverrides: body.sequenceOverrides ?? null,
    }),
  );

  const parseOptions = buildParseOptions(portfolioId, body);
  let preview: BrokerImportPreview;
  if (
    body.broker.trim().toLowerCase() === "auto" &&
    !body.mapping &&
    detectBrokerParser(grid) === null
  ) {
    preview = {
      brokerId: "auto",
      brokerName: "Auto-detect",
      exportVersion: "unrecognized",
      verifiedOnRealSample: false,
      headerRowIndex: -1,
      needsMapping: true,
      events: [],
      entries: [],
      rejectedRows: [],
      missingIsins: [],
      intradayOrderConflicts: [],
      ambiguousTaxDays: [],
      controlCheck: {
        matched: false,
        tradeCount: 0,
        grossByCurrency: {},
        feeByCurrency: {},
        netCashByCurrency: {},
        rowMismatches: 0,
        declaredSummary: null,
        declaredMismatchMessage: "Could not detect broker format from headers",
      },
      skippedRowCount: 0,
      requiresConfirmation: { intradayOrder: false, taxDay: false },
    };
  } else {
    preview = previewBrokerImport(grid, body.broker, parseOptions);
  }

  const totalParsedAndRejected =
    preview.entries.length + preview.rejectedRows.length;
  if (totalParsedAndRejected > MAX_RECONCILE_ROWS) {
    throw new ValidationError(
      `Broker statement contains ${totalParsedAndRejected} rows, exceeding maximum of ${MAX_RECONCILE_ROWS} rows per import`,
      {
        code: "IMPORT_TOO_MANY_ROWS",
        details: { rows: totalParsedAndRejected, maxRows: MAX_RECONCILE_ROWS },
      },
    );
  }

  return {
    detectedFormat,
    previewDigest,
    preview,
    sampleRows,
    detectedColumns,
    suggestedDelimiter,
  };
}

function serializeInstrumentSpec(spec: InstrumentSpec) {
  return {
    isin: spec.isin ?? null,
    mic: spec.mic ?? null,
    symbol: spec.symbol,
    name: spec.name ?? spec.symbol,
    kind: spec.kind ?? "equity",
    currency: spec.currency,
    scale: spec.scale ?? 8,
  };
}

function assertCommitPreconditions(
  preview: BrokerImportPreview,
  body: BrokerImportCommitBodyDto,
): void {
  if (preview.needsMapping) {
    throw new ValidationError(
      "Statement headers could not be matched to the selected broker format; supply custom column mapping",
      { code: "UNRECOGNIZED_BROKER_HEADERS" },
    );
  }
  if (!preview.controlCheck.matched) {
    throw new ValidationError(
      preview.controlCheck.declaredMismatchMessage ??
        "Statement value reconciliation failed (quantity * price mismatch)",
      {
        code: "STATEMENT_VALUE_MISMATCH",
        details: {
          rowMismatches: preview.controlCheck.rowMismatches,
          rejectedRows: preview.rejectedRows,
        },
      },
    );
  }
  if (preview.rejectedRows.length > 0 && body.skipRejected !== true) {
    throw new ValidationError(
      `Statement contains ${preview.rejectedRows.length} rejected row(s); fix them or set skipRejected=true`,
      {
        code: "BROKER_IMPORT_HAS_REJECTED_ROWS",
        details: { rejectedRows: preview.rejectedRows },
      },
    );
  }
  if (preview.events.length === 0) {
    throw new ValidationError("Broker statement contains no importable trade events", {
      code: "EMPTY_BROKER_IMPORT",
    });
  }
  if (
    preview.intradayOrderConflicts.length > 0 &&
    body.confirmations?.intradayOrder !== true
  ) {
    throw new ValidationError(
      "Intraday buy/sell/split conflict detected without time order; explicit confirmation is required",
      {
        code: "CONFIRMATION_REQUIRED",
        details: {
          reason: "intraday_order_conflict",
          intradayOrderConflicts: preview.intradayOrderConflicts,
        },
      },
    );
  }
  if (
    preview.ambiguousTaxDays.length > 0 &&
    body.confirmations?.taxDay !== true
  ) {
    throw new ValidationError(
      "Ambiguous or missing settlement taxDay detected; explicit confirmation is required",
      {
        code: "CONFIRMATION_REQUIRED",
        details: {
          reason: "ambiguous_tax_day",
          ambiguousTaxDays: preview.ambiguousTaxDays,
        },
      },
    );
  }
}

async function prepareBrokerCommit(
  runScoped: ScopedRunner,
  portfolioId: Id,
  body: BrokerImportCommitBodyDto,
  fxOptions: FixOptions = {},
): Promise<PreparedBrokerCommit> {
  // 1. Validate caller role, module, and portfolio existence BEFORE decoding base64 or spawning worker
  const preMeta = await runScoped(async (rtx) => {
    await assertWriterRole(rtx);
    await assertInvestmentsModuleEnabled(rtx);
    const portfolio = await getPortfolio(rtx, portfolioId);
    if (portfolio.archivedAt !== null) {
      throw new ConflictError(
        "Cannot import trades into an archived portfolio",
        { code: "PORTFOLIO_ARCHIVED" },
      );
    }
    if (portfolio.taxWrapper === "oki") {
      const okiMap = await loadOkiAccountsByPortfolioIds(rtx, [portfolio.id]);
      if (!okiMap.has(portfolio.id)) {
        throw new ConflictError(
          "OKI portfolio is missing its bound OKI account configuration",
          { code: "OKI_ACCOUNT_MISSING" },
        );
      }
    }

    if (body.postCashMovement !== true) {
      return null;
    }
    if (!portfolio.settlementAccountId) {
      throw new ValidationError(
        "Portfolio must have a linked settlement account to post trade cash movements",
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
      [portfolio.settlementAccountId],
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
        "Cannot post trade cash onto an archived settlement account",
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

    return {
      settlementCurrency: normalizeCurrency(acc.currency),
      baseCurrency: normalizeCurrency(ws?.base_currency ?? "PLN"),
      country: ws?.country ?? "PL",
      portfolioCurrency: portfolio.currency,
    };
  });

  // 2. Parse CSV/XLSX strictly outside DB transactions
  const parsed = await parseUploadedBrokerGrid(portfolioId, body);
  if (
    body.previewDigest !== undefined &&
    body.previewDigest !== parsed.previewDigest
  ) {
    throw new ConflictError(
      "Preview digest mismatch: statement or import options changed since preview",
      { code: "PREVIEW_DIGEST_MISMATCH" },
    );
  }
  assertCommitPreconditions(parsed.preview, body);

  // 3. Pre-fetch FX quotes strictly outside DB transactions when posting cash movements
  const fxQuotesByKey = new Map<string, Quote>();
  if (body.postCashMovement === true && preMeta !== null) {
    const shortScopedDb: MoneyTx = {
      query: (sql, params) =>
        runScoped((rtx) => rtx.client.query(sql, params as unknown[])),
    };
    const durableGapRecorder: MarketGapRecorder = async (gap) => {
      await runScoped((gtx) => enqueueMarketGap(gtx, gap));
    };

    const neededDays = new Set<Day>();
    for (const ev of parsed.preview.events) {
      const cashDelta = computeTradeCashDeltaMinor({
        kind: ev.kind,
        gross: ev.gross ?? null,
        fee: ev.fee ?? null,
      });
      if (cashDelta === 0n) continue;

      if (
        ev.gross &&
        ev.fee &&
        ev.fee.minor > 0n &&
        ev.gross.currency !== ev.fee.currency
      ) {
        throw new ValidationError(
          `Fee currency (${ev.fee.currency}) must match gross currency (${ev.gross.currency}) when posting cash movements`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      const tradeCcy = normalizeCurrency(
        ev.gross?.currency ?? ev.fee?.currency ?? preMeta.portfolioCurrency,
      );
      if (tradeCcy !== preMeta.settlementCurrency) {
        throw new ValidationError(
          `Trade currency (${tradeCcy}) does not match settlement account currency (${preMeta.settlementCurrency})`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      neededDays.add(assertIsoDay(ev.taxDay));
    }

    for (const day of [...neededDays].sort()) {
      const quoteKey = `${preMeta.settlementCurrency}:${day}`;
      if (preMeta.settlementCurrency === preMeta.baseCurrency) {
        fxQuotesByKey.set(quoteKey, {
          instrument: `${preMeta.settlementCurrency}/${preMeta.baseCurrency}`,
          currency: preMeta.baseCurrency,
          value: { n: 1n, d: 1n },
          at: `${day}T00:00:00.000Z`,
          source: IDENTITY_FX_SOURCE,
          basis: "fixing",
        });
      } else {
        const q = await fix(
          day,
          preMeta.settlementCurrency as SupportedCurrency,
          preMeta.baseCurrency as SupportedCurrency,
          "ledger",
          {
            country: preMeta.country,
            ...fxOptions,
            db: fxOptions.db ?? shortScopedDb,
            gapRecorder: fxOptions.gapRecorder ?? durableGapRecorder,
          },
        );
        fxQuotesByKey.set(quoteKey, q);
      }
    }
  }

  return { parsed, fxQuotesByKey };
}

export function registerBrokerImportRoutes(
  app: FastifyInstance,
  options: RegisterBrokerImportRoutesOptions = {},
): void {
  const auditCfg = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route(app, {
    method: "GET",
    path: "/broker-import/parsers",
    scope: "read:transactions",
    moduleKey: "investments_net_worth",
    summary:
      "List registered broker statement parsers (country packs + generic CSV) and their real-sample verification metadata",
    tags: ["investments"],
    responseSchema: ListBrokerParsersResponseSchema,
    handler: async ({ withScope: runScoped }): Promise<{
      statusCode: 200;
      body: ListBrokerParsersResponseDto;
    }> => {
      await runScoped(assertInvestmentsModuleEnabled);
      return {
        statusCode: 200,
        body: {
          parsers: listBrokerParsers().map(toBrokerParserInfoDto),
        },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/portfolios/:id/broker-import/preview",
    scope: "write:transactions",
    moduleKey: "investments_net_worth",
    idempotent: false,
    bodyLimit: PREVIEW_JSON_BODY_LIMIT_BYTES,
    summary:
      "Parse a broker CSV/XLSX statement inside an isolated worker and preview normalized trades, rejected rows, missing ISINs, intraday conflicts, ambiguous taxDays, and control checksums",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    bodySchema: BrokerImportPreviewBodySchema,
    responseSchema: BrokerImportPreviewResponseSchema,
    handler: async ({ params, body, withScope: runScoped }) => {
      // 1. Validate writer RBAC, module gate, and portfolio visibility BEFORE spawning isolated grid worker
      await runScoped(async (rtx) => {
        await assertWriterRole(rtx);
        await assertInvestmentsModuleEnabled(rtx);
        const portfolio = await getPortfolio(rtx, params.id);
        if (portfolio.archivedAt !== null) {
          throw new ConflictError(
            "Cannot preview broker import on an archived portfolio",
            { code: "PORTFOLIO_ARCHIVED" },
          );
        }
        // Broker statement import into OKI verifies bound OKI account and never auto-classifies
        // instruments (ETFs/equities/bonds remain 'unclassified' until confirmed with art. 26 evidence).
        if (portfolio.taxWrapper === "oki") {
          const okiMap = await loadOkiAccountsByPortfolioIds(rtx, [portfolio.id]);
          if (!okiMap.has(portfolio.id)) {
            throw new ConflictError(
              "OKI portfolio is missing its bound OKI account configuration",
              { code: "OKI_ACCOUNT_MISSING" },
            );
          }
        }
      });

      // 2. Parse outside DB transactions
      const parsed = await parseUploadedBrokerGrid(params.id, body);
      const { preview } = parsed;

      // 3. Read-only duplicate detection against existing active externalIds on this portfolio
      const externalIds = preview.events
        .map((ev) => ev.externalId)
        .filter((eid): eid is string => typeof eid === "string" && eid.length > 0);

      const existingMap = await runScoped(async (rtx) => {
        await assertInvestmentsModuleEnabled(rtx);
        await getPortfolio(rtx, params.id);
        const map = new Map<string, string>();
        if (externalIds.length === 0) return map;
        const res = await rtx.client.query<{ id: string; external_id: string }>(
          `SELECT id, external_id
           FROM public.trades
           WHERE portfolio_id = $1::uuid
             AND external_id = ANY($2::text[])
             AND status = 'active'`,
          [params.id, externalIds],
        );
        for (const row of res.rows) {
          map.set(row.external_id, row.id);
        }
        return map;
      });

      const seenInPreview = new Set<string>();
      const eventsDto = preview.entries.map((entry) => {
        const t = entry.trade;
        const eid = t.externalId ?? null;
        const existingId = eid ? (existingMap.get(eid) ?? null) : null;
        const duplicateInFile = eid !== null && seenInPreview.has(eid);
        if (eid !== null) seenInPreview.add(eid);

        return {
          rowIndex: entry.rowIndex,
          gridRowIndex: entry.gridRowIndex,
          kind: t.kind,
          occurredAt: t.occurredAt,
          sequence: t.sequence ?? 0,
          taxDay: t.taxDay,
          hasExplicitTime: entry.hasExplicitTime,
          hasExplicitTaxDay: entry.hasExplicitTaxDay,
          instrument:
            t.instrument && typeof t.instrument === "object"
              ? serializeInstrumentSpec(t.instrument)
              : null,
          quantity: t.quantity
            ? {
                atoms: t.quantity.atoms.toString(10),
                scale: t.quantity.scale,
              }
            : null,
          gross: t.gross
            ? {
                minor: t.gross.minor.toString(10),
                currency: t.gross.currency,
              }
            : null,
          fee: t.fee
            ? {
                minor: t.fee.minor.toString(10),
                currency: t.fee.currency,
              }
            : null,
          splitRatio: t.splitRatio
            ? {
                n: t.splitRatio.n.toString(10),
                d: t.splitRatio.d.toString(10),
              }
            : null,
          externalId: eid,
          alreadyImported: existingId !== null || duplicateInFile,
          existingTradeId: existingId,
        };
      });

      const duplicateCount = eventsDto.filter((e) => e.alreadyImported).length;
      const newCount = eventsDto.length - duplicateCount;

      const bodyDto: BrokerImportPreviewResponseDto = {
        portfolioId: params.id,
        brokerId: preview.brokerId,
        brokerName: preview.brokerName,
        exportVersion: preview.exportVersion,
        verifiedOnRealSample: preview.verifiedOnRealSample,
        detectedFormat: parsed.detectedFormat,
        previewDigest: parsed.previewDigest,
        needsMapping: preview.needsMapping,
        sampleRows: parsed.sampleRows,
        detectedColumns: parsed.detectedColumns,
        suggestedDelimiter: parsed.suggestedDelimiter,
        events: eventsDto,
        rejectedRows: preview.rejectedRows.map((rr) => ({
          rowIndex: rr.rowIndex,
          gridRowIndex: rr.gridRowIndex,
          code: rr.code,
          message: maskCardSecretsInImportedText(rr.message).slice(0, 512),
          rawRow: rr.rawRow.map((cell) =>
            maskCardSecretsInImportedText(cell).slice(0, 512),
          ),
        })),
        missingIsins: preview.missingIsins.map((mi) => ({
          rowIndex: mi.rowIndex,
          gridRowIndex: mi.gridRowIndex,
          symbol: mi.symbol,
          name: mi.name,
          kind: mi.kind,
          currency: mi.currency,
        })),
        intradayOrderConflicts: preview.intradayOrderConflicts.map((ic) => ({
          day: ic.day,
          instrumentKey: ic.instrumentKey,
          symbol: ic.symbol,
          isin: ic.isin,
          reason: ic.reason,
          hasMixedDirections: ic.hasMixedDirections,
          rowIndices: [...ic.rowIndices],
          suggestedSequences: { ...ic.suggestedSequences },
        })),
        ambiguousTaxDays: preview.ambiguousTaxDays.map((at) => ({
          rowIndex: at.rowIndex,
          gridRowIndex: at.gridRowIndex,
          symbol: at.symbol,
          kind: at.kind,
          occurredDay: at.occurredDay,
          inferredTaxDay: at.inferredTaxDay,
          reason: at.reason,
        })),
        controlCheck: {
          matched: preview.controlCheck.matched,
          tradeCount: preview.controlCheck.tradeCount,
          grossByCurrency: { ...preview.controlCheck.grossByCurrency },
          feeByCurrency: { ...preview.controlCheck.feeByCurrency },
          netCashByCurrency: { ...preview.controlCheck.netCashByCurrency },
          rowMismatches: preview.controlCheck.rowMismatches,
          declaredMismatchMessage:
            preview.controlCheck.declaredMismatchMessage,
        },
        summary: {
          totalRows: preview.entries.length + preview.rejectedRows.length,
          parsedCount: eventsDto.length,
          newCount,
          duplicateCount,
          rejectedCount: preview.rejectedRows.length,
          missingIsinCount: preview.missingIsins.length,
          intradayConflictCount: preview.intradayOrderConflicts.length,
          ambiguousTaxDayCount: preview.ambiguousTaxDays.length,
        },
        requiresConfirmation: {
          intradayOrder: preview.requiresConfirmation.intradayOrder,
          taxDay: preview.requiresConfirmation.taxDay,
        },
      };

      return { statusCode: 200, body: bodyDto };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/portfolios/:id/broker-import/commit",
    scope: "write:transactions",
    moduleKey: "investments_net_worth",
    idempotent: true,
    bodyLimit: PREVIEW_JSON_BODY_LIMIT_BYTES,
    summary:
      "Atomically commit verified broker statement events to a single portfolio with confirmation gates and per-portfolio externalId/occurrence-hash idempotency",
    tags: ["investments"],
    paramsSchema: PortfolioIdParamsSchema,
    bodySchema: BrokerImportCommitBodySchema,
    responseSchema: BrokerImportCommitResponseSchema,
    prepare: ({ params, body, withScope: runScoped }) =>
      prepareBrokerCommit(runScoped, params.id, body, options.fxOptions),
    handler: async ({ request, params, body, prepared, tx }) => {
      const caller = await assertWriterRole(tx!);
      await assertInvestmentsModuleEnabled(tx!);

      const portfolio = await getPortfolio(tx!, params.id);
      if (portfolio.archivedAt !== null) {
        throw new ConflictError(
          "Cannot import trades into an archived portfolio",
          { code: "PORTFOLIO_ARCHIVED" },
        );
      }

      // Lock parent portfolio row before inspecting externalIds and writing trades
      await tx!.client.query(
        `SELECT id FROM public.portfolios WHERE id = $1::uuid FOR UPDATE`,
        [portfolio.id],
      );

      const { parsed, fxQuotesByKey } = prepared;
      const { preview } = parsed;
      assertCommitPreconditions(preview, body);

      const externalIds = preview.events
        .map((ev) => ev.externalId)
        .filter((eid): eid is string => typeof eid === "string" && eid.length > 0);

      const preExistingByExternalId = new Map<string, string>();
      if (externalIds.length > 0) {
        const res = await tx!.client.query<{ id: string; external_id: string }>(
          `SELECT id, external_id
           FROM public.trades
           WHERE portfolio_id = $1::uuid
             AND external_id = ANY($2::text[])
             AND status = 'active'`,
          [portfolio.id, externalIds],
        );
        for (const row of res.rows) {
          preExistingByExternalId.set(row.external_id, row.id);
        }
      }

      const insertedIds: Id[] = [];
      const duplicateIds: Id[] = [];
      const seenBatchIds = new Set<string>();
      const trades: TradeDto[] = [];

      const orderedEvents = preview.events
        .map((ev, originalIndex) => ({
          ev,
          originalIndex,
          occurredMs: Date.parse(ev.occurredAt),
          seq: ev.sequence ?? 0,
        }))
        .sort((a, b) => {
          if (a.occurredMs !== b.occurredMs) {
            return a.occurredMs - b.occurredMs;
          }
          if (a.seq !== b.seq) {
            return a.seq - b.seq;
          }
          return a.originalIndex - b.originalIndex;
        });

      // Sequential chronological writes strictly on single ScopeClient tx (zero Promise.all on tx!)
      for (const { ev: baseEvent } of orderedEvents) {
        const eid = baseEvent.externalId ?? null;
        const wasExisting =
          eid !== null &&
          (preExistingByExternalId.has(eid) || seenBatchIds.has(eid));

        let fxQuote: Quote | undefined;
        if (body.postCashMovement === true) {
          const tradeCcy =
            baseEvent.gross?.currency ??
            baseEvent.fee?.currency ??
            portfolio.currency;
          fxQuote = fxQuotesByKey.get(`${tradeCcy}:${baseEvent.taxDay}`);
        }

        const eventToRecord: Trade = {
          ...baseEvent,
          portfolioId: portfolio.id,
          ...(body.postCashMovement === true
            ? {
                postCashMovement: true,
                ...(fxQuote !== undefined ? { fxQuote } : {}),
              }
            : {}),
        };

        const tradeId = await record(tx!, eventToRecord, {
          requireModuleEnabled: true,
        });
        if (wasExisting) {
          duplicateIds.push(tradeId);
        } else {
          insertedIds.push(tradeId);
          if (eid !== null) {
            seenBatchIds.add(eid);
          }
        }
        const loadedTrade = await getTrade(tx!, tradeId);
        trades.push(mapTradeDto(loadedTrade));
      }

      schedulePortfolioAudit(
        tx!,
        { ...auditCfg, ...getRequestAuditMeta(request) },
        {
          actor: caller.userId,
          action: AUDIT_ACTIONS.BROKER_IMPORT_COMMIT,
          result: "success",
          scope: scopeFromPortfolio(portfolio),
        },
      );

      const responseDto: BrokerImportCommitResponseDto = {
        portfolioId: portfolio.id,
        brokerId: preview.brokerId,
        previewDigest: parsed.previewDigest,
        insertedIds,
        insertedCount: insertedIds.length,
        duplicateIds,
        duplicateCount: duplicateIds.length,
        rejectedCount: preview.rejectedRows.length,
        trades,
      };

      return { statusCode: 200, body: responseDto };
    },
  });
}
