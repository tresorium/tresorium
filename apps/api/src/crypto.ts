import {
  type CreateManualCryptoPositionBodyDto,
  CreateManualCryptoPositionBodySchema,
  type CryptoAddressDto,
  type CryptoAddressIdParamsDto,
  CryptoAddressIdParamsSchema,
  type CryptoAddressResponseDto,
  CryptoAddressResponseSchema,
  type CryptoAssetPriceSeriesDto,
  type CryptoAssetReconciliationDto,
  type CryptoBalanceObservationDto,
  type CryptoManualPositionDto,
  type CryptoManualPositionResponseDto,
  CryptoManualPositionResponseSchema,
  type CryptoOverviewResponseDto,
  CryptoOverviewResponseSchema,
  type ExchangeCsvTradeSummaryDto,
  type GetCryptoOverviewQueryDto,
  GetCryptoOverviewQuerySchema,
  type ImportExchangeCsvBodyDto,
  ImportExchangeCsvBodySchema,
  type ImportExchangeCsvResponseDto,
  ImportExchangeCsvResponseSchema,
  type ReconcileCryptoBodyDto,
  ReconcileCryptoBodySchema,
  type ReconcileCryptoResponseDto,
  ReconcileCryptoResponseSchema,
  type RefreshCryptoAddressBodyDto,
  RefreshCryptoAddressBodySchema,
  type RefreshCryptoAddressResponseDto,
  RefreshCryptoAddressResponseSchema,
  type RegisterCryptoAddressBodyDto,
  RegisterCryptoAddressBodySchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertNoCryptoSecretsInText,
  assertPublicCryptoAddress,
  ConflictError,
  CRYPTO_CHAIN_META,
  type CryptoAssetReconciliation,
  type CryptoChain,
  type CryptoManualChain,
  type CryptoManualHoldingInput,
  type CryptoObservedAddressInput,
  type CryptoReconciliationChoice,
  type CryptoReconciliationDecisionInput,
  type Ctx,
  type Day,
  DomainError,
  type Id,
  inferCryptoAssetDefaults,
  type Instant,
  isRole,
  MAX_RECONCILE_ROWS,
  NotFoundError,
  normalizeCryptoManualChain,
  normalizeCurrency,
  type ParsedExchangeCsvEntry,
  parseExchangeCsv,
  type PriceProvider,
  type Qty,
  type Quote,
  reconcileCryptoBalances,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  valueCryptoQtyAtQuote,
  type Visibility,
} from "@tresorium/core";
import { type ScopeDb, type Tx } from "@tresorium/db";
import { assertImportSize, readGrid } from "@tresorium/imports";
import {
  type CachedQuote,
  currentBalance,
  MarketEntitlementError,
  quotesWithMeta,
  sanitizeMarketErrorText,
  spotQuote,
  type WalletBalanceOptions,
  type WalletBalanceResult,
} from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { Dispatcher } from "undici";
import { resolveTargetScope } from "./accounts.js";
import { AUDIT_ACTIONS, type AuditDb } from "./audit.js";
import {
  decodeFileBase64,
  detectRawInputKind,
  sha256HexText,
} from "./imports.js";
import { resolveWorkspaceMarketProvider } from "./marketProviders.js";
import {
  assertWriterRole,
  getRequestAuditMeta,
  schedulePortfolioAudit,
} from "./portfolios.js";
import {
  mapCachedQuoteDto,
  type MarketProvidersMap,
  mergeQuoteSeriesByDay,
  readScopedByokCachedHistory,
  readScopedByokCachedSpot,
  readScopedManualCsvHistory,
  readScopedManualCsvSpot,
  readSharedCachedHistory,
  readSharedCachedSpot,
  selectPreferredSpotQuote,
} from "./quotes.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import type { KekKeyring } from "./vault.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export interface RegisterCryptoRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly keyring?: KekKeyring;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly walletOptions?: WalletBalanceOptions;
  readonly now?: () => Instant;
}

interface CryptoAddressDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly chain: CryptoChain;
  readonly address: string;
  readonly canonical_address: string;
  readonly label: string;
  readonly coingecko_id: string;
  readonly native_symbol: string;
  readonly disclosure_acknowledged_at: Date | string;
  readonly latest_atoms: string | null;
  readonly latest_scale: number | null;
  readonly latest_observed_at: Date | string | null;
  readonly latest_provider: string | null;
  readonly reconciliation_status:
    | "aligned"
    | "conflict"
    | "resolved"
    | "pending_observation";
  readonly reconciliation_choice: CryptoReconciliationChoice | null;
  readonly reconciled_at: Date | string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface CryptoObservationDbRow {
  readonly id: string;
  readonly address_id: string;
  readonly chain: CryptoChain;
  readonly coingecko_id: string;
  readonly observed_at: Date | string;
  readonly atoms: string;
  readonly scale: number;
  readonly provider: string;
  readonly created_at: Date | string;
}

interface CryptoManualPositionDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly source: "manual" | "exchange_csv";
  readonly trade_kind: "buy" | "sell" | "deposit" | "withdrawal" | "fee";
  readonly chain: CryptoManualChain;
  readonly coingecko_id: string;
  readonly symbol: string;
  readonly atoms: string;
  readonly scale: number;
  readonly cost_basis_minor: string | null;
  readonly cost_basis_currency: string | null;
  readonly fee_minor: string;
  readonly fee_currency: string | null;
  readonly acquired_at: Date | string;
  readonly tax_day: string;
  readonly external_id: string | null;
  readonly notes: string | null;
  readonly created_at: Date | string;
}

interface CryptoReconciliationDbRow {
  readonly scope_id: string;
  readonly visibility: Visibility;
  readonly chain: CryptoChain;
  readonly coingecko_id: string;
  readonly choice: CryptoReconciliationChoice;
  readonly manual_atoms: string;
  readonly observed_atoms: string;
  readonly delta_atoms: string;
  readonly scale: number;
  readonly reconciled_at: Date | string;
  readonly note: string | null;
}

function toIsoInstant(value: Date | string): Instant {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError("Invalid timestamp", { code: "INVALID_INSTANT" });
  }
  return parsed.toISOString();
}

function walletProviderName(chain: CryptoChain): string {
  if (chain === "bitcoin") return "esplora";
  if (chain === "solana") return "solana_rpc";
  return "evm_rpc";
}

function mapObservationDto(
  row: CryptoObservationDbRow,
): CryptoBalanceObservationDto {
  return {
    id: row.id,
    addressId: row.address_id,
    chain: row.chain,
    coingeckoId: row.coingecko_id,
    observedAt: toIsoInstant(row.observed_at),
    quantity: {
      atoms: String(row.atoms),
      scale: Number(row.scale),
    },
    provider: row.provider,
    createdAt: toIsoInstant(row.created_at),
  };
}

function mapAddressDto(params: {
  readonly row: CryptoAddressDbRow;
  readonly observations: readonly CryptoBalanceObservationDto[];
  readonly spotQuote?: Quote | null;
  readonly valuationCurrency?: SupportedCurrency;
  readonly computedReconciliation?: CryptoAssetReconciliation | null;
}): CryptoAddressDto {
  const { row } = params;
  const latestQuantity: Qty | null =
    row.latest_atoms !== null && row.latest_scale !== null
      ? {
          atoms: BigInt(row.latest_atoms),
          scale: Number(row.latest_scale),
        }
      : null;

  let valuation: { readonly minor: string; readonly currency: string } | null =
    null;
  if (latestQuantity && params.spotQuote && params.valuationCurrency) {
    const money = valueCryptoQtyAtQuote(
      latestQuantity,
      params.spotQuote.value,
      params.valuationCurrency,
    );
    valuation = {
      minor: money.minor.toString(10),
      currency: money.currency,
    };
  }

  const computed = params.computedReconciliation;
  const effectiveStatus =
    computed &&
    (computed.status === "aligned" ||
      computed.status === "conflict" ||
      computed.status === "resolved" ||
      computed.status === "pending_observation")
      ? computed.status
      : row.reconciliation_status;

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    chain: row.chain,
    address: row.address,
    label: row.label,
    coingeckoId: row.coingecko_id,
    nativeSymbol: row.native_symbol,
    disclosureAcknowledgedAt: toIsoInstant(row.disclosure_acknowledged_at),
    latestQuantity: latestQuantity
      ? {
          atoms: latestQuantity.atoms.toString(10),
          scale: latestQuantity.scale,
        }
      : null,
    latestObservedAt: row.latest_observed_at
      ? toIsoInstant(row.latest_observed_at)
      : null,
    latestProvider: row.latest_provider,
    reconciliationStatus: effectiveStatus,
    reconciliationChoice: computed?.choice ?? row.reconciliation_choice ?? null,
    reconciledAt:
      computed?.reconciledAt ??
      (row.reconciled_at ? toIsoInstant(row.reconciled_at) : null),
    archivedAt: row.archived_at ? toIsoInstant(row.archived_at) : null,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: String(row.revision),
    valuation,
    observations: [...params.observations],
  };
}

function mapManualPositionDto(params: {
  readonly row: CryptoManualPositionDbRow;
  readonly spotQuote?: Quote | null;
  readonly valuationCurrency?: SupportedCurrency;
}): CryptoManualPositionDto {
  const { row } = params;
  const qty: Qty = {
    atoms: BigInt(row.atoms),
    scale: Number(row.scale),
  };

  let valuation: { readonly minor: string; readonly currency: string } | null =
    null;
  if (
    params.spotQuote &&
    params.valuationCurrency &&
    (row.trade_kind === "buy" || row.trade_kind === "deposit")
  ) {
    const money = valueCryptoQtyAtQuote(
      qty,
      params.spotQuote.value,
      params.valuationCurrency,
    );
    valuation = {
      minor: money.minor.toString(10),
      currency: money.currency,
    };
  }

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    source: row.source,
    tradeKind: row.trade_kind,
    chain: row.chain,
    coingeckoId: row.coingecko_id,
    symbol: row.symbol,
    quantity: {
      atoms: qty.atoms.toString(10),
      scale: qty.scale,
    },
    costBasis:
      row.cost_basis_minor !== null && row.cost_basis_currency !== null
        ? {
            minor: String(row.cost_basis_minor),
            currency: row.cost_basis_currency,
          }
        : null,
    fee:
      row.fee_currency !== null
        ? {
            minor: String(row.fee_minor),
            currency: row.fee_currency,
          }
        : null,
    acquiredAt: toIsoInstant(row.acquired_at),
    taxDay: assertIsoDay(String(row.tax_day).slice(0, 10)),
    externalId: row.external_id,
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    valuation,
  };
}

function mapReconciliationDto(
  rec: CryptoAssetReconciliation,
  visibilityByScopeId: ReadonlyMap<Id, Visibility>,
): CryptoAssetReconciliationDto {
  return {
    scopeId: rec.scopeId,
    visibility: visibilityByScopeId.get(rec.scopeId) ?? "shared",
    chain: rec.chain,
    coingeckoId: rec.coingeckoId,
    symbol: rec.symbol,
    scale: rec.scale,
    manualAtoms: rec.manualAtoms.toString(10),
    observedAtoms:
      rec.observedAtoms !== null ? rec.observedAtoms.toString(10) : null,
    deltaAtoms: rec.deltaAtoms.toString(10),
    status: rec.status,
    requiresReconciliation: rec.requiresReconciliation,
    choice: rec.choice,
    reconciledAt: rec.reconciledAt,
    note: rec.note,
    latestObservedAt: rec.latestObservedAt,
    observedAddressCount: rec.observedAddressCount,
    manualPositionCount: rec.manualPositionCount,
  };
}

async function fetchCryptoAssetPriceSeries(params: {
  readonly ctx: Ctx;
  readonly scope: Scope;
  readonly coingeckoId: string;
  readonly currency: SupportedCurrency;
  readonly from: Day;
  readonly to: Day;
  readonly viewActive: boolean;
  readonly forceCacheOnly: boolean;
  readonly options: RegisterCryptoRoutesOptions;
  readonly runScoped: ScopedRunner;
  readonly now: () => Instant;
}): Promise<CryptoAssetPriceSeriesDto> {
  const canonicalInstrument = `crypto:${params.coingeckoId}`;
  const resolved = await resolveWorkspaceMarketProvider({
    kind: "crypto",
    runScoped: params.runScoped,
    ctx: params.ctx,
    quoteScope: params.scope,
    keyring: params.options.keyring,
    injectedProviders: params.options.quoteProviders,
    dispatcher: params.options.marketDispatcher,
    now: params.now,
  });
  const provider = resolved.provider;
  const meta = provider as unknown as {
    source?: string;
    licenseTier?: string;
  };
  const expectedSource = meta.source?.trim() || "coingecko";
  const expectedLicenseTier = resolved.byok
    ? (resolved.byok.licenseTier ?? "byok")
    : (meta.licenseTier?.trim() || "public");

  if (!params.viewActive || params.forceCacheOnly) {
    let cachedProviderSpot: CachedQuote | null = null;
    let cachedProviderHistory: CachedQuote[] = [];

    if (resolved.byok) {
      cachedProviderSpot = await readScopedByokCachedSpot(params.runScoped, {
        scopeId: params.scope.scope_id,
        keyFingerprint: resolved.byok.keyFingerprint,
        source: expectedSource,
        licenseTier: expectedLicenseTier,
        instrument: canonicalInstrument,
        mic: "CRYPTO",
        currency: params.currency,
        basis: "raw",
      });
      cachedProviderHistory = await readScopedByokCachedHistory(
        params.runScoped,
        {
          scopeId: params.scope.scope_id,
          keyFingerprint: resolved.byok.keyFingerprint,
          source: expectedSource,
          licenseTier: expectedLicenseTier,
          instrument: canonicalInstrument,
          mic: "CRYPTO",
          currency: params.currency,
          basis: "raw",
          from: params.from,
          to: params.to,
        },
      );
    } else {
      const sharedSpot = await readSharedCachedSpot(params.options.scopePool, {
        source: expectedSource,
        licenseTier: expectedLicenseTier,
        instrument: canonicalInstrument,
        mic: "CRYPTO",
        currency: params.currency,
        basis: "raw",
      });
      const sharedHistory = await readSharedCachedHistory(
        params.options.scopePool,
        {
          source: expectedSource,
          licenseTier: expectedLicenseTier,
          instrument: canonicalInstrument,
          mic: "CRYPTO",
          currency: params.currency,
          basis: "raw",
          from: params.from,
          to: params.to,
        },
      );
      const scopedByokSpot = await readScopedByokCachedSpot(params.runScoped, {
        scopeId: params.scope.scope_id,
        source: expectedSource,
        instrument: canonicalInstrument,
        mic: "CRYPTO",
        currency: params.currency,
        basis: "raw",
      });
      const scopedByokHist = await readScopedByokCachedHistory(
        params.runScoped,
        {
          scopeId: params.scope.scope_id,
          source: expectedSource,
          instrument: canonicalInstrument,
          mic: "CRYPTO",
          currency: params.currency,
          basis: "raw",
          from: params.from,
          to: params.to,
        },
      );
      cachedProviderSpot = selectPreferredSpotQuote(sharedSpot, scopedByokSpot);
      cachedProviderHistory = mergeQuoteSeriesByDay(
        sharedHistory,
        scopedByokHist,
      );
    }

    const manualSpot = await readScopedManualCsvSpot(params.runScoped, {
      instrument: canonicalInstrument,
      mic: "CRYPTO",
      currency: params.currency,
      basis: "raw",
      scopeId: params.scope.scope_id,
    });
    const manualHistory = await readScopedManualCsvHistory(params.runScoped, {
      instrument: canonicalInstrument,
      mic: "CRYPTO",
      currency: params.currency,
      basis: "raw",
      from: params.from,
      to: params.to,
      scopeId: params.scope.scope_id,
    });

    const mergedSpot = selectPreferredSpotQuote(cachedProviderSpot, manualSpot);
    const mergedHistory = mergeQuoteSeriesByDay(
      cachedProviderHistory,
      manualHistory,
    );

    return {
      coingeckoId: params.coingeckoId,
      canonicalInstrument,
      visibility: params.scope.visibility,
      currency: params.currency,
      spotQuote: mergedSpot ? mapCachedQuoteDto(mergedSpot) : null,
      spotStale: mergedSpot === null,
      entitlementMissing: false,
      entitlementError: null,
      history: mergedHistory.map(mapCachedQuoteDto),
      fromCache: true,
      refreshSkipped: true,
    };
  }

  let providerSpot: CachedQuote | null = null;
  let spotStale = true;
  let entitlementMissing = false;
  let entitlementError: string | null = null;
  let fromCache = false;

  try {
    const spotRes = await spotQuote(
      provider,
      canonicalInstrument,
      params.currency,
      {
        ...(resolved.byok
          ? { byok: resolved.byok }
          : {
              ...(params.options.scopePool
                ? { db: params.options.scopePool }
                : {}),
              writerDb: params.options.workerPool ?? null,
            }),
        mic: "CRYPTO",
        basis: "raw",
        source: expectedSource,
        licenseTier: expectedLicenseTier,
        onEntitlementDenied: "return",
        allowStaleOnError: true,
        now: params.now,
      },
    );
    providerSpot = spotRes.quote;
    spotStale = spotRes.stale;
    entitlementMissing = spotRes.entitlementMissing;
    entitlementError = spotRes.entitlementError;
    fromCache = spotRes.fromCache;
  } catch (err) {
    if (err instanceof MarketEntitlementError) {
      entitlementMissing = true;
      entitlementError = sanitizeMarketErrorText(err);
    } else if (err instanceof DomainError) {
      entitlementError = sanitizeMarketErrorText(err);
    } else {
      entitlementError = "Spot price unavailable";
    }
  }

  const manualSpot = await readScopedManualCsvSpot(params.runScoped, {
    instrument: canonicalInstrument,
    mic: "CRYPTO",
    currency: params.currency,
    basis: "raw",
    scopeId: params.scope.scope_id,
  });
  const winningSpot = selectPreferredSpotQuote(providerSpot, manualSpot);
  if (winningSpot && manualSpot && winningSpot === manualSpot) {
    spotStale = false;
    fromCache = true;
  }

  let providerHistory: CachedQuote[] = [];
  try {
    const histRes = await quotesWithMeta(
      provider,
      canonicalInstrument,
      params.currency,
      params.from,
      params.to,
      {
        ...(resolved.byok
          ? { byok: resolved.byok }
          : {
              ...(params.options.scopePool
                ? { db: params.options.scopePool }
                : {}),
              writerDb: params.options.workerPool ?? null,
            }),
        mic: "CRYPTO",
        basis: "raw",
        source: expectedSource,
        licenseTier: expectedLicenseTier,
        onEntitlementDenied: "return",
        now: params.now,
      },
    );
    providerHistory = [...histRes.quotes];
    if (histRes.entitlementMissing) {
      entitlementMissing = true;
      entitlementError = entitlementError ?? histRes.entitlementError;
    }
  } catch {
    // Graceful fallback to manual EOD history when external provider unavailable
  }

  const manualHist = await readScopedManualCsvHistory(params.runScoped, {
    instrument: canonicalInstrument,
    mic: "CRYPTO",
    currency: params.currency,
    basis: "raw",
    from: params.from,
    to: params.to,
    scopeId: params.scope.scope_id,
  });
  const mergedHistory = mergeQuoteSeriesByDay(providerHistory, manualHist);

  return {
    coingeckoId: params.coingeckoId,
    canonicalInstrument,
    visibility: params.scope.visibility,
    currency: params.currency,
    spotQuote: winningSpot ? mapCachedQuoteDto(winningSpot) : null,
    spotStale,
    entitlementMissing,
    entitlementError,
    history: mergedHistory.map(mapCachedQuoteDto),
    fromCache,
    refreshSkipped: false,
  };
}

async function computeScopeAssetReconciliationsInTx(
  tx: Tx,
  scopeId: Id,
): Promise<readonly CryptoAssetReconciliation[]> {
  const addrRes = await tx.client.query<CryptoAddressDbRow>(
    `SELECT *
     FROM public.crypto_addresses
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND scope_id = $1::uuid
       AND archived_at IS NULL
     ORDER BY created_at ASC, id ASC`,
    [scopeId],
  );
  const manualRes = await tx.client.query<CryptoManualPositionDbRow>(
    `SELECT *
     FROM public.crypto_manual_positions
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND scope_id = $1::uuid
     ORDER BY acquired_at ASC, id ASC`,
    [scopeId],
  );
  const decRes = await tx.client.query<CryptoReconciliationDbRow>(
    `SELECT scope_id, visibility, chain, coingecko_id, choice,
            manual_atoms::text AS manual_atoms,
            observed_atoms::text AS observed_atoms,
            delta_atoms::text AS delta_atoms,
            scale, reconciled_at, note
     FROM public.crypto_reconciliations
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND scope_id = $1::uuid`,
    [scopeId],
  );

  const manualInputs: CryptoManualHoldingInput[] = manualRes.rows.map((r) => ({
    scopeId: r.scope_id,
    chain: r.chain,
    coingeckoId: r.coingecko_id,
    symbol: r.symbol,
    tradeKind: r.trade_kind,
    quantity: { atoms: BigInt(r.atoms), scale: Number(r.scale) },
  }));

  const observedInputs: CryptoObservedAddressInput[] = addrRes.rows.map((r) => ({
    id: r.id,
    scopeId: r.scope_id,
    chain: r.chain,
    coingeckoId: r.coingecko_id,
    symbol: r.native_symbol,
    latestQuantity:
      r.latest_atoms !== null && r.latest_scale !== null
        ? { atoms: BigInt(r.latest_atoms), scale: Number(r.latest_scale) }
        : null,
    latestObservedAt: r.latest_observed_at
      ? toIsoInstant(r.latest_observed_at)
      : null,
  }));

  const decisionInputs: CryptoReconciliationDecisionInput[] = decRes.rows.map(
    (r) => ({
      scopeId: r.scope_id,
      chain: r.chain,
      coingeckoId: r.coingecko_id,
      choice: r.choice,
      manualAtoms: BigInt(r.manual_atoms),
      observedAtoms: BigInt(r.observed_atoms),
      scale: Number(r.scale),
      reconciledAt: toIsoInstant(r.reconciled_at),
      note: r.note,
    }),
  );

  return reconcileCryptoBalances({
    manualPositions: manualInputs,
    observedAddresses: observedInputs,
    decisions: decisionInputs,
  });
}

async function syncAddressReconciliationStatusInTx(
  tx: Tx,
  scopeId: Id,
  chain: CryptoChain,
  coingeckoId: string,
  reconciliations: readonly CryptoAssetReconciliation[],
  nowIso: Instant,
): Promise<CryptoAssetReconciliation | null> {
  const match =
    reconciliations.find(
      (r) =>
        r.scopeId === scopeId &&
        r.chain === chain &&
        r.coingeckoId === coingeckoId,
    ) ?? null;
  if (!match) return null;

  const addrStatus =
    match.status === "manual_only" ? "pending_observation" : match.status;
  await tx.client.query(
    `UPDATE public.crypto_addresses
     SET reconciliation_status = $4::text,
         reconciliation_choice = $5::text,
         reconciled_at = $6::timestamptz,
         updated_at = $7::timestamptz,
         revision = revision + 1
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND scope_id = $1::uuid
       AND chain = $2::text
       AND coingecko_id = $3::text
       AND archived_at IS NULL`,
    [
      scopeId,
      chain,
      coingeckoId,
      addrStatus,
      match.choice,
      match.reconciledAt,
      nowIso,
    ],
  );
  return match;
}

export interface RecordWalletBalanceObservationResult {
  readonly address: CryptoAddressDto;
  readonly observation: CryptoBalanceObservationDto;
  readonly reconciliation: CryptoAssetReconciliationDto | null;
  readonly scope: Scope;
  readonly observedDay: Day;
}

/**
 * Persists an append-only native on-chain balance observation for a registered
 * watch-only crypto address, updates its latest snapshot fields, and recomputes
 * scope-level crypto balance reconciliation strictly inside the active DB tx.
 */
export async function recordWalletBalanceObservationInTx(
  tx: Tx,
  params: {
    readonly addressId: Id;
    readonly balance: WalletBalanceResult;
    readonly nowIso: Instant;
    readonly includeAllObservations?: boolean;
  },
): Promise<RecordWalletBalanceObservationResult> {
  const { addressId, balance, nowIso, includeAllObservations = true } = params;

  const addrRes = await tx.client.query<CryptoAddressDbRow>(
    `SELECT *
     FROM public.crypto_addresses
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND id = $1::uuid
     FOR UPDATE`,
    [addressId],
  );
  const row = addrRes.rows[0];
  if (!row) {
    throw new NotFoundError("Crypto address not found", {
      code: "NOT_FOUND",
    });
  }
  if (row.archived_at !== null) {
    throw new ConflictError("Cannot refresh an archived crypto address", {
      code: "CRYPTO_ADDRESS_ARCHIVED",
    });
  }

  const providerName = walletProviderName(row.chain);
  const obsRes = await tx.client.query<CryptoObservationDbRow>(
    `INSERT INTO public.crypto_balance_observations (
       workspace_id, scope_id, owner_user_id, visibility,
       address_id, chain, coingecko_id, observed_at,
       atoms, scale, provider
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::uuid, $6::text, $7::text, $8::timestamptz,
       $9::numeric(78,0), $10::smallint, $11::text
     )
     RETURNING id, address_id, chain, coingecko_id, observed_at,
               atoms::text AS atoms, scale, provider, created_at`,
    [
      row.workspace_id,
      row.scope_id,
      row.owner_user_id,
      row.visibility,
      row.id,
      row.chain,
      row.coingecko_id,
      balance.observedAt,
      balance.quantity.atoms.toString(10),
      balance.quantity.scale,
      providerName,
    ],
  );
  const observationDto = mapObservationDto(obsRes.rows[0]!);

  await tx.client.query(
    `UPDATE public.crypto_addresses
     SET latest_atoms = $2::numeric(78,0),
         latest_scale = $3::smallint,
         latest_observed_at = $4::timestamptz,
         latest_provider = $5::text,
         updated_at = $6::timestamptz,
         revision = revision + 1
     WHERE id = $1::uuid`,
    [
      row.id,
      balance.quantity.atoms.toString(10),
      balance.quantity.scale,
      balance.observedAt,
      providerName,
      nowIso,
    ],
  );

  const recs = await computeScopeAssetReconciliationsInTx(tx, row.scope_id);
  const matchedRec = await syncAddressReconciliationStatusInTx(
    tx,
    row.scope_id,
    row.chain,
    row.coingecko_id,
    recs,
    nowIso,
  );

  const updatedAddrRes = await tx.client.query<CryptoAddressDbRow>(
    `SELECT * FROM public.crypto_addresses WHERE id = $1::uuid`,
    [row.id],
  );
  const observations = includeAllObservations
    ? (
        await tx.client.query<CryptoObservationDbRow>(
          `SELECT id, address_id, chain, coingecko_id, observed_at,
                  atoms::text AS atoms, scale, provider, created_at
           FROM public.crypto_balance_observations
           WHERE address_id = $1::uuid
           ORDER BY observed_at DESC, created_at DESC, id DESC`,
          [row.id],
        )
      ).rows.map(mapObservationDto)
    : [observationDto];

  const scope: Scope = {
    workspace_id: row.workspace_id,
    scope_id: row.scope_id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
  const visMap = new Map<Id, Visibility>([[row.scope_id, row.visibility]]);

  return {
    address: mapAddressDto({
      row: updatedAddrRes.rows[0] ?? row,
      observations,
      computedReconciliation: matchedRec,
    }),
    observation: observationDto,
    reconciliation: matchedRec ? mapReconciliationDto(matchedRec, visMap) : null,
    scope,
    observedDay: assertIsoDay(toIsoInstant(balance.observedAt).slice(0, 10)),
  };
}

export interface CreateManualCryptoPositionOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
  readonly now?: () => Instant;
}

export async function createManualCryptoPosition(
  tx: Tx,
  ctx: Ctx,
  body: CreateManualCryptoPositionBodyDto,
  options: CreateManualCryptoPositionOptions = {},
): Promise<CryptoManualPositionDto> {
  await assertWriterRole(tx);
  if (body.notes) {
    assertNoCryptoSecretsInText(body.notes, "notes", "prose");
    assertNoCardSecretsInText(body.notes, "notes");
  }
  const visibility = body.visibility ?? "shared";
  const scope = await resolveTargetScope(tx, ctx, visibility);

  const assetMeta = inferCryptoAssetDefaults(
    body.symbol,
    normalizeCryptoManualChain(body.chain),
    body.coingeckoId,
  );
  const tradeKind = body.tradeKind ?? "buy";
  const atoms = BigInt(body.quantity.atoms);
  if (atoms < 0n || (tradeKind !== "fee" && atoms <= 0n)) {
    throw new ValidationError(
      "Quantity must be non-negative (strictly positive unless fee)",
      { code: "INVALID_QUANTITY" },
    );
  }
  const scale = Number(body.quantity.scale);
  if (!Number.isInteger(scale) || scale < 8 || scale > 18) {
    throw new ValidationError("Scale must be between 8 and 18", {
      code: "INVALID_SCALE",
    });
  }

  const acquiredAt = new Date(body.acquiredAt).toISOString();
  const taxDay = body.taxDay
    ? assertIsoDay(body.taxDay)
    : assertIsoDay(acquiredAt.slice(0, 10));

  const costBasisMinorBig = body.costBasis
    ? BigInt(body.costBasis.minor)
    : null;
  if (costBasisMinorBig !== null && costBasisMinorBig < 0n) {
    throw new ValidationError(
      "Cost basis minor amount must be non-negative",
      { code: "INVALID_AMOUNT" },
    );
  }
  const costBasisMinor =
    costBasisMinorBig !== null ? costBasisMinorBig.toString(10) : null;
  const costBasisCurrency = body.costBasis
    ? normalizeCurrency(body.costBasis.currency)
    : null;

  const feeMinorBig = body.fee ? BigInt(body.fee.minor) : 0n;
  if (feeMinorBig < 0n) {
    throw new ValidationError("Fee minor amount must be non-negative", {
      code: "INVALID_AMOUNT",
    });
  }
  const feeMinor = feeMinorBig.toString(10);
  const feeCurrency = body.fee
    ? normalizeCurrency(body.fee.currency)
    : null;

  const externalId = body.externalId?.trim() || null;
  if (externalId !== null) {
    const dupExtRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.crypto_manual_positions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND external_id = $3::text
       LIMIT 1`,
      [scope.workspace_id, scope.scope_id, externalId],
    );
    if (dupExtRes.rows[0]) {
      throw new ConflictError(
        "A crypto manual position with this externalId already exists in the active scope",
        { code: "DUPLICATE_EXTERNAL_ID" },
      );
    }
  }

  let inserted: CryptoManualPositionDbRow;
  try {
    const insRes = await tx.client.query<CryptoManualPositionDbRow>(
      `INSERT INTO public.crypto_manual_positions (
         workspace_id, scope_id, owner_user_id, visibility,
         source, trade_kind, chain, coingecko_id, symbol,
         atoms, scale,
         cost_basis_minor, cost_basis_currency,
         fee_minor, fee_currency,
         acquired_at, tax_day, external_id, notes
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         'manual', $5::text, $6::text, $7::text, $8::text,
         $9::numeric(78,0), $10::smallint,
         $11::bigint, $12::text,
         $13::bigint, $14::text,
         $15::timestamptz, $16::date, $17::text, $18::text
       )
       RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                 source, trade_kind, chain, coingecko_id, symbol,
                 atoms::text AS atoms, scale,
                 cost_basis_minor::text AS cost_basis_minor,
                 cost_basis_currency,
                 fee_minor::text AS fee_minor,
                 fee_currency,
                 acquired_at, tax_day::text AS tax_day,
                 external_id, notes, created_at`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        tradeKind,
        assetMeta.chain,
        assetMeta.coingeckoId,
        assetMeta.symbol,
        atoms.toString(10),
        scale,
        costBasisMinor,
        costBasisCurrency,
        feeMinor,
        feeCurrency,
        acquiredAt,
        taxDay,
        externalId,
        body.notes ?? null,
      ],
    );
    inserted = insRes.rows[0]!;
  } catch (err) {
    if ((err as { code?: string })?.code === "23505") {
      throw new ConflictError(
        "A crypto manual position with this externalId already exists in the active scope",
        { code: "DUPLICATE_EXTERNAL_ID" },
      );
    }
    throw err;
  }

  const nowFn = options.now ?? (() => new Date().toISOString());
  if (assetMeta.chain !== "other") {
    const recs = await computeScopeAssetReconciliationsInTx(
      tx,
      scope.scope_id,
    );
    await syncAddressReconciliationStatusInTx(
      tx,
      scope.scope_id,
      assetMeta.chain,
      assetMeta.coingeckoId,
      recs,
      nowFn(),
    );
  }

  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);
  schedulePortfolioAudit(
    tx,
    {
      ...(options.auditDb ? { auditDb: options.auditDb } : {}),
      auditEnabled,
      auditIp: options.auditIp ?? null,
      auditUserAgent: options.auditUserAgent ?? null,
    },
    {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.CRYPTO_MANUAL_POSITION_CREATE,
      result: "success",
      scope,
    },
  );

  return mapManualPositionDto({ row: inserted });
}

export function registerCryptoRoutes(
  app: FastifyInstance,
  options: RegisterCryptoRoutesOptions = {},
): void {
  const auditEnabled = options.auditEnabled ?? Boolean(options.auditDb);
  const now = options.now ?? (() => new Date().toISOString());

  registerV1Route<unknown, GetCryptoOverviewQueryDto, unknown, CryptoOverviewResponseDto>(
    app,
    {
      method: "GET",
      path: "/crypto/overview",
      scope: "read:accounts",
      moduleKey: "investments_net_worth",
      summary:
        "Fetch watch-only crypto public addresses, observation history, manual/exchange holdings, balance conflicts, and CoinGecko prices",
      tags: ["investments"],
      querySchema: GetCryptoOverviewQuerySchema,
      responseSchema: CryptoOverviewResponseSchema,
      handler: async ({ ctx, query, withScope: runScoped }) => {
        const view = parseViewParam(query.view ?? "all");
        const includeArchived = query.includeArchived === "true";
        const viewActive = query.viewActive !== "false";

        const todayDay = assertIsoDay(now().slice(0, 10));
        const toDay = query.to ? assertIsoDay(query.to) : todayDay;
        const fromDay = query.from
          ? assertIsoDay(query.from)
          : Temporal.PlainDate.from(toDay).subtract({ days: 30 }).toString();
        if (fromDay > toDay) {
          throw new ValidationError(
            `Invalid date range: from (${fromDay}) must be <= to (${toDay})`,
            { code: "INVALID_DATE_RANGE" },
          );
        }

        const dbSnapshot = await runScoped(async (tx) => {
          const scopeIds = await visibleScopes(tx, view);
          const wsRes = await tx.client.query<{ base_currency: string }>(
            `SELECT base_currency
             FROM public.workspaces
             WHERE id = app_rls.ctx_workspace_id()
             LIMIT 1`,
          );
          const roleRes = await tx.client.query<{ role: string }>(
            `SELECT app_rls.ctx_role() AS role`,
          );
          const roleRaw = roleRes.rows[0]?.role ?? ctx.role;
          const canWrite =
            isRole(roleRaw) && (roleRaw === "owner" || roleRaw === "member");
          const workspaceCurrency = normalizeCurrency(
            wsRes.rows[0]?.base_currency ?? "PLN",
          );

          const addrRes = await tx.client.query<CryptoAddressDbRow>(
            `SELECT *
             FROM public.crypto_addresses
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND scope_id = ANY($1::uuid[])
               ${includeArchived ? "" : "AND archived_at IS NULL"}
             ORDER BY created_at ASC, id ASC`,
            [scopeIds],
          );

          const obsRes = await tx.client.query<CryptoObservationDbRow>(
            `SELECT id, address_id, chain, coingecko_id, observed_at,
                    atoms::text AS atoms, scale, provider, created_at
             FROM public.crypto_balance_observations
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND scope_id = ANY($1::uuid[])
             ORDER BY observed_at DESC, created_at DESC, id DESC`,
            [scopeIds],
          );

          const manualRes = await tx.client.query<CryptoManualPositionDbRow>(
            `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                    source, trade_kind, chain, coingecko_id, symbol,
                    atoms::text AS atoms, scale,
                    cost_basis_minor::text AS cost_basis_minor,
                    cost_basis_currency,
                    fee_minor::text AS fee_minor,
                    fee_currency,
                    acquired_at, tax_day::text AS tax_day,
                    external_id, notes, created_at
             FROM public.crypto_manual_positions
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND scope_id = ANY($1::uuid[])
             ORDER BY acquired_at DESC, created_at DESC, id DESC`,
            [scopeIds],
          );

          const decRes = await tx.client.query<CryptoReconciliationDbRow>(
            `SELECT scope_id, visibility, chain, coingecko_id, choice,
                    manual_atoms::text AS manual_atoms,
                    observed_atoms::text AS observed_atoms,
                    delta_atoms::text AS delta_atoms,
                    scale, reconciled_at, note
             FROM public.crypto_reconciliations
             WHERE workspace_id = app_rls.ctx_workspace_id()
               AND scope_id = ANY($1::uuid[])`,
            [scopeIds],
          );

          const scopeRes = await tx.client.query<{
            id: string;
            workspace_id: string;
            owner_user_id: string;
            visibility: Visibility;
          }>(
            `SELECT id, workspace_id, owner_user_id, visibility
             FROM public.scopes
             WHERE workspace_id = app_rls.ctx_workspace_id()`,
          );

          return {
            canWrite,
            workspaceCurrency,
            addresses: addrRes.rows,
            observations: obsRes.rows,
            manualPositions: manualRes.rows,
            decisions: decRes.rows,
            scopes: scopeRes.rows,
          };
        });

        const forceCacheOnly = ctx.role === "viewer" || !dbSnapshot.canWrite;
        const effectiveViewActive = !forceCacheOnly && viewActive;

        const valuationCurrency = query.currency
          ? normalizeCurrency(query.currency)
          : dbSnapshot.workspaceCurrency;

        const visibilityByScopeId = new Map<Id, Visibility>();
        const scopeById = new Map<Id, Scope>();
        for (const s of dbSnapshot.scopes) {
          visibilityByScopeId.set(s.id, s.visibility);
          scopeById.set(s.id, {
            workspace_id: s.workspace_id,
            scope_id: s.id,
            owner_user_id: s.owner_user_id,
            visibility: s.visibility,
          });
        }

        const scopeCoinPairsMap = new Map<
          string,
          { readonly scope: Scope; readonly coingeckoId: string }
        >();
        for (const a of dbSnapshot.addresses) {
          const sc = scopeById.get(a.scope_id);
          if (!sc) continue;
          const pairKey = `${sc.scope_id}::${a.coingecko_id}`;
          if (!scopeCoinPairsMap.has(pairKey)) {
            scopeCoinPairsMap.set(pairKey, {
              scope: sc,
              coingeckoId: a.coingecko_id,
            });
          }
        }
        for (const m of dbSnapshot.manualPositions) {
          const sc = scopeById.get(m.scope_id);
          if (!sc) continue;
          const pairKey = `${sc.scope_id}::${m.coingecko_id}`;
          if (!scopeCoinPairsMap.has(pairKey)) {
            scopeCoinPairsMap.set(pairKey, {
              scope: sc,
              coingeckoId: m.coingecko_id,
            });
          }
        }
        const scopeCoinPairs = [...scopeCoinPairsMap.values()].sort(
          (a, b) =>
            a.coingeckoId.localeCompare(b.coingeckoId) ||
            a.scope.visibility.localeCompare(b.scope.visibility) ||
            a.scope.scope_id.localeCompare(b.scope.scope_id),
        );

        // Fetch CoinGecko spot + history strictly OUTSIDE any DB transaction, isolated per (scope_id, coingecko_id)
        const assetPrices: CryptoAssetPriceSeriesDto[] = [];
        const spotQuoteByScopeAndCoin = new Map<string, Quote>();
        for (const pair of scopeCoinPairs) {
          const series = await fetchCryptoAssetPriceSeries({
            ctx,
            scope: pair.scope,
            coingeckoId: pair.coingeckoId,
            currency: valuationCurrency,
            from: fromDay,
            to: toDay,
            viewActive: effectiveViewActive,
            forceCacheOnly,
            options,
            runScoped,
            now,
          });
          assetPrices.push(series);
          if (series.spotQuote) {
            spotQuoteByScopeAndCoin.set(
              `${pair.scope.scope_id}::${pair.coingeckoId}`,
              {
                instrument: series.spotQuote.instrument,
                currency: valuationCurrency,
                value: {
                  n: BigInt(series.spotQuote.value.n),
                  d: BigInt(series.spotQuote.value.d),
                },
                at: series.spotQuote.at,
                source: series.spotQuote.source,
                basis: series.spotQuote.basis,
              },
            );
          }
        }

        const obsByAddressId = new Map<string, CryptoBalanceObservationDto[]>();
        for (const obs of dbSnapshot.observations) {
          const arr = obsByAddressId.get(obs.address_id) ?? [];
          arr.push(mapObservationDto(obs));
          obsByAddressId.set(obs.address_id, arr);
        }

        const activeAddresses = dbSnapshot.addresses.filter(
          (a) => a.archived_at === null,
        );
        const reconciliations = reconcileCryptoBalances({
          manualPositions: dbSnapshot.manualPositions.map((m) => ({
            scopeId: m.scope_id,
            chain: m.chain,
            coingeckoId: m.coingecko_id,
            symbol: m.symbol,
            tradeKind: m.trade_kind,
            quantity: { atoms: BigInt(m.atoms), scale: Number(m.scale) },
          })),
          observedAddresses: activeAddresses.map((a) => ({
            id: a.id,
            scopeId: a.scope_id,
            chain: a.chain,
            coingeckoId: a.coingecko_id,
            symbol: a.native_symbol,
            latestQuantity:
              a.latest_atoms !== null && a.latest_scale !== null
                ? { atoms: BigInt(a.latest_atoms), scale: Number(a.latest_scale) }
                : null,
            latestObservedAt: a.latest_observed_at
              ? toIsoInstant(a.latest_observed_at)
              : null,
          })),
          decisions: dbSnapshot.decisions.map((d) => ({
            scopeId: d.scope_id,
            chain: d.chain,
            coingeckoId: d.coingecko_id,
            choice: d.choice,
            manualAtoms: BigInt(d.manual_atoms),
            observedAtoms: BigInt(d.observed_atoms),
            scale: Number(d.scale),
            reconciledAt: toIsoInstant(d.reconciled_at),
            note: d.note,
          })),
        });

        const reconciliationByKey = new Map<string, CryptoAssetReconciliation>();
        for (const r of reconciliations) {
          reconciliationByKey.set(`${r.scopeId}::${r.chain}::${r.coingeckoId}`, r);
        }

        return {
          statusCode: 200,
          body: {
            view,
            canWrite: dbSnapshot.canWrite,
            valuationCurrency,
            addresses: dbSnapshot.addresses.map((row) =>
              mapAddressDto({
                row,
                observations: obsByAddressId.get(row.id) ?? [],
                spotQuote:
                  spotQuoteByScopeAndCoin.get(
                    `${row.scope_id}::${row.coingecko_id}`,
                  ) ?? null,
                valuationCurrency,
                computedReconciliation:
                  row.archived_at === null
                    ? reconciliationByKey.get(
                        `${row.scope_id}::${row.chain}::${row.coingecko_id}`,
                      ) ?? null
                    : null,
              }),
            ),
            manualPositions: dbSnapshot.manualPositions.map((row) =>
              mapManualPositionDto({
                row,
                spotQuote:
                  spotQuoteByScopeAndCoin.get(
                    `${row.scope_id}::${row.coingecko_id}`,
                  ) ?? null,
                valuationCurrency,
              }),
            ),
            reconciliations: reconciliations.map((r) =>
              mapReconciliationDto(r, visibilityByScopeId),
            ),
            assetPrices,
          },
        };
      },
    },
  );

  interface PreparedAddressRegister {
    readonly validated: ReturnType<typeof assertPublicCryptoAddress>;
    readonly coingeckoId: string;
    readonly label: string;
    readonly visibility: Visibility;
    readonly initialBalance: WalletBalanceResult | null;
  }

  registerV1Route<
    unknown,
    unknown,
    RegisterCryptoAddressBodyDto,
    CryptoAddressResponseDto,
    PreparedAddressRegister
  >(app, {
    method: "POST",
    path: "/crypto/addresses",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Register a watch-only public crypto address after mandatory provider disclosure acknowledgment (strictly rejects private keys/seeds)",
    tags: ["investments"],
    bodySchema: RegisterCryptoAddressBodySchema,
    responseSchema: CryptoAddressResponseSchema,
    prepare: async ({ ctx, body, withScope: runScoped }) => {
      if (!body.acknowledgeProviderDisclosure) {
        throw new ValidationError(
          "Provider address disclosure acknowledgment is required before observing any public address",
          { code: "PROVIDER_DISCLOSURE_REQUIRED" },
        );
      }

      assertNoCryptoSecretsInText(body.label, "label", "prose");
      assertNoCardSecretsInText(body.label, "label");
      const validated = assertPublicCryptoAddress(body.chain, body.address);
      if (
        body.coingeckoId !== undefined &&
        body.coingeckoId !== validated.coingeckoId
      ) {
        throw new ValidationError(
          `CoinGecko id "${body.coingeckoId}" does not match native asset "${validated.coingeckoId}" for chain ${validated.chain}`,
          {
            code: "COINGECKO_ID_MISMATCH",
            details: {
              chain: validated.chain,
              expectedCoingeckoId: validated.coingeckoId,
            },
          },
        );
      }
      const visibility = body.visibility ?? "shared";
      const coingeckoId = validated.coingeckoId;

      // Verify writer permission and uniqueness BEFORE any external RPC call
      await runScoped(async (tx) => {
        await assertWriterRole(tx);
        const scope = await resolveTargetScope(tx, ctx, visibility);
        const dup = await tx.client.query<{ id: string }>(
          `SELECT id
           FROM public.crypto_addresses
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND chain = $3::text
             AND canonical_address = $4::text
             AND archived_at IS NULL
           LIMIT 1`,
          [
            scope.workspace_id,
            scope.scope_id,
            validated.chain,
            validated.canonicalAddress,
          ],
        );
        if (dup.rows[0]) {
          throw new ConflictError(
            "This public crypto address is already registered in the active scope",
            { code: "DUPLICATE_CRYPTO_ADDRESS" },
          );
        }
      });

      const initialBalance = body.fetchInitialBalance
        ? await currentBalance(
            validated.chain,
            validated.address,
            options.walletOptions,
          )
        : null;

      return {
        validated,
        coingeckoId,
        label: body.label.trim(),
        visibility,
        initialBalance,
      };
    },
    handler: async ({ request, ctx, prepared, tx }) => {
      await assertWriterRole(tx!);
      const scope = await resolveTargetScope(tx!, ctx, prepared.visibility);
      const nowIso = now();
      const { validated, coingeckoId, label, initialBalance } = prepared;
      const providerName = walletProviderName(validated.chain);

      const insRes = await tx!.client.query<CryptoAddressDbRow>(
        `INSERT INTO public.crypto_addresses (
           workspace_id, scope_id, owner_user_id, visibility,
           chain, address, canonical_address, label, coingecko_id, native_symbol,
           disclosure_acknowledged_at,
           latest_atoms, latest_scale, latest_observed_at, latest_provider,
           reconciliation_status, created_at, updated_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::text, $6::text, $7::text, $8::text, $9::text, $10::text,
           $11::timestamptz,
           $12::numeric(78,0), $13::smallint, $14::timestamptz, $15::text,
           'pending_observation', $11::timestamptz, $11::timestamptz
         )
         RETURNING *`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          validated.chain,
          validated.address,
          validated.canonicalAddress,
          label,
          coingeckoId,
          validated.nativeSymbol,
          nowIso,
          initialBalance ? initialBalance.quantity.atoms.toString(10) : null,
          initialBalance ? initialBalance.quantity.scale : null,
          initialBalance ? initialBalance.observedAt : null,
          initialBalance ? providerName : null,
        ],
      );
      const addrRow = insRes.rows[0]!;

      const observations: CryptoBalanceObservationDto[] = [];
      if (initialBalance) {
        const obsRes = await tx!.client.query<CryptoObservationDbRow>(
          `INSERT INTO public.crypto_balance_observations (
             workspace_id, scope_id, owner_user_id, visibility,
             address_id, chain, coingecko_id, observed_at,
             atoms, scale, provider
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, $6::text, $7::text, $8::timestamptz,
             $9::numeric(78,0), $10::smallint, $11::text
           )
           RETURNING id, address_id, chain, coingecko_id, observed_at,
                     atoms::text AS atoms, scale, provider, created_at`,
          [
            scope.workspace_id,
            scope.scope_id,
            scope.owner_user_id,
            scope.visibility,
            addrRow.id,
            validated.chain,
            coingeckoId,
            initialBalance.observedAt,
            initialBalance.quantity.atoms.toString(10),
            initialBalance.quantity.scale,
            providerName,
          ],
        );
        observations.push(mapObservationDto(obsRes.rows[0]!));
      }

      const recs = await computeScopeAssetReconciliationsInTx(
        tx!,
        scope.scope_id,
      );
      const matchedRec = await syncAddressReconciliationStatusInTx(
        tx!,
        scope.scope_id,
        validated.chain,
        coingeckoId,
        recs,
        nowIso,
      );

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.CRYPTO_ADDRESS_REGISTER,
          result: "success",
          scope,
        },
      );

      const refreshedRowRes = await tx!.client.query<CryptoAddressDbRow>(
        `SELECT * FROM public.crypto_addresses WHERE id = $1::uuid`,
        [addrRow.id],
      );

      return {
        statusCode: 201,
        body: {
          address: mapAddressDto({
            row: refreshedRowRes.rows[0] ?? addrRow,
            observations,
            computedReconciliation: matchedRec,
          }),
        },
      };
    },
  });

  interface PreparedAddressRefresh {
    readonly addressId: Id;
    readonly chain: CryptoChain;
    readonly coingeckoId: string;
    readonly balance: WalletBalanceResult;
  }

  registerV1Route<
    CryptoAddressIdParamsDto,
    unknown,
    RefreshCryptoAddressBodyDto,
    RefreshCryptoAddressResponseDto,
    PreparedAddressRefresh
  >(app, {
    method: "POST",
    path: "/crypto/addresses/:id/refresh",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Fetch latest native spot balance from blockchain Esplora/RPC outside DB transactions and record an append-only observation snapshot",
    tags: ["investments"],
    paramsSchema: CryptoAddressIdParamsSchema,
    bodySchema: RefreshCryptoAddressBodySchema,
    responseSchema: RefreshCryptoAddressResponseSchema,
    prepare: async ({ params, withScope: runScoped }) => {
      const target = await runScoped(async (tx) => {
        await assertWriterRole(tx);
        const res = await tx.client.query<CryptoAddressDbRow>(
          `SELECT *
           FROM public.crypto_addresses
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND id = $1::uuid
           LIMIT 1`,
          [params.id],
        );
        const row = res.rows[0];
        if (!row) {
          throw new NotFoundError("Crypto address not found", {
            code: "NOT_FOUND",
          });
        }
        if (row.archived_at !== null) {
          throw new ConflictError("Cannot refresh an archived crypto address", {
            code: "CRYPTO_ADDRESS_ARCHIVED",
          });
        }
        return row;
      });

      // Defense-in-depth validation BEFORE outbound RPC call
      const validated = assertPublicCryptoAddress(target.chain, target.address);
      const balance = await currentBalance(
        validated.chain,
        validated.address,
        options.walletOptions,
      );

      return {
        addressId: target.id,
        chain: validated.chain,
        coingeckoId: target.coingecko_id,
        balance,
      };
    },
    handler: async ({ request, ctx, prepared, tx }) => {
      await assertWriterRole(tx!);
      const nowIso = now();
      const recorded = await recordWalletBalanceObservationInTx(tx!, {
        addressId: prepared.addressId,
        balance: prepared.balance,
        nowIso,
        includeAllObservations: true,
      });

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.CRYPTO_ADDRESS_REFRESH,
          result: "success",
          scope: recorded.scope,
        },
      );

      return {
        statusCode: 200,
        body: {
          address: recorded.address,
          observation: recorded.observation,
          reconciliation: recorded.reconciliation,
        },
      };
    },
  });

  registerV1Route<
    CryptoAddressIdParamsDto,
    unknown,
    unknown,
    CryptoAddressResponseDto
  >(app, {
    method: "DELETE",
    path: "/crypto/addresses/:id",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Archive a watch-only public crypto address while preserving immutable historical balance observations",
    tags: ["investments"],
    paramsSchema: CryptoAddressIdParamsSchema,
    responseSchema: CryptoAddressResponseSchema,
    handler: async ({ request, ctx, params, tx }) => {
      await assertWriterRole(tx!);
      const nowIso = now();

      const existingRes = await tx!.client.query<CryptoAddressDbRow>(
        `SELECT *
         FROM public.crypto_addresses
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND id = $1::uuid
         FOR UPDATE`,
        [params.id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new NotFoundError("Crypto address not found", {
          code: "NOT_FOUND",
        });
      }

      const archivedRow =
        existing.archived_at !== null
          ? existing
          : (
              await tx!.client.query<CryptoAddressDbRow>(
                `UPDATE public.crypto_addresses
                 SET archived_at = $2::timestamptz,
                     updated_at = $2::timestamptz,
                     revision = revision + 1
                 WHERE id = $1::uuid
                 RETURNING *`,
                [existing.id, nowIso],
              )
            ).rows[0]!;

      const obsRes = await tx!.client.query<CryptoObservationDbRow>(
        `SELECT id, address_id, chain, coingecko_id, observed_at,
                atoms::text AS atoms, scale, provider, created_at
         FROM public.crypto_balance_observations
         WHERE address_id = $1::uuid
         ORDER BY observed_at DESC, created_at DESC, id DESC`,
        [existing.id],
      );

      const scope: Scope = {
        workspace_id: existing.workspace_id,
        scope_id: existing.scope_id,
        owner_user_id: existing.owner_user_id,
        visibility: existing.visibility,
      };
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.CRYPTO_ADDRESS_ARCHIVE,
          result: "success",
          scope,
        },
      );

      return {
        statusCode: 200,
        body: {
          address: mapAddressDto({
            row: archivedRow,
            observations: obsRes.rows.map(mapObservationDto),
          }),
        },
      };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    CreateManualCryptoPositionBodyDto,
    CryptoManualPositionResponseDto
  >(app, {
    method: "POST",
    path: "/crypto/manual-positions",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Record a manual crypto holding separately from observed blockchain addresses",
    tags: ["investments"],
    bodySchema: CreateManualCryptoPositionBodySchema,
    responseSchema: CryptoManualPositionResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      const position = await createManualCryptoPosition(tx!, ctx, body, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        auditEnabled,
        auditIp,
        auditUserAgent,
        now,
      });
      return {
        statusCode: 201,
        body: { position },
      };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    ImportExchangeCsvBodyDto,
    ImportExchangeCsvResponseDto,
    readonly ParsedExchangeCsvEntry[]
  >(app, {
    method: "POST",
    path: "/crypto/exchange-csv/import",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Import exchange CSV rows (pair, side, quantity, price, fee, currency, timestamp) idempotently into manual crypto positions",
    tags: ["investments"],
    bodySchema: ImportExchangeCsvBodySchema,
    responseSchema: ImportExchangeCsvResponseSchema,
    prepare: async ({ body }) => {
      let rawBytes: Uint8Array;
      if (typeof body.fileBase64 === "string") {
        rawBytes = decodeFileBase64(body.fileBase64);
        const kind = detectRawInputKind(rawBytes);
        if (kind !== "csv") {
          throw new ValidationError(
            `Exchange CSV import accepts CSV text only, received ${kind}`,
            { code: "UNSUPPORTED_EXCHANGE_IMPORT_FORMAT" },
          );
        }
      } else {
        rawBytes = Buffer.from(body.csvText ?? "", "utf8");
        assertImportSize(rawBytes);
      }

      const grid = await readGrid(
        rawBytes,
        body.encoding ?? "auto",
        body.delimiter !== undefined
          ? { delimiter: body.delimiter }
          : undefined,
      );

      const parsed = parseExchangeCsv(grid, {
        ...(body.defaultCurrency !== undefined
          ? { defaultCurrency: body.defaultCurrency }
          : {}),
      });
      if (parsed.entries.length > MAX_RECONCILE_ROWS) {
        throw new ValidationError(
          `Exchange CSV exceeds maximum ${MAX_RECONCILE_ROWS} rows`,
          { code: "IMPORT_TOO_MANY_ROWS" },
        );
      }
      return parsed.entries;
    },
    handler: async ({ request, ctx, body, prepared, tx }) => {
      await assertWriterRole(tx!);
      const visibility = body.visibility ?? "shared";
      const scope = await resolveTargetScope(tx!, ctx, visibility);

      let importedCount = 0;
      let duplicateCount = 0;
      const positions: CryptoManualPositionDto[] = [];
      const trades: ExchangeCsvTradeSummaryDto[] = [];
      const touchedAssets = new Set<string>();
      const occurrenceCounter = new Map<string, number>();

      for (const entry of prepared) {
        let externalId = entry.externalId;
        if (!externalId) {
          const digest = sha256HexText(
            JSON.stringify([
              entry.tradeKind,
              entry.chain,
              entry.coingeckoId,
              entry.symbol,
              entry.quantity.atoms.toString(10),
              entry.quantity.scale,
              entry.acquiredAt,
              entry.costBasis?.minor.toString(10) ?? null,
              entry.costBasis?.currency ?? null,
            ]),
          ).slice(0, 32);
          const occ = (occurrenceCounter.get(digest) ?? 0) + 1;
          occurrenceCounter.set(digest, occ);
          externalId = `excsv:${digest}:${occ}`;
        }

        const existing = await tx!.client.query<{ id: string }>(
          `SELECT id
           FROM public.crypto_manual_positions
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND external_id = $3::text
           LIMIT 1`,
          [scope.workspace_id, scope.scope_id, externalId],
        );

        trades.push({
          kind: entry.trade.kind,
          symbol: entry.symbol,
          occurredAt: entry.acquiredAt,
          taxDay: entry.taxDay,
          quantity: {
            atoms: entry.quantity.atoms.toString(10),
            scale: entry.quantity.scale,
          },
          gross: entry.costBasis
            ? {
                minor: entry.costBasis.minor.toString(10),
                currency: entry.costBasis.currency,
              }
            : null,
          fee: entry.fee
            ? {
                minor: entry.fee.minor.toString(10),
                currency: entry.fee.currency,
              }
            : null,
          externalId,
        });

        if (existing.rows[0]) {
          duplicateCount += 1;
          continue;
        }

        const insRes = await tx!.client.query<CryptoManualPositionDbRow>(
          `INSERT INTO public.crypto_manual_positions (
             workspace_id, scope_id, owner_user_id, visibility,
             source, trade_kind, chain, coingecko_id, symbol,
             atoms, scale,
             cost_basis_minor, cost_basis_currency,
             fee_minor, fee_currency,
             acquired_at, tax_day, external_id, notes
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             'exchange_csv', $5::text, $6::text, $7::text, $8::text,
             $9::numeric(78,0), $10::smallint,
             $11::bigint, $12::text,
             $13::bigint, $14::text,
             $15::timestamptz, $16::date, $17::text, $18::text
           )
           RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                     source, trade_kind, chain, coingecko_id, symbol,
                     atoms::text AS atoms, scale,
                     cost_basis_minor::text AS cost_basis_minor,
                     cost_basis_currency,
                     fee_minor::text AS fee_minor,
                     fee_currency,
                     acquired_at, tax_day::text AS tax_day,
                     external_id, notes, created_at`,
          [
            scope.workspace_id,
            scope.scope_id,
            scope.owner_user_id,
            scope.visibility,
            entry.tradeKind,
            entry.chain,
            entry.coingeckoId,
            entry.symbol,
            entry.quantity.atoms.toString(10),
            entry.quantity.scale,
            entry.costBasis ? entry.costBasis.minor.toString(10) : null,
            entry.costBasis ? entry.costBasis.currency : null,
            entry.fee ? entry.fee.minor.toString(10) : "0",
            entry.fee ? entry.fee.currency : null,
            entry.acquiredAt,
            entry.taxDay,
            externalId,
            entry.notes,
          ],
        );
        importedCount += 1;
        positions.push(mapManualPositionDto({ row: insRes.rows[0]! }));
        if (entry.chain !== "other") {
          touchedAssets.add(`${entry.chain}::${entry.coingeckoId}`);
        }
      }

      if (touchedAssets.size > 0) {
        const nowIso = now();
        const recs = await computeScopeAssetReconciliationsInTx(
          tx!,
          scope.scope_id,
        );
        for (const key of touchedAssets) {
          const [chain, coingeckoId] = key.split("::") as [
            CryptoChain,
            string,
          ];
          await syncAddressReconciliationStatusInTx(
            tx!,
            scope.scope_id,
            chain,
            coingeckoId,
            recs,
            nowIso,
          );
        }
      }

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.CRYPTO_EXCHANGE_CSV_IMPORT,
          result: "success",
          scope,
        },
      );

      return {
        statusCode: 201,
        body: {
          importedCount,
          duplicateCount,
          positions,
          trades,
        },
      };
    },
  });

  registerV1Route<
    unknown,
    unknown,
    ReconcileCryptoBodyDto,
    ReconcileCryptoResponseDto
  >(app, {
    method: "POST",
    path: "/crypto/reconcile",
    scope: "write:accounts",
    moduleKey: "investments_net_worth",
    idempotent: true,
    summary:
      "Record explicit user reconciliation choice for a manual vs observed crypto balance conflict",
    tags: ["investments"],
    bodySchema: ReconcileCryptoBodySchema,
    responseSchema: ReconcileCryptoResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      await assertWriterRole(tx!);
      if (body.note) {
        assertNoCryptoSecretsInText(body.note, "note", "prose");
        assertNoCardSecretsInText(body.note, "note");
      }
      const visibility = body.visibility ?? "shared";
      const scope = await resolveTargetScope(tx!, ctx, visibility);
      const nowIso = now();
      const coingeckoId = body.coingeckoId.trim().toLowerCase();

      const recs = await computeScopeAssetReconciliationsInTx(
        tx!,
        scope.scope_id,
      );
      const target = recs.find(
        (r) =>
          r.scopeId === scope.scope_id &&
          r.chain === body.chain &&
          r.coingeckoId === coingeckoId,
      );
      if (!target || target.observedAtoms === null) {
        throw new ValidationError(
          "No observed blockchain balance found to reconcile for this asset in the target scope",
          { code: "NO_OBSERVED_BALANCE" },
        );
      }
      if (target.deltaAtoms === 0n) {
        throw new ConflictError(
          "Manual and observed crypto balances are already aligned",
          { code: "NO_RECONCILIATION_CONFLICT" },
        );
      }

      await tx!.client.query(
        `INSERT INTO public.crypto_reconciliations (
           workspace_id, scope_id, owner_user_id, visibility,
           chain, coingecko_id, choice,
           manual_atoms, observed_atoms, delta_atoms, scale,
           reconciled_at, note
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text,
           $5::text, $6::text, $7::text,
           $8::numeric(78,0), $9::numeric(78,0), $10::numeric(78,0), $11::smallint,
           $12::timestamptz, $13::text
         )
         ON CONFLICT (workspace_id, scope_id, chain, coingecko_id)
         DO UPDATE SET
           choice = EXCLUDED.choice,
           manual_atoms = EXCLUDED.manual_atoms,
           observed_atoms = EXCLUDED.observed_atoms,
           delta_atoms = EXCLUDED.delta_atoms,
           scale = EXCLUDED.scale,
           reconciled_at = EXCLUDED.reconciled_at,
           note = EXCLUDED.note,
           revision = public.crypto_reconciliations.revision + 1`,
        [
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          body.chain,
          coingeckoId,
          body.choice,
          target.manualAtoms.toString(10),
          target.observedAtoms.toString(10),
          target.deltaAtoms.toString(10),
          target.scale,
          nowIso,
          body.note ?? null,
        ],
      );

      const updatedRecs = await computeScopeAssetReconciliationsInTx(
        tx!,
        scope.scope_id,
      );
      const updated = await syncAddressReconciliationStatusInTx(
        tx!,
        scope.scope_id,
        body.chain,
        coingeckoId,
        updatedRecs,
        nowIso,
      );

      const { auditIp, auditUserAgent } = getRequestAuditMeta(request);
      schedulePortfolioAudit(
        tx!,
        {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          auditEnabled,
          auditIp,
          auditUserAgent,
        },
        {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.CRYPTO_RECONCILE,
          result: "success",
          scope,
        },
      );

      const visMap = new Map<Id, Visibility>([
        [scope.scope_id, scope.visibility],
      ]);
      const finalRec =
        updated ??
        updatedRecs.find(
          (r) =>
            r.scopeId === scope.scope_id &&
            r.chain === body.chain &&
            r.coingeckoId === coingeckoId,
        )!;
      return {
        statusCode: 200,
        body: {
          reconciliation: mapReconciliationDto(finalRec, visMap),
        },
      };
    },
  });
}
