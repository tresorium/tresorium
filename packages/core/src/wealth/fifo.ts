import type { SqlQueryClient } from "../modules.js";
import {
  assertIsoDay,
  assertPgBigInt,
  normalizeCurrency,
  roundRatio,
} from "../money.js";
import {
  assertValidRatio,
  type Day,
  ForbiddenError,
  type Id,
  type Instant,
  isRole,
  isUuid,
  NotFoundError,
  type Qty,
  type Ratio,
  ValidationError,
  type Visibility,
} from "../types.js";
import {
  compareTradeOrder,
  type InstrumentSpec,
  isTradeKind,
  MAX_INSTRUMENT_SCALE,
  normalizeTradeInstant,
  type Trade,
  type TradeRecord,
  type TradeStatus,
  type Tx,
} from "./trades.js";

export const DEFAULT_LOT_CALC_VERSION = "fifo.v1" as const;

export const LOT_MATCH_KINDS = ["sell", "cash_in_lieu"] as const;
export type LotMatchKind = (typeof LOT_MATCH_KINDS)[number];

export const LOT_RUN_REASONS = [
  "initial",
  "trade_inserted",
  "backdated_trade",
  "supersede",
  "void",
  "fx_revision",
  "manual",
] as const;
export type LotRunReason = (typeof LOT_RUN_REASONS)[number];

const LOT_RUN_REASON_SET: ReadonlySet<string> = new Set(LOT_RUN_REASONS);

export interface SplitCashInLieu {
  readonly proceedsPln: bigint;
  readonly feePln?: bigint;
  readonly grossFxTableNumber?: string | null;
  readonly grossFxEffectiveDay?: Day | null;
  readonly grossFxRate?: Ratio | null;
  readonly feeFxTableNumber?: string | null;
  readonly feeFxEffectiveDay?: Day | null;
  readonly feeFxRate?: Ratio | null;
  readonly calcVersion?: string | null;
  readonly fxPending?: boolean;
}

export interface PricedTrade extends Trade {
  readonly instrumentId?: Id | null;
  readonly grossPln: bigint;
  readonly feePln: bigint;
  readonly grossFxTableNumber?: string | null;
  readonly grossFxEffectiveDay?: Day | null;
  readonly grossFxRate?: Ratio | null;
  readonly feeFxTableNumber?: string | null;
  readonly feeFxEffectiveDay?: Day | null;
  readonly feeFxRate?: Ratio | null;
  readonly calcVersion?: string | null;
  readonly fxPending?: boolean;
  readonly cashInLieu?: SplitCashInLieu | null;
  readonly status?: TradeStatus;
}

export interface Lot {
  readonly id: Id;
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly buyTradeId: Id;
  readonly acquiredAt: Instant;
  readonly acquiredSequence: number;
  readonly taxDay: Day;
  readonly originalQty: Qty;
  readonly basisQty: Qty;
  readonly remainingQty: Qty;
  readonly buyGrossPln: bigint;
  readonly buyFeePln: bigint;
  readonly costBasisPln: bigint;
  readonly basisCostPln: bigint;
  readonly remainingCostBasisPln: bigint;
  readonly grossFxTableNumber: string | null;
  readonly grossFxEffectiveDay: Day | null;
  readonly grossFxRate: Ratio | null;
  readonly feeFxTableNumber: string | null;
  readonly feeFxEffectiveDay: Day | null;
  readonly feeFxRate: Ratio | null;
  readonly calcVersion: string;
  readonly fxPending: boolean;
  readonly closed: boolean;
}

export interface FractionalQty {
  readonly n: bigint;
  readonly d: bigint;
  readonly scale: number;
}

export interface LotMatch {
  readonly id: Id;
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly lotId: Id;
  readonly buyTradeId: Id;
  readonly sellTradeId: Id;
  readonly kind: LotMatchKind;
  readonly matchIndex: number;
  readonly acquiredAt: Instant;
  readonly acquiredTaxDay: Day;
  readonly disposedAt: Instant;
  readonly disposedTaxDay: Day;
  readonly matchedQty: Qty;
  readonly fractionalQty: FractionalQty | null;
  readonly costBasisPln: bigint;
  readonly grossProceedsPln: bigint;
  readonly sellFeePln: bigint;
  readonly netProceedsPln: bigint;
  readonly realizedGainPln: bigint;
  readonly grossFxTableNumber: string | null;
  readonly grossFxEffectiveDay: Day | null;
  readonly grossFxRate: Ratio | null;
  readonly feeFxTableNumber: string | null;
  readonly feeFxEffectiveDay: Day | null;
  readonly feeFxRate: Ratio | null;
  readonly calcVersion: string;
  readonly fxPending: boolean;
}

export interface RealizedDisposal {
  readonly sellTradeId: Id;
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly kind: LotMatchKind;
  readonly disposedAt: Instant;
  readonly taxDay: Day;
  readonly quantity: Qty;
  readonly grossProceedsPln: bigint;
  readonly sellFeePln: bigint;
  readonly netProceedsPln: bigint;
  readonly costBasisPln: bigint;
  readonly gainPln: bigint;
  readonly matchIds: readonly Id[];
  readonly grossFxTableNumber: string | null;
  readonly grossFxEffectiveDay: Day | null;
  readonly grossFxRate: Ratio | null;
  readonly feeFxTableNumber: string | null;
  readonly feeFxEffectiveDay: Day | null;
  readonly feeFxRate: Ratio | null;
  readonly calcVersion: string;
  readonly fxPending: boolean;
}

export interface FeeRecord {
  readonly tradeId: Id;
  readonly portfolioId: Id;
  readonly instrumentId: Id | null;
  readonly occurredAt: Instant;
  readonly sequence: number;
  readonly taxDay: Day;
  readonly amountPln: bigint;
  readonly feeFxTableNumber: string | null;
  readonly feeFxEffectiveDay: Day | null;
  readonly feeFxRate: Ratio | null;
  readonly calcVersion: string;
  readonly fxPending: boolean;
}

export interface QueueSummary {
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly remainingQty: Qty;
  readonly remainingCostBasisPln: bigint;
  readonly realizedGrossProceedsPln: bigint;
  readonly realizedSellFeesPln: bigint;
  readonly realizedNetProceedsPln: bigint;
  readonly realizedCostBasisPln: bigint;
  readonly realizedGainPln: bigint;
}

export interface BookTotals {
  readonly openCostBasisPln: bigint;
  readonly realizedGrossProceedsPln: bigint;
  readonly realizedSellFeesPln: bigint;
  readonly realizedNetProceedsPln: bigint;
  readonly realizedCostBasisPln: bigint;
  readonly realizedGainPln: bigint;
  readonly buyFeesPln: bigint;
  readonly sellFeesPln: bigint;
  readonly standaloneFeesPln: bigint;
  readonly fxPendingCount: number;
}

export interface Book {
  readonly lots: readonly Lot[];
  readonly matches: readonly LotMatch[];
  readonly realized: readonly RealizedDisposal[];
  readonly fees: readonly FeeRecord[];
  readonly positions: readonly QueueSummary[];
  readonly totals: BookTotals;
}

export interface LotRunRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly portfolioId: Id;
  readonly generation: number;
  readonly isCurrent: boolean;
  readonly reason: LotRunReason;
  readonly triggerTradeId: Id | null;
  readonly calcVersion: string;
  readonly fxPendingCount: number;
  readonly eventCount: number;
  readonly lotCount: number;
  readonly matchCount: number;
  readonly supersededAt: Instant | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface PersistedLotRecord extends Lot {
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly runId: Id;
  readonly recalcGeneration: number;
  readonly isCurrent: boolean;
  readonly lotIndex: number;
  readonly supersededAt: Instant | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface PersistedLotMatchRecord extends LotMatch {
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly runId: Id;
  readonly recalcGeneration: number;
  readonly isCurrent: boolean;
  readonly supersededAt: Instant | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface RecomputePortfolioLotsOptions {
  readonly reason?: LotRunReason;
  readonly triggerTradeId?: Id | null;
  readonly calcVersion?: string;
}

export interface RecomputedPortfolioLotsResult {
  readonly runId: Id;
  readonly generation: number;
  readonly portfolioId: Id;
  readonly book: Book;
}

interface FxMetaNormalized {
  readonly grossFxTableNumber: string | null;
  readonly grossFxEffectiveDay: Day | null;
  readonly grossFxRate: Ratio | null;
  readonly feeFxTableNumber: string | null;
  readonly feeFxEffectiveDay: Day | null;
  readonly feeFxRate: Ratio | null;
  readonly calcVersion: string;
  readonly fxPending: boolean;
}

interface NormalizedPricedEvent {
  readonly tradeId: Id;
  readonly inputIndex: number;
  readonly portfolioId: Id;
  readonly instrumentId: Id | null;
  readonly explicitInstrumentScale: number | null;
  readonly kind: PricedTrade["kind"];
  readonly occurredAt: Instant;
  readonly sequence: number;
  readonly taxDay: Day;
  readonly quantity: Qty | null;
  readonly splitRatio: Ratio | null;
  readonly grossPln: bigint;
  readonly feePln: bigint;
  readonly fxMeta: FxMetaNormalized;
  readonly cashInLieu: {
    readonly proceedsPln: bigint;
    readonly feePln: bigint;
    readonly fxMeta: FxMetaNormalized;
  } | null;
}

interface MutableLotState {
  readonly id: Id;
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly buyTradeId: Id;
  readonly acquiredAt: Instant;
  readonly acquiredSequence: number;
  readonly taxDay: Day;
  readonly scale: number;
  readonly originalAtoms: bigint;
  basisQtyAtoms: bigint;
  remainingAtoms: bigint;
  readonly buyGrossPln: bigint;
  readonly buyFeePln: bigint;
  readonly costBasisPln: bigint;
  basisCostPln: bigint;
  remainingCostBasisPln: bigint;
  consumedSinceBasisAtoms: bigint;
  allocatedSinceBasisPln: bigint;
  readonly fxMeta: FxMetaNormalized;
}

interface QueueState {
  readonly portfolioId: Id;
  readonly instrumentId: Id;
  readonly scale: number;
  readonly lots: MutableLotState[];
  headIndex: number;
  realizedGrossProceedsPln: bigint;
  realizedSellFeesPln: bigint;
  realizedNetProceedsPln: bigint;
  realizedCostBasisPln: bigint;
  realizedGainPln: bigint;
}

function getQueryClient(tx: Tx): SqlQueryClient {
  if (
    tx &&
    typeof tx === "object" &&
    "client" in tx &&
    tx.client &&
    typeof tx.client.query === "function"
  ) {
    return tx.client;
  }
  if (tx && typeof tx === "object" && "query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

function assertValidScale(scale: number, context = "scale"): number {
  if (
    typeof scale !== "number" ||
    !Number.isInteger(scale) ||
    scale < 0 ||
    scale > MAX_INSTRUMENT_SCALE
  ) {
    throw new ValidationError(
      `${context} must be an integer between 0 and ${MAX_INSTRUMENT_SCALE}`,
      { code: "INVALID_SCALE" },
    );
  }
  return scale;
}

function normalizeOptionalTableNumber(
  raw: string | null | undefined,
  field: string,
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new ValidationError(`${field} must be a string or null`, {
      code: "INVALID_FX_TABLE_NUMBER",
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 64) {
    throw new ValidationError(`${field} must be at most 64 characters`, {
      code: "INVALID_FX_TABLE_NUMBER",
    });
  }
  return trimmed;
}

function normalizeOptionalRatio(
  raw: Ratio | null | undefined,
  field: string,
): Ratio | null {
  if (raw === undefined || raw === null) return null;
  if (
    typeof raw !== "object" ||
    typeof raw.n !== "bigint" ||
    typeof raw.d !== "bigint"
  ) {
    throw new ValidationError(`${field} must be a Ratio with bigint n and d`, {
      code: "INVALID_FX_RATE",
    });
  }
  assertValidRatio(raw);
  if (raw.n <= 0n || raw.d <= 0n) {
    throw new ValidationError(`${field} numerator and denominator must be > 0`, {
      code: "INVALID_FX_RATE",
    });
  }
  return { n: raw.n, d: raw.d };
}

function normalizeFxMeta(
  src: {
    readonly grossFxTableNumber?: string | null;
    readonly grossFxEffectiveDay?: Day | null;
    readonly grossFxRate?: Ratio | null;
    readonly feeFxTableNumber?: string | null;
    readonly feeFxEffectiveDay?: Day | null;
    readonly feeFxRate?: Ratio | null;
    readonly calcVersion?: string | null;
    readonly fxPending?: boolean;
  },
  fallbackCalcVersion: string = DEFAULT_LOT_CALC_VERSION,
): FxMetaNormalized {
  const grossFxTableNumber = normalizeOptionalTableNumber(
    src.grossFxTableNumber,
    "grossFxTableNumber",
  );
  const grossFxEffectiveDay =
    src.grossFxEffectiveDay !== undefined && src.grossFxEffectiveDay !== null
      ? assertIsoDay(src.grossFxEffectiveDay)
      : null;
  const grossFxRate = normalizeOptionalRatio(src.grossFxRate, "grossFxRate");

  const feeFxTableNumber = normalizeOptionalTableNumber(
    src.feeFxTableNumber,
    "feeFxTableNumber",
  );
  const feeFxEffectiveDay =
    src.feeFxEffectiveDay !== undefined && src.feeFxEffectiveDay !== null
      ? assertIsoDay(src.feeFxEffectiveDay)
      : null;
  const feeFxRate = normalizeOptionalRatio(src.feeFxRate, "feeFxRate");

  const rawVersion = src.calcVersion?.trim();
  const calcVersion =
    rawVersion && rawVersion.length > 0 ? rawVersion : fallbackCalcVersion;
  if (calcVersion.length > 64) {
    throw new ValidationError("calcVersion must be at most 64 characters", {
      code: "INVALID_CALC_VERSION",
    });
  }

  return {
    grossFxTableNumber,
    grossFxEffectiveDay,
    grossFxRate,
    feeFxTableNumber,
    feeFxEffectiveDay,
    feeFxRate,
    calcVersion,
    fxPending: Boolean(src.fxPending),
  };
}

function canonicalInstrumentSpecKey(spec: InstrumentSpec): string {
  const symbol = spec.symbol.trim().toUpperCase();
  const mic = spec.mic?.trim().toUpperCase() ?? "";
  const currency = normalizeCurrency(spec.currency);
  const isin = spec.isin?.trim().toUpperCase();
  if (isin && isin.length > 0) {
    return `isin:${isin}|mic:${mic}|ccy:${currency}`;
  }
  const kind = spec.kind ?? "other";
  return `sym:${symbol}|mic:${mic}|ccy:${currency}|kind:${kind}`;
}

function resolveInstrumentIdentity(event: PricedTrade): {
  readonly instrumentId: Id | null;
  readonly explicitScale: number | null;
} {
  if (event.instrument !== undefined && event.instrument !== null) {
    if (typeof event.instrument === "string") {
      const trimmed = event.instrument.trim();
      if (trimmed.length === 0) {
        throw new ValidationError("instrument id must not be empty", {
          code: "INVALID_INSTRUMENT",
        });
      }
      return { instrumentId: trimmed, explicitScale: null };
    }
    if (typeof event.instrument === "object") {
      const explicitScale =
        event.instrument.scale !== undefined
          ? assertValidScale(event.instrument.scale, "instrument.scale")
          : null;
      const key = event.instrument.id
        ? event.instrument.id.trim()
        : canonicalInstrumentSpecKey(event.instrument);
      if (key.length === 0) {
        throw new ValidationError("instrument identifier must not be empty", {
          code: "INVALID_INSTRUMENT",
        });
      }
      return { instrumentId: key, explicitScale };
    }
    throw new ValidationError("instrument must be an id string or InstrumentSpec", {
      code: "INVALID_INSTRUMENT",
    });
  }

  if (event.instrumentId !== undefined && event.instrumentId !== null) {
    const trimmed = event.instrumentId.trim();
    if (trimmed.length === 0) {
      throw new ValidationError("instrumentId must not be empty", {
        code: "INVALID_INSTRUMENT",
      });
    }
    return { instrumentId: trimmed, explicitScale: null };
  }

  return { instrumentId: null, explicitScale: null };
}

function queueKey(portfolioId: Id, instrumentId: Id): string {
  return `${portfolioId}\u0000${instrumentId}`;
}

function normalizeScaleAtoms(qty: Qty, targetScale: number): bigint {
  if (qty.scale > targetScale) {
    throw new ValidationError(
      `Quantity scale (${qty.scale}) exceeds instrument scale (${targetScale})`,
      { code: "INVALID_QUANTITY_SCALE" },
    );
  }
  const deltaScale = targetScale - qty.scale;
  return deltaScale === 0 ? qty.atoms : qty.atoms * 10n ** BigInt(deltaScale);
}

/**
 * Allocates `totalAmount` across sequential slices `[0..sliceUnits.length-1]`
 * with `totalUnits = sum(sliceUnits)` using exact cumulative rounding, closing
 * the final slice by remainder so `sum(result) === totalAmount` identically.
 */
function allocateCumulativeSlices(
  totalAmount: bigint,
  sliceUnits: readonly bigint[],
  totalUnits: bigint,
  context: string,
): bigint[] {
  if (sliceUnits.length === 0) return [];
  if (totalUnits <= 0n) {
    throw new ValidationError(`${context}: totalUnits must be positive`, {
      code: "INVALID_ALLOCATION",
    });
  }
  const allocations: bigint[] = [];
  let cumUnits = 0n;
  let allocatedBefore = 0n;
  for (let i = 0; i < sliceUnits.length; i++) {
    const units = sliceUnits[i]!;
    cumUnits += units;
    const isLast = i === sliceUnits.length - 1;
    const cumAllocated = isLast
      ? totalAmount
      : roundRatio(totalAmount * cumUnits, totalUnits);
    const sliceAmount = assertPgBigInt(cumAllocated - allocatedBefore, context);
    allocations.push(sliceAmount);
    allocatedBefore = cumAllocated;
  }
  return allocations;
}

function normalizePricedEvents(
  events: readonly PricedTrade[],
): NormalizedPricedEvent[] {
  const seenExplicitIds = new Set<string>();
  const normalized: NormalizedPricedEvent[] = [];

  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx]!;
    if (!ev || typeof ev !== "object") {
      throw new ValidationError("PricedTrade event must be an object", {
        code: "INVALID_TRADE",
      });
    }
    if (ev.status !== undefined && ev.status !== "active") {
      continue;
    }
    if (typeof ev.portfolioId !== "string" || ev.portfolioId.trim().length === 0) {
      throw new ValidationError("portfolioId must be a non-empty string", {
        code: "INVALID_PORTFOLIO_ID",
      });
    }
    const portfolioId = ev.portfolioId.trim();

    if (!isTradeKind(ev.kind)) {
      throw new ValidationError(`Invalid trade kind: "${String(ev.kind)}"`, {
        code: "INVALID_TRADE_KIND",
      });
    }

    let tradeId: Id;
    if (ev.id !== undefined) {
      if (typeof ev.id !== "string" || ev.id.trim().length === 0) {
        throw new ValidationError("Trade id must be a non-empty string", {
          code: "INVALID_TRADE_ID",
        });
      }
      tradeId = ev.id.trim();
      if (seenExplicitIds.has(tradeId)) {
        throw new ValidationError(
          `Duplicate trade id "${tradeId}" in FIFO event stream`,
          { code: "DUPLICATE_TRADE_ID", details: { tradeId } },
        );
      }
      seenExplicitIds.add(tradeId);
    } else {
      const ext = ev.externalId?.trim();
      tradeId = ext
        ? `ext:${portfolioId}:${ext}`
        : `idx:${idx.toString().padStart(9, "0")}`;
      if (seenExplicitIds.has(tradeId)) {
        tradeId = `idx:${idx.toString().padStart(9, "0")}`;
      }
      seenExplicitIds.add(tradeId);
    }

    const occurredAt = normalizeTradeInstant(ev.occurredAt, "occurredAt");
    const sequence = ev.sequence ?? 0;
    if (
      typeof sequence !== "number" ||
      !Number.isInteger(sequence) ||
      sequence < 0 ||
      sequence > 2147483647
    ) {
      throw new ValidationError(
        "sequence must be a non-negative 32-bit integer",
        { code: "INVALID_SEQUENCE" },
      );
    }
    const taxDay = assertIsoDay(ev.taxDay);

    if (typeof ev.grossPln !== "bigint") {
      throw new ValidationError("grossPln must be a bigint", {
        code: "INVALID_MONEY",
      });
    }
    if (typeof ev.feePln !== "bigint") {
      throw new ValidationError("feePln must be a bigint", {
        code: "INVALID_MONEY",
      });
    }
    const grossPln = assertPgBigInt(ev.grossPln, "grossPln");
    const feePln = assertPgBigInt(ev.feePln, "feePln");
    if (feePln < 0n) {
      throw new ValidationError("feePln must be non-negative", {
        code: "INVALID_FEE",
      });
    }

    const { instrumentId, explicitScale } = resolveInstrumentIdentity(ev);

    let quantity: Qty | null = null;
    if (ev.quantity !== undefined && ev.quantity !== null) {
      if (typeof ev.quantity !== "object" || typeof ev.quantity.atoms !== "bigint") {
        throw new ValidationError("quantity must be a Qty with bigint atoms", {
          code: "INVALID_QUANTITY",
        });
      }
      if (ev.quantity.atoms <= 0n) {
        throw new ValidationError("quantity.atoms must be strictly positive", {
          code: "INVALID_QUANTITY",
        });
      }
      quantity = {
        atoms: ev.quantity.atoms,
        scale: assertValidScale(ev.quantity.scale, "quantity.scale"),
      };
    }

    let splitRatio: Ratio | null = null;
    if (ev.splitRatio !== undefined && ev.splitRatio !== null) {
      if (
        typeof ev.splitRatio !== "object" ||
        typeof ev.splitRatio.n !== "bigint" ||
        typeof ev.splitRatio.d !== "bigint"
      ) {
        throw new ValidationError("splitRatio must be a Ratio with bigint n and d", {
          code: "INVALID_SPLIT_RATIO",
        });
      }
      if (ev.splitRatio.n <= 0n || ev.splitRatio.d <= 0n) {
        throw new ValidationError(
          "splitRatio numerator and denominator must be strictly positive",
          { code: "INVALID_SPLIT_RATIO" },
        );
      }
      splitRatio = { n: ev.splitRatio.n, d: ev.splitRatio.d };
    }

    const fxMeta = normalizeFxMeta(ev);

    switch (ev.kind) {
      case "buy":
      case "sell":
        if (instrumentId === null) {
          throw new ValidationError(`${ev.kind} event requires an instrument`, {
            code: "INSTRUMENT_REQUIRED",
          });
        }
        if (quantity === null) {
          throw new ValidationError(
            `${ev.kind} event requires a strictly positive quantity`,
            { code: "QUANTITY_REQUIRED" },
          );
        }
        if (grossPln < 0n) {
          throw new ValidationError(
            `${ev.kind} event requires non-negative grossPln`,
            { code: "INVALID_MONEY" },
          );
        }
        if (splitRatio !== null) {
          throw new ValidationError(
            `${ev.kind} event must not include splitRatio`,
            { code: "UNEXPECTED_SPLIT_RATIO" },
          );
        }
        if (ev.cashInLieu !== undefined && ev.cashInLieu !== null) {
          throw new ValidationError(
            `${ev.kind} event must not include cashInLieu`,
            { code: "UNEXPECTED_CASH_IN_LIEU" },
          );
        }
        break;

      case "split":
        if (instrumentId === null) {
          throw new ValidationError("split event requires an instrument", {
            code: "INSTRUMENT_REQUIRED",
          });
        }
        if (splitRatio === null) {
          throw new ValidationError("split event requires splitRatio", {
            code: "SPLIT_RATIO_REQUIRED",
          });
        }
        if (quantity !== null) {
          throw new ValidationError("split event must not include quantity", {
            code: "UNEXPECTED_QUANTITY",
          });
        }
        if (grossPln !== 0n || feePln !== 0n) {
          throw new ValidationError(
            "split event must have zero grossPln and feePln (use cashInLieu for fractional payouts)",
            { code: "UNEXPECTED_SPLIT_AMOUNTS" },
          );
        }
        break;

      case "fee":
        if (feePln < 0n || (feePln === 0n && !fxMeta.fxPending)) {
          throw new ValidationError("fee event requires strictly positive feePln", {
            code: "FEE_REQUIRED",
          });
        }
        if (grossPln !== 0n) {
          throw new ValidationError("fee event must have grossPln = 0n", {
            code: "UNEXPECTED_GROSS",
          });
        }
        break;

      case "dividend":
        if (instrumentId === null) {
          throw new ValidationError("dividend event requires an instrument", {
            code: "INSTRUMENT_REQUIRED",
          });
        }
        if (grossPln < 0n) {
          throw new ValidationError("dividend grossPln must be non-negative", {
            code: "INVALID_MONEY",
          });
        }
        break;

      case "deposit":
      case "withdrawal":
        if (grossPln < 0n) {
          throw new ValidationError(`${ev.kind} grossPln must be non-negative`, {
            code: "INVALID_MONEY",
          });
        }
        break;
    }
    let cashInLieu: NormalizedPricedEvent["cashInLieu"] = null;
    if (ev.cashInLieu !== undefined && ev.cashInLieu !== null) {
      if (typeof ev.cashInLieu.proceedsPln !== "bigint") {
        throw new ValidationError("cashInLieu.proceedsPln must be bigint", {
          code: "INVALID_CASH_IN_LIEU",
        });
      }
      const cilProceeds = assertPgBigInt(
        ev.cashInLieu.proceedsPln,
        "cashInLieu.proceedsPln",
      );
      if (cilProceeds < 0n) {
        throw new ValidationError("cashInLieu.proceedsPln must be non-negative", {
          code: "INVALID_CASH_IN_LIEU",
        });
      }
      const cilFee = assertPgBigInt(
        ev.cashInLieu.feePln ?? 0n,
        "cashInLieu.feePln",
      );
      if (cilFee < 0n) {
        throw new ValidationError("cashInLieu.feePln must be non-negative", {
          code: "INVALID_CASH_IN_LIEU",
        });
      }
      cashInLieu = {
        proceedsPln: cilProceeds,
        feePln: cilFee,
        fxMeta: normalizeFxMeta(ev.cashInLieu, fxMeta.calcVersion),
      };
    }

    normalized.push({
      tradeId,
      inputIndex: idx,
      portfolioId,
      instrumentId,
      explicitInstrumentScale: explicitScale,
      kind: ev.kind,
      occurredAt,
      sequence,
      taxDay,
      quantity,
      splitRatio,
      grossPln,
      feePln,
      fxMeta,
      cashInLieu,
    });
  }

  normalized.sort((a, b) => {
    const cmp = compareTradeOrder(
      { occurredAt: a.occurredAt, sequence: a.sequence, id: a.tradeId },
      { occurredAt: b.occurredAt, sequence: b.sequence, id: b.tradeId },
    );
    if (cmp !== 0) return cmp;
    return a.inputIndex - b.inputIndex;
  });

  return normalized;
}

/**
 * Pure deterministic FIFO tax-lot engine.
 *
 * - Maintains an independent FIFO queue per `(portfolioId, instrumentId)`
 *   strictly ordered by `(occurredAt ASC, sequence ASC, id ASC)`.
 * - Uses exact `bigint` arithmetic and cumulative `roundRatio` allocation so
 *   every lot's cost basis, buy commission, and sell proceeds/commission are
 *   conserved to the single grosz across splits and partial disposals.
 * - Rejects oversells with `INSUFFICIENT_LOTS` (422) and unresolvable split
 *   fractions without explicit cash-in-lieu with `UNRESOLVED_SPLIT_FRACTION` (422).
 */
export function fifo(events: readonly PricedTrade[]): Book {
  const ordered = normalizePricedEvents(events);

  // Determine canonical atomic scale per (portfolioId, instrumentId) queue
  const explicitScales = new Map<string, number>();
  const maxQtyScales = new Map<string, number>();
  for (const ev of ordered) {
    if (ev.instrumentId === null) continue;
    const key = queueKey(ev.portfolioId, ev.instrumentId);
    if (ev.explicitInstrumentScale !== null) {
      const prevExplicit = explicitScales.get(key);
      if (prevExplicit !== undefined && prevExplicit !== ev.explicitInstrumentScale) {
        throw new ValidationError(
          `Conflicting instrument scale (${prevExplicit} vs ${ev.explicitInstrumentScale}) for ${ev.instrumentId}`,
          { code: "INVALID_QUANTITY_SCALE" },
        );
      }
      explicitScales.set(key, ev.explicitInstrumentScale);
    }
    if (ev.quantity) {
      const prevMax = maxQtyScales.get(key) ?? 0;
      maxQtyScales.set(key, Math.max(prevMax, ev.quantity.scale));
    }
  }
  const queueScales = new Map<string, number>();
  for (const ev of ordered) {
    if (ev.instrumentId === null) continue;
    const key = queueKey(ev.portfolioId, ev.instrumentId);
    if (queueScales.has(key)) continue;
    const explicit = explicitScales.get(key);
    const maxQty = maxQtyScales.get(key) ?? 0;
    if (explicit !== undefined) {
      if (maxQty > explicit) {
        throw new ValidationError(
          `Quantity scale (${maxQty}) exceeds instrument scale (${explicit})`,
          { code: "INVALID_QUANTITY_SCALE" },
        );
      }
      queueScales.set(key, explicit);
    } else {
      queueScales.set(key, maxQty);
    }
  }

  const queues = new Map<string, QueueState>();
  const allLots: MutableLotState[] = [];
  const allMatches: LotMatch[] = [];
  const allRealized: RealizedDisposal[] = [];
  const allFees: FeeRecord[] = [];

  let buyFeesPln = 0n;
  let sellFeesPln = 0n;
  let standaloneFeesPln = 0n;
  let fxPendingCount = 0;

  const getOrCreateQueue = (portfolioId: Id, instrumentId: Id): QueueState => {
    const key = queueKey(portfolioId, instrumentId);
    let q = queues.get(key);
    if (!q) {
      q = {
        portfolioId,
        instrumentId,
        scale: queueScales.get(key) ?? 0,
        lots: [],
        headIndex: 0,
        realizedGrossProceedsPln: 0n,
        realizedSellFeesPln: 0n,
        realizedNetProceedsPln: 0n,
        realizedCostBasisPln: 0n,
        realizedGainPln: 0n,
      };
      queues.set(key, q);
    }
    return q;
  };

  for (const ev of ordered) {
    if (ev.fxMeta.fxPending) {
      fxPendingCount += 1;
    }

    if (ev.kind === "buy") {
      const q = getOrCreateQueue(ev.portfolioId, ev.instrumentId!);
      const qtyAtoms = normalizeScaleAtoms(ev.quantity!, q.scale);
      const costBasisPln = assertPgBigInt(
        ev.grossPln + ev.feePln,
        "lot.costBasisPln",
      );
      buyFeesPln = assertPgBigInt(buyFeesPln + ev.feePln, "totals.buyFeesPln");

      const lot: MutableLotState = {
        id: `lot:${ev.tradeId}`,
        portfolioId: ev.portfolioId,
        instrumentId: ev.instrumentId!,
        buyTradeId: ev.tradeId,
        acquiredAt: ev.occurredAt,
        acquiredSequence: ev.sequence,
        taxDay: ev.taxDay,
        scale: q.scale,
        originalAtoms: qtyAtoms,
        basisQtyAtoms: qtyAtoms,
        remainingAtoms: qtyAtoms,
        buyGrossPln: ev.grossPln,
        buyFeePln: ev.feePln,
        costBasisPln,
        basisCostPln: costBasisPln,
        remainingCostBasisPln: costBasisPln,
        consumedSinceBasisAtoms: 0n,
        allocatedSinceBasisPln: 0n,
        fxMeta: ev.fxMeta,
      };
      q.lots.push(lot);
      allLots.push(lot);
      continue;
    }

    if (ev.kind === "sell") {
      const q = getOrCreateQueue(ev.portfolioId, ev.instrumentId!);
      const sellAtoms = normalizeScaleAtoms(ev.quantity!, q.scale);

      let availableAtoms = 0n;
      for (let i = q.headIndex; i < q.lots.length; i++) {
        availableAtoms += q.lots[i]!.remainingAtoms;
      }
      if (availableAtoms < sellAtoms) {
        throw new ValidationError(
          `Insufficient open lots for sell of ${sellAtoms.toString(10)} atoms (available: ${availableAtoms.toString(10)})`,
          {
            code: "INSUFFICIENT_LOTS",
            details: {
              portfolioId: ev.portfolioId,
              instrumentId: ev.instrumentId,
              tradeId: ev.tradeId,
              requiredAtoms: sellAtoms.toString(10),
              availableAtoms: availableAtoms.toString(10),
              scale: q.scale,
            },
          },
        );
      }

      const slices: Array<{
        readonly lot: MutableLotState;
        readonly takeAtoms: bigint;
        readonly costBasisPln: bigint;
      }> = [];

      let remainingToSell = sellAtoms;
      while (remainingToSell > 0n && q.headIndex < q.lots.length) {
        const lot = q.lots[q.headIndex]!;
        if (lot.remainingAtoms === 0n) {
          q.headIndex += 1;
          continue;
        }
        const take =
          lot.remainingAtoms <= remainingToSell
            ? lot.remainingAtoms
            : remainingToSell;

        const newLotConsumed = lot.consumedSinceBasisAtoms + take;
        const cumLotAllocated =
          newLotConsumed === lot.basisQtyAtoms
            ? lot.basisCostPln
            : roundRatio(lot.basisCostPln * newLotConsumed, lot.basisQtyAtoms);
        const matchCostBasisPln = assertPgBigInt(
          cumLotAllocated - lot.allocatedSinceBasisPln,
          "match.costBasisPln",
        );

        lot.consumedSinceBasisAtoms = newLotConsumed;
        lot.allocatedSinceBasisPln = cumLotAllocated;
        lot.remainingAtoms -= take;
        lot.remainingCostBasisPln = assertPgBigInt(
          lot.remainingCostBasisPln - matchCostBasisPln,
          "lot.remainingCostBasisPln",
        );
        if (lot.remainingAtoms === 0n) {
          q.headIndex += 1;
        }

        slices.push({ lot, takeAtoms: take, costBasisPln: matchCostBasisPln });
        remainingToSell -= take;
      }

      const sliceUnits = slices.map((s) => s.takeAtoms);
      const grossAllocations = allocateCumulativeSlices(
        ev.grossPln,
        sliceUnits,
        sellAtoms,
        "match.grossProceedsPln",
      );
      const feeAllocations = allocateCumulativeSlices(
        ev.feePln,
        sliceUnits,
        sellAtoms,
        "match.sellFeePln",
      );

      const matchIds: Id[] = [];
      let totalMatchedCost = 0n;
      for (let i = 0; i < slices.length; i++) {
        const slice = slices[i]!;
        const matchGrossPln = grossAllocations[i]!;
        const matchFeePln = feeAllocations[i]!;
        const matchNetPln = assertPgBigInt(
          matchGrossPln - matchFeePln,
          "match.netProceedsPln",
        );
        const matchGainPln = assertPgBigInt(
          matchNetPln - slice.costBasisPln,
          "match.realizedGainPln",
        );
        const matchIndex = allMatches.length;
        const matchId = `match:${ev.tradeId}:${matchIndex}`;
        matchIds.push(matchId);
        totalMatchedCost = assertPgBigInt(
          totalMatchedCost + slice.costBasisPln,
          "realized.costBasisPln",
        );

        allMatches.push({
          id: matchId,
          portfolioId: ev.portfolioId,
          instrumentId: ev.instrumentId!,
          lotId: slice.lot.id,
          buyTradeId: slice.lot.buyTradeId,
          sellTradeId: ev.tradeId,
          kind: "sell",
          matchIndex,
          acquiredAt: slice.lot.acquiredAt,
          acquiredTaxDay: slice.lot.taxDay,
          disposedAt: ev.occurredAt,
          disposedTaxDay: ev.taxDay,
          matchedQty: { atoms: slice.takeAtoms, scale: q.scale },
          fractionalQty: null,
          costBasisPln: slice.costBasisPln,
          grossProceedsPln: matchGrossPln,
          sellFeePln: matchFeePln,
          netProceedsPln: matchNetPln,
          realizedGainPln: matchGainPln,
          grossFxTableNumber: ev.fxMeta.grossFxTableNumber,
          grossFxEffectiveDay: ev.fxMeta.grossFxEffectiveDay,
          grossFxRate: ev.fxMeta.grossFxRate,
          feeFxTableNumber: ev.fxMeta.feeFxTableNumber,
          feeFxEffectiveDay: ev.fxMeta.feeFxEffectiveDay,
          feeFxRate: ev.fxMeta.feeFxRate,
          calcVersion: ev.fxMeta.calcVersion,
          fxPending: ev.fxMeta.fxPending,
        });
      }

      const sellNetPln = assertPgBigInt(
        ev.grossPln - ev.feePln,
        "realized.netProceedsPln",
      );
      const sellGainPln = assertPgBigInt(
        sellNetPln - totalMatchedCost,
        "realized.gainPln",
      );

      sellFeesPln = assertPgBigInt(sellFeesPln + ev.feePln, "totals.sellFeesPln");
      q.realizedGrossProceedsPln = assertPgBigInt(
        q.realizedGrossProceedsPln + ev.grossPln,
        "queue.realizedGrossProceedsPln",
      );
      q.realizedSellFeesPln = assertPgBigInt(
        q.realizedSellFeesPln + ev.feePln,
        "queue.realizedSellFeesPln",
      );
      q.realizedNetProceedsPln = assertPgBigInt(
        q.realizedNetProceedsPln + sellNetPln,
        "queue.realizedNetProceedsPln",
      );
      q.realizedCostBasisPln = assertPgBigInt(
        q.realizedCostBasisPln + totalMatchedCost,
        "queue.realizedCostBasisPln",
      );
      q.realizedGainPln = assertPgBigInt(
        q.realizedGainPln + sellGainPln,
        "queue.realizedGainPln",
      );

      allRealized.push({
        sellTradeId: ev.tradeId,
        portfolioId: ev.portfolioId,
        instrumentId: ev.instrumentId!,
        kind: "sell",
        disposedAt: ev.occurredAt,
        taxDay: ev.taxDay,
        quantity: { atoms: sellAtoms, scale: q.scale },
        grossProceedsPln: ev.grossPln,
        sellFeePln: ev.feePln,
        netProceedsPln: sellNetPln,
        costBasisPln: totalMatchedCost,
        gainPln: sellGainPln,
        matchIds,
        grossFxTableNumber: ev.fxMeta.grossFxTableNumber,
        grossFxEffectiveDay: ev.fxMeta.grossFxEffectiveDay,
        grossFxRate: ev.fxMeta.grossFxRate,
        feeFxTableNumber: ev.fxMeta.feeFxTableNumber,
        feeFxEffectiveDay: ev.fxMeta.feeFxEffectiveDay,
        feeFxRate: ev.fxMeta.feeFxRate,
        calcVersion: ev.fxMeta.calcVersion,
        fxPending: ev.fxMeta.fxPending,
      });
      continue;
    }

    if (ev.kind === "split") {
      const q = getOrCreateQueue(ev.portfolioId, ev.instrumentId!);
      const { n, d } = ev.splitRatio!;

      const openLots: MutableLotState[] = [];
      for (let i = q.headIndex; i < q.lots.length; i++) {
        const lot = q.lots[i]!;
        if (lot.remainingAtoms > 0n) {
          openLots.push(lot);
        }
      }

      if (openLots.length === 0) {
        if (
          ev.cashInLieu &&
          (ev.cashInLieu.proceedsPln !== 0n || ev.cashInLieu.feePln !== 0n)
        ) {
          throw new ValidationError(
            "cashInLieu cannot be applied when no open lots exist for split",
            { code: "UNEXPECTED_CASH_IN_LIEU" },
          );
        }
        continue;
      }

      let hasNonZeroLotRemainder = false;
      const lotPlan: Array<{
        readonly lot: MutableLotState;
        readonly postNum: bigint;
        readonly keptAtoms: bigint;
        readonly remNum: bigint;
      }> = [];

      for (const lot of openLots) {
        const postNum = lot.remainingAtoms * n;
        const keptAtoms = postNum / d;
        const remNum = postNum % d;
        if (remNum !== 0n) {
          hasNonZeroLotRemainder = true;
        }
        lotPlan.push({ lot, postNum, keptAtoms, remNum });
      }

      if (!hasNonZeroLotRemainder) {
        if (
          ev.cashInLieu &&
          (ev.cashInLieu.proceedsPln !== 0n || ev.cashInLieu.feePln !== 0n)
        ) {
          throw new ValidationError(
            "cashInLieu proceeds must be 0 when split leaves zero fractional remainder",
            { code: "UNEXPECTED_CASH_IN_LIEU" },
          );
        }
        for (const item of lotPlan) {
          item.lot.remainingAtoms = item.keptAtoms;
          item.lot.basisQtyAtoms = item.keptAtoms;
          item.lot.basisCostPln = item.lot.remainingCostBasisPln;
          item.lot.consumedSinceBasisAtoms = 0n;
          item.lot.allocatedSinceBasisPln = 0n;
        }
        continue;
      }

      if (!ev.cashInLieu) {
        throw new ValidationError(
          "Split produces unresolvable fractional shares; explicit cash-in-lieu or fractional adjustment event is required",
          {
            code: "UNRESOLVED_SPLIT_FRACTION",
            details: {
              portfolioId: ev.portfolioId,
              instrumentId: ev.instrumentId,
              tradeId: ev.tradeId,
              splitRatio: { n: n.toString(10), d: d.toString(10) },
              scale: q.scale,
            },
          },
        );
      }

      const cil = ev.cashInLieu;
      if (cil.fxMeta.fxPending) {
        fxPendingCount += 1;
      }

      let totalRemPool = 0n;
      const fracPool: Array<{
        readonly lot: MutableLotState;
        remUnits: bigint;
        remCostPln: bigint;
      }> = [];

      for (const item of lotPlan) {
        if (item.remNum === 0n) {
          item.lot.remainingAtoms = item.keptAtoms;
          continue;
        }
        const keptUnitsNum = item.keptAtoms * d;
        const keptCostPln =
          keptUnitsNum === 0n
            ? 0n
            : roundRatio(
                item.lot.remainingCostBasisPln * keptUnitsNum,
                item.postNum,
              );
        const fracCostPln = assertPgBigInt(
          item.lot.remainingCostBasisPln - keptCostPln,
          "split.fracCostPln",
        );
        item.lot.remainingAtoms = item.keptAtoms;
        item.lot.remainingCostBasisPln = keptCostPln;
        totalRemPool += item.remNum;
        fracPool.push({
          lot: item.lot,
          remUnits: item.remNum,
          remCostPln: fracCostPln,
        });
      }

      const extraWholeAtoms = totalRemPool / d;
      const cashInLieuUnits = totalRemPool % d;
      if (
        cashInLieuUnits === 0n &&
        (cil.proceedsPln !== 0n || cil.feePln !== 0n)
      ) {
        throw new ValidationError(
          "cashInLieu proceeds must be 0 when consolidated fractional shares leave zero remainder",
          { code: "INVALID_CASH_IN_LIEU" },
        );
      }

      if (extraWholeAtoms > 0n) {
        let unitsLeftToConsolidate = extraWholeAtoms * d;
        let consolidatedCost = 0n;
        const targetLot = fracPool[0]!.lot;
        for (const entry of fracPool) {
          if (unitsLeftToConsolidate === 0n) break;
          if (entry.remUnits <= unitsLeftToConsolidate) {
            consolidatedCost = assertPgBigInt(
              consolidatedCost + entry.remCostPln,
              "split.consolidatedCost",
            );
            unitsLeftToConsolidate -= entry.remUnits;
            entry.remUnits = 0n;
            entry.remCostPln = 0n;
          } else {
            const sliceCost = roundRatio(
              entry.remCostPln * unitsLeftToConsolidate,
              entry.remUnits,
            );
            consolidatedCost = assertPgBigInt(
              consolidatedCost + sliceCost,
              "split.consolidatedCost",
            );
            entry.remUnits -= unitsLeftToConsolidate;
            entry.remCostPln = assertPgBigInt(
              entry.remCostPln - sliceCost,
              "split.remainingFracCost",
            );
            unitsLeftToConsolidate = 0n;
          }
        }
        targetLot.remainingAtoms += extraWholeAtoms;
        targetLot.remainingCostBasisPln = assertPgBigInt(
          targetLot.remainingCostBasisPln + consolidatedCost,
          "lot.remainingCostBasisPln",
        );
      }

      // Rebase open lots and advance queue head past any fully liquidated lots
      for (const item of lotPlan) {
        if (item.lot.remainingAtoms > 0n) {
          item.lot.basisQtyAtoms = item.lot.remainingAtoms;
          item.lot.basisCostPln = item.lot.remainingCostBasisPln;
          item.lot.consumedSinceBasisAtoms = 0n;
          item.lot.allocatedSinceBasisPln = 0n;
        }
      }
      while (q.headIndex < q.lots.length && q.lots[q.headIndex]!.remainingAtoms === 0n) {
        q.headIndex += 1;
      }

      const cilEntries = fracPool.filter((e) => e.remUnits > 0n);
      if (cilEntries.length > 0 && cashInLieuUnits > 0n) {
        const cilUnitsList = cilEntries.map((e) => e.remUnits);
        const grossAllocations = allocateCumulativeSlices(
          cil.proceedsPln,
          cilUnitsList,
          cashInLieuUnits,
          "cashInLieu.grossProceedsPln",
        );
        const feeAllocations = allocateCumulativeSlices(
          cil.feePln,
          cilUnitsList,
          cashInLieuUnits,
          "cashInLieu.sellFeePln",
        );

        const matchIds: Id[] = [];
        let totalCilCost = 0n;
        for (let i = 0; i < cilEntries.length; i++) {
          const entry = cilEntries[i]!;
          const matchGrossPln = grossAllocations[i]!;
          const matchFeePln = feeAllocations[i]!;
          const matchNetPln = assertPgBigInt(
            matchGrossPln - matchFeePln,
            "cashInLieu.netProceedsPln",
          );
          const matchGainPln = assertPgBigInt(
            matchNetPln - entry.remCostPln,
            "cashInLieu.realizedGainPln",
          );
          const matchIndex = allMatches.length;
          const matchId = `match:${ev.tradeId}:${matchIndex}`;
          matchIds.push(matchId);
          totalCilCost = assertPgBigInt(
            totalCilCost + entry.remCostPln,
            "cashInLieu.totalCost",
          );

          allMatches.push({
            id: matchId,
            portfolioId: ev.portfolioId,
            instrumentId: ev.instrumentId!,
            lotId: entry.lot.id,
            buyTradeId: entry.lot.buyTradeId,
            sellTradeId: ev.tradeId,
            kind: "cash_in_lieu",
            matchIndex,
            acquiredAt: entry.lot.acquiredAt,
            acquiredTaxDay: entry.lot.taxDay,
            disposedAt: ev.occurredAt,
            disposedTaxDay: ev.taxDay,
            matchedQty: { atoms: 0n, scale: q.scale },
            fractionalQty: { n: entry.remUnits, d, scale: q.scale },
            costBasisPln: entry.remCostPln,
            grossProceedsPln: matchGrossPln,
            sellFeePln: matchFeePln,
            netProceedsPln: matchNetPln,
            realizedGainPln: matchGainPln,
            grossFxTableNumber: cil.fxMeta.grossFxTableNumber,
            grossFxEffectiveDay: cil.fxMeta.grossFxEffectiveDay,
            grossFxRate: cil.fxMeta.grossFxRate,
            feeFxTableNumber: cil.fxMeta.feeFxTableNumber,
            feeFxEffectiveDay: cil.fxMeta.feeFxEffectiveDay,
            feeFxRate: cil.fxMeta.feeFxRate,
            calcVersion: cil.fxMeta.calcVersion,
            fxPending: cil.fxMeta.fxPending,
          });
        }

        const cilNetPln = assertPgBigInt(
          cil.proceedsPln - cil.feePln,
          "cashInLieu.netProceedsPln",
        );
        const cilGainPln = assertPgBigInt(
          cilNetPln - totalCilCost,
          "cashInLieu.gainPln",
        );
        sellFeesPln = assertPgBigInt(sellFeesPln + cil.feePln, "totals.sellFeesPln");
        q.realizedGrossProceedsPln = assertPgBigInt(
          q.realizedGrossProceedsPln + cil.proceedsPln,
          "queue.realizedGrossProceedsPln",
        );
        q.realizedSellFeesPln = assertPgBigInt(
          q.realizedSellFeesPln + cil.feePln,
          "queue.realizedSellFeesPln",
        );
        q.realizedNetProceedsPln = assertPgBigInt(
          q.realizedNetProceedsPln + cilNetPln,
          "queue.realizedNetProceedsPln",
        );
        q.realizedCostBasisPln = assertPgBigInt(
          q.realizedCostBasisPln + totalCilCost,
          "queue.realizedCostBasisPln",
        );
        q.realizedGainPln = assertPgBigInt(
          q.realizedGainPln + cilGainPln,
          "queue.realizedGainPln",
        );

        allRealized.push({
          sellTradeId: ev.tradeId,
          portfolioId: ev.portfolioId,
          instrumentId: ev.instrumentId!,
          kind: "cash_in_lieu",
          disposedAt: ev.occurredAt,
          taxDay: ev.taxDay,
          quantity: { atoms: 0n, scale: q.scale },
          grossProceedsPln: cil.proceedsPln,
          sellFeePln: cil.feePln,
          netProceedsPln: cilNetPln,
          costBasisPln: totalCilCost,
          gainPln: cilGainPln,
          matchIds,
          grossFxTableNumber: cil.fxMeta.grossFxTableNumber,
          grossFxEffectiveDay: cil.fxMeta.grossFxEffectiveDay,
          grossFxRate: cil.fxMeta.grossFxRate,
          feeFxTableNumber: cil.fxMeta.feeFxTableNumber,
          feeFxEffectiveDay: cil.fxMeta.feeFxEffectiveDay,
          feeFxRate: cil.fxMeta.feeFxRate,
          calcVersion: cil.fxMeta.calcVersion,
          fxPending: cil.fxMeta.fxPending,
        });
      }
      continue;
    }

    if (ev.kind === "fee") {
      standaloneFeesPln = assertPgBigInt(
        standaloneFeesPln + ev.feePln,
        "totals.standaloneFeesPln",
      );
      allFees.push({
        tradeId: ev.tradeId,
        portfolioId: ev.portfolioId,
        instrumentId: ev.instrumentId,
        occurredAt: ev.occurredAt,
        sequence: ev.sequence,
        taxDay: ev.taxDay,
        amountPln: ev.feePln,
        feeFxTableNumber: ev.fxMeta.feeFxTableNumber,
        feeFxEffectiveDay: ev.fxMeta.feeFxEffectiveDay,
        feeFxRate: ev.fxMeta.feeFxRate,
        calcVersion: ev.fxMeta.calcVersion,
        fxPending: ev.fxMeta.fxPending,
      });
    }
    // dividend, deposit, withdrawal leave FIFO lot quantities & cost basis untouched.
  }

  const lots: Lot[] = allLots.map((l) => ({
    id: l.id,
    portfolioId: l.portfolioId,
    instrumentId: l.instrumentId,
    buyTradeId: l.buyTradeId,
    acquiredAt: l.acquiredAt,
    acquiredSequence: l.acquiredSequence,
    taxDay: l.taxDay,
    originalQty: { atoms: l.originalAtoms, scale: l.scale },
    basisQty: { atoms: l.basisQtyAtoms, scale: l.scale },
    remainingQty: { atoms: l.remainingAtoms, scale: l.scale },
    buyGrossPln: l.buyGrossPln,
    buyFeePln: l.buyFeePln,
    costBasisPln: l.costBasisPln,
    basisCostPln: l.basisCostPln,
    remainingCostBasisPln: l.remainingCostBasisPln,
    grossFxTableNumber: l.fxMeta.grossFxTableNumber,
    grossFxEffectiveDay: l.fxMeta.grossFxEffectiveDay,
    grossFxRate: l.fxMeta.grossFxRate,
    feeFxTableNumber: l.fxMeta.feeFxTableNumber,
    feeFxEffectiveDay: l.fxMeta.feeFxEffectiveDay,
    feeFxRate: l.fxMeta.feeFxRate,
    calcVersion: l.fxMeta.calcVersion,
    fxPending: l.fxMeta.fxPending,
    closed: l.remainingAtoms === 0n,
  }));

  const positions: QueueSummary[] = [];
  let openCostBasisPln = 0n;
  let realizedGrossProceedsPln = 0n;
  let realizedSellFeesPln = 0n;
  let realizedNetProceedsPln = 0n;
  let realizedCostBasisPln = 0n;
  let realizedGainPln = 0n;

  for (const q of [...queues.values()].sort(
    (a, b) =>
      a.portfolioId.localeCompare(b.portfolioId) ||
      a.instrumentId.localeCompare(b.instrumentId),
  )) {
    let remAtoms = 0n;
    let remCost = 0n;
    for (const lot of q.lots) {
      remAtoms += lot.remainingAtoms;
      remCost = assertPgBigInt(
        remCost + lot.remainingCostBasisPln,
        "queue.remainingCostBasisPln",
      );
    }
    openCostBasisPln = assertPgBigInt(
      openCostBasisPln + remCost,
      "totals.openCostBasisPln",
    );
    realizedGrossProceedsPln = assertPgBigInt(
      realizedGrossProceedsPln + q.realizedGrossProceedsPln,
      "totals.realizedGrossProceedsPln",
    );
    realizedSellFeesPln = assertPgBigInt(
      realizedSellFeesPln + q.realizedSellFeesPln,
      "totals.realizedSellFeesPln",
    );
    realizedNetProceedsPln = assertPgBigInt(
      realizedNetProceedsPln + q.realizedNetProceedsPln,
      "totals.realizedNetProceedsPln",
    );
    realizedCostBasisPln = assertPgBigInt(
      realizedCostBasisPln + q.realizedCostBasisPln,
      "totals.realizedCostBasisPln",
    );
    realizedGainPln = assertPgBigInt(
      realizedGainPln + q.realizedGainPln,
      "totals.realizedGainPln",
    );

    positions.push({
      portfolioId: q.portfolioId,
      instrumentId: q.instrumentId,
      remainingQty: { atoms: remAtoms, scale: q.scale },
      remainingCostBasisPln: remCost,
      realizedGrossProceedsPln: q.realizedGrossProceedsPln,
      realizedSellFeesPln: q.realizedSellFeesPln,
      realizedNetProceedsPln: q.realizedNetProceedsPln,
      realizedCostBasisPln: q.realizedCostBasisPln,
      realizedGainPln: q.realizedGainPln,
    });
  }

  return {
    lots,
    matches: allMatches,
    realized: allRealized,
    fees: allFees,
    positions,
    totals: {
      openCostBasisPln,
      realizedGrossProceedsPln,
      realizedSellFeesPln,
      realizedNetProceedsPln,
      realizedCostBasisPln,
      realizedGainPln,
      buyFeesPln,
      sellFeesPln,
      standaloneFeesPln,
      fxPendingCount,
    },
  };
}

/**
 * Convenience helper converting PLN-denominated `TradeRecord[]` directly into
 * `PricedTrade[]` (rejecting any non-PLN amounts so FX conversion is never
 * bypassed silently).
 */
export function pricePlnTrades(
  trades: readonly TradeRecord[],
): PricedTrade[] {
  return trades.map((t) => {
    let grossPln = 0n;
    if (t.gross !== null) {
      const ccy = normalizeCurrency(t.gross.currency);
      if (ccy !== "PLN") {
        throw new ValidationError(
          `Trade ${t.id} gross currency ${ccy} requires FX tax pricing before FIFO`,
          { code: "FX_REQUIRED", details: { tradeId: t.id, currency: ccy } },
        );
      }
      grossPln = t.gross.minor;
    }

    let feePln = 0n;
    if (t.fee !== null) {
      const ccy = normalizeCurrency(t.fee.currency);
      if (ccy !== "PLN") {
        throw new ValidationError(
          `Trade ${t.id} fee currency ${ccy} requires FX tax pricing before FIFO`,
          { code: "FX_REQUIRED", details: { tradeId: t.id, currency: ccy } },
        );
      }
      feePln = t.fee.minor;
    }

    return {
      ...t,
      instrument: t.instrumentId,
      grossPln,
      feePln,
    };
  });
}

interface LotRunDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly portfolio_id: string;
  readonly generation: number;
  readonly is_current: boolean;
  readonly reason: LotRunReason;
  readonly trigger_trade_id: string | null;
  readonly calc_version: string;
  readonly fx_pending_count: number;
  readonly event_count: number;
  readonly lot_count: number;
  readonly match_count: number;
  readonly superseded_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface LotDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly run_id: string;
  readonly recalc_generation: number;
  readonly is_current: boolean;
  readonly portfolio_id: string;
  readonly instrument_id: string;
  readonly buy_trade_id: string;
  readonly lot_index: number;
  readonly acquired_at: Date | string;
  readonly acquired_sequence: number;
  readonly tax_day: string;
  readonly original_qty_atoms: string;
  readonly basis_qty_atoms: string;
  readonly remaining_qty_atoms: string;
  readonly qty_scale: number;
  readonly buy_gross_pln: string;
  readonly buy_fee_pln: string;
  readonly cost_basis_pln: string;
  readonly basis_cost_pln: string;
  readonly remaining_cost_basis_pln: string;
  readonly gross_fx_table_number: string | null;
  readonly gross_fx_effective_day: string | null;
  readonly gross_fx_rate_n: string | null;
  readonly gross_fx_rate_d: string | null;
  readonly fee_fx_table_number: string | null;
  readonly fee_fx_effective_day: string | null;
  readonly fee_fx_rate_n: string | null;
  readonly fee_fx_rate_d: string | null;
  readonly calc_version: string;
  readonly fx_pending: boolean;
  readonly superseded_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface LotMatchDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly run_id: string;
  readonly recalc_generation: number;
  readonly is_current: boolean;
  readonly portfolio_id: string;
  readonly instrument_id: string;
  readonly lot_id: string;
  readonly buy_trade_id: string;
  readonly sell_trade_id: string;
  readonly match_kind: LotMatchKind;
  readonly match_index: number;
  readonly acquired_at: Date | string;
  readonly acquired_tax_day: string;
  readonly disposed_at: Date | string;
  readonly disposed_tax_day: string;
  readonly matched_qty_atoms: string;
  readonly qty_scale: number;
  readonly fractional_num: string | null;
  readonly fractional_den: string | null;
  readonly cost_basis_pln: string;
  readonly gross_proceeds_pln: string;
  readonly sell_fee_pln: string;
  readonly net_proceeds_pln: string;
  readonly realized_gain_pln: string;
  readonly gross_fx_table_number: string | null;
  readonly gross_fx_effective_day: string | null;
  readonly gross_fx_rate_n: string | null;
  readonly gross_fx_rate_d: string | null;
  readonly fee_fx_table_number: string | null;
  readonly fee_fx_effective_day: string | null;
  readonly fee_fx_rate_n: string | null;
  readonly fee_fx_rate_d: string | null;
  readonly calc_version: string;
  readonly fx_pending: boolean;
  readonly superseded_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

function mapRatioFromDb(n: string | null, d: string | null): Ratio | null {
  return n !== null && d !== null ? { n: BigInt(n), d: BigInt(d) } : null;
}

function mapLotRunRow(row: LotRunDbRow): LotRunRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    portfolioId: row.portfolio_id,
    generation: Number(row.generation),
    isCurrent: Boolean(row.is_current),
    reason: row.reason,
    triggerTradeId: row.trigger_trade_id,
    calcVersion: row.calc_version,
    fxPendingCount: Number(row.fx_pending_count),
    eventCount: Number(row.event_count),
    lotCount: Number(row.lot_count),
    matchCount: Number(row.match_count),
    supersededAt: row.superseded_at ? normalizeTradeInstant(row.superseded_at) : null,
    createdAt: normalizeTradeInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

function mapLotRow(row: LotDbRow): PersistedLotRecord {
  const scale = Number(row.qty_scale);
  const remainingAtoms = BigInt(row.remaining_qty_atoms);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    runId: row.run_id,
    recalcGeneration: Number(row.recalc_generation),
    isCurrent: Boolean(row.is_current),
    portfolioId: row.portfolio_id,
    instrumentId: row.instrument_id,
    buyTradeId: row.buy_trade_id,
    lotIndex: Number(row.lot_index),
    acquiredAt: normalizeTradeInstant(row.acquired_at),
    acquiredSequence: Number(row.acquired_sequence),
    taxDay: assertIsoDay(String(row.tax_day).slice(0, 10)),
    originalQty: { atoms: BigInt(row.original_qty_atoms), scale },
    basisQty: { atoms: BigInt(row.basis_qty_atoms), scale },
    remainingQty: { atoms: remainingAtoms, scale },
    buyGrossPln: BigInt(row.buy_gross_pln),
    buyFeePln: BigInt(row.buy_fee_pln),
    costBasisPln: BigInt(row.cost_basis_pln),
    basisCostPln: BigInt(row.basis_cost_pln),
    remainingCostBasisPln: BigInt(row.remaining_cost_basis_pln),
    grossFxTableNumber: row.gross_fx_table_number,
    grossFxEffectiveDay: row.gross_fx_effective_day
      ? assertIsoDay(String(row.gross_fx_effective_day).slice(0, 10))
      : null,
    grossFxRate: mapRatioFromDb(row.gross_fx_rate_n, row.gross_fx_rate_d),
    feeFxTableNumber: row.fee_fx_table_number,
    feeFxEffectiveDay: row.fee_fx_effective_day
      ? assertIsoDay(String(row.fee_fx_effective_day).slice(0, 10))
      : null,
    feeFxRate: mapRatioFromDb(row.fee_fx_rate_n, row.fee_fx_rate_d),
    calcVersion: row.calc_version,
    fxPending: Boolean(row.fx_pending),
    closed: remainingAtoms === 0n,
    supersededAt: row.superseded_at ? normalizeTradeInstant(row.superseded_at) : null,
    createdAt: normalizeTradeInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

function mapLotMatchRow(row: LotMatchDbRow): PersistedLotMatchRecord {
  const scale = Number(row.qty_scale);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    runId: row.run_id,
    recalcGeneration: Number(row.recalc_generation),
    isCurrent: Boolean(row.is_current),
    portfolioId: row.portfolio_id,
    instrumentId: row.instrument_id,
    lotId: row.lot_id,
    buyTradeId: row.buy_trade_id,
    sellTradeId: row.sell_trade_id,
    kind: row.match_kind,
    matchIndex: Number(row.match_index),
    acquiredAt: normalizeTradeInstant(row.acquired_at),
    acquiredTaxDay: assertIsoDay(String(row.acquired_tax_day).slice(0, 10)),
    disposedAt: normalizeTradeInstant(row.disposed_at),
    disposedTaxDay: assertIsoDay(String(row.disposed_tax_day).slice(0, 10)),
    matchedQty: { atoms: BigInt(row.matched_qty_atoms), scale },
    fractionalQty:
      row.fractional_num !== null && row.fractional_den !== null
        ? {
            n: BigInt(row.fractional_num),
            d: BigInt(row.fractional_den),
            scale,
          }
        : null,
    costBasisPln: BigInt(row.cost_basis_pln),
    grossProceedsPln: BigInt(row.gross_proceeds_pln),
    sellFeePln: BigInt(row.sell_fee_pln),
    netProceedsPln: BigInt(row.net_proceeds_pln),
    realizedGainPln: BigInt(row.realized_gain_pln),
    grossFxTableNumber: row.gross_fx_table_number,
    grossFxEffectiveDay: row.gross_fx_effective_day
      ? assertIsoDay(String(row.gross_fx_effective_day).slice(0, 10))
      : null,
    grossFxRate: mapRatioFromDb(row.gross_fx_rate_n, row.gross_fx_rate_d),
    feeFxTableNumber: row.fee_fx_table_number,
    feeFxEffectiveDay: row.fee_fx_effective_day
      ? assertIsoDay(String(row.fee_fx_effective_day).slice(0, 10))
      : null,
    feeFxRate: mapRatioFromDb(row.fee_fx_rate_n, row.fee_fx_rate_d),
    calcVersion: row.calc_version,
    fxPending: Boolean(row.fx_pending),
    supersededAt: row.superseded_at ? normalizeTradeInstant(row.superseded_at) : null,
    createdAt: normalizeTradeInstant(row.created_at),
    revision: BigInt(row.revision),
  };
}

/**
 * Deterministically recomputes a portfolio's FIFO tax lots and matches under
 * an exclusive `SELECT ... FOR UPDATE` portfolio row lock, preserving all prior
 * recalculation generations (`is_current = false`) as immutable match history.
 */
export async function recomputePortfolioLots(
  tx: Tx,
  portfolioId: Id,
  pricedTrades: readonly PricedTrade[],
  options: RecomputePortfolioLotsOptions = {},
): Promise<RecomputedPortfolioLotsResult> {
  if (!isUuid(portfolioId)) {
    throw new ValidationError("Invalid portfolioId: expected UUID", {
      code: "INVALID_PORTFOLIO_ID",
    });
  }

  const reason: LotRunReason = options.reason ?? "initial";
  if (!LOT_RUN_REASON_SET.has(reason)) {
    throw new ValidationError(`Invalid lot run reason: "${String(reason)}"`, {
      code: "INVALID_LOT_RUN_REASON",
    });
  }

  let triggerTradeId: Id | null = null;
  if (options.triggerTradeId !== undefined && options.triggerTradeId !== null) {
    if (!isUuid(options.triggerTradeId)) {
      throw new ValidationError("Invalid triggerTradeId: expected UUID", {
        code: "INVALID_TRADE_ID",
      });
    }
    triggerTradeId = options.triggerTradeId;
  }

  const calcVersion = (options.calcVersion ?? DEFAULT_LOT_CALC_VERSION).trim();
  if (calcVersion.length === 0 || calcVersion.length > 64) {
    throw new ValidationError("calcVersion must be between 1 and 64 characters", {
      code: "INVALID_CALC_VERSION",
    });
  }

  const client = getQueryClient(tx);

  // Enforce writer role before taking locks or executing recomputation
  const roleRes = await client.query(`SELECT app_rls.ctx_role() AS role`);
  const role = (roleRes.rows[0] as { role?: string | null } | undefined)?.role ?? null;
  if (!isRole(role) || (role !== "owner" && role !== "member")) {
    throw new ForbiddenError(
      "Viewers cannot recompute portfolio FIFO lots",
      { code: "FORBIDDEN" },
    );
  }

  // 1. Strict lock ordering: lock parent portfolio row first (FOR UPDATE)
  const portRes = await client.query(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility
     FROM public.portfolios
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [portfolioId],
  );
  const portfolioRow = portRes.rows[0] as
    | {
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
      }
    | undefined;
  if (!portfolioRow) {
    throw new NotFoundError("Portfolio not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  // 2. Validate that all priced trades belong to this portfolio and carry UUIDs
  for (const ev of pricedTrades) {
    if (ev.status !== undefined && ev.status !== "active") {
      continue;
    }
    if (ev.portfolioId !== portfolioId) {
      throw new ValidationError(
        "All pricedTrades must belong to the target portfolio",
        {
          code: "PORTFOLIO_MISMATCH",
          details: { expectedPortfolioId: portfolioId, actualPortfolioId: ev.portfolioId },
        },
      );
    }
    if (!ev.id || !isUuid(ev.id)) {
      throw new ValidationError(
        "Persisted FIFO recomputation requires valid UUID id on every trade",
        { code: "INVALID_TRADE_ID" },
      );
    }
    if (ev.kind === "buy" || ev.kind === "sell" || ev.kind === "split") {
      const { instrumentId } = resolveInstrumentIdentity(ev);
      if (!instrumentId || !isUuid(instrumentId)) {
        throw new ValidationError(
          "Persisted FIFO recomputation requires valid UUID instrumentId on buy/sell/split trades",
          { code: "INVALID_INSTRUMENT_ID" },
        );
      }
    }
  }

  // 3. Compute deterministic FIFO book BEFORE mutating any database rows
  const rawBook = fifo(pricedTrades);

  // 4. Lock current lot_runs row(s) and allocate next monotonic generation
  await client.query(
    `SELECT id
     FROM public.lot_runs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND portfolio_id = $3::uuid
       AND is_current = true
     FOR UPDATE`,
    [portfolioRow.workspace_id, portfolioRow.scope_id, portfolioId],
  );

  const maxGenRes = await client.query(
    `SELECT COALESCE(MAX(generation), 0)::integer AS max_gen
     FROM public.lot_runs
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND portfolio_id = $3::uuid`,
    [portfolioRow.workspace_id, portfolioRow.scope_id, portfolioId],
  );
  const nextGeneration =
    Number((maxGenRes.rows[0] as { max_gen: number } | undefined)?.max_gen ?? 0) + 1;

  // 5. Mark prior current generation rows historical (NEVER deleting match history)
  await client.query(
    `UPDATE public.lot_matches
     SET is_current = false,
         superseded_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND portfolio_id = $3::uuid
       AND is_current = true`,
    [portfolioRow.workspace_id, portfolioRow.scope_id, portfolioId],
  );

  await client.query(
    `UPDATE public.lots
     SET is_current = false,
         superseded_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND portfolio_id = $3::uuid
       AND is_current = true`,
    [portfolioRow.workspace_id, portfolioRow.scope_id, portfolioId],
  );

  await client.query(
    `UPDATE public.lot_runs
     SET is_current = false,
         superseded_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND portfolio_id = $3::uuid
       AND is_current = true`,
    [portfolioRow.workspace_id, portfolioRow.scope_id, portfolioId],
  );

  // 6. Insert new recalculation run header
  const runId = globalThis.crypto.randomUUID();
  const activeEventCount = pricedTrades.filter(
    (ev) => ev.status === undefined || ev.status === "active",
  ).length;

  await client.query(
    `INSERT INTO public.lot_runs (
       id, workspace_id, scope_id, owner_user_id, visibility,
       portfolio_id, generation, is_current, reason, trigger_trade_id,
       calc_version, fx_pending_count, event_count, lot_count, match_count
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
       $6::uuid, $7::integer, true, $8::text, $9::uuid,
       $10::text, $11::integer, $12::integer, $13::integer, $14::integer
     )`,
    [
      runId,
      portfolioRow.workspace_id,
      portfolioRow.scope_id,
      portfolioRow.owner_user_id,
      portfolioRow.visibility,
      portfolioId,
      nextGeneration,
      reason,
      triggerTradeId,
      calcVersion,
      rawBook.totals.fxPendingCount,
      activeEventCount,
      rawBook.lots.length,
      rawBook.matches.length,
    ],
  );

  // 7. Insert new lots (batch UNNEST) and map pure lot IDs -> persisted DB UUIDs
  const lotUuidMap = new Map<string, string>();
  const persistedLots: Lot[] = [];

  if (rawBook.lots.length > 0) {
    const lotIds: string[] = [];
    const instrumentIds: string[] = [];
    const buyTradeIds: string[] = [];
    const lotIndices: number[] = [];
    const acquiredAts: string[] = [];
    const acquiredSequences: number[] = [];
    const taxDays: string[] = [];
    const originalAtoms: string[] = [];
    const basisAtoms: string[] = [];
    const remainingAtoms: string[] = [];
    const qtyScales: number[] = [];
    const buyGrossPlns: string[] = [];
    const buyFeePlns: string[] = [];
    const costBasisPlns: string[] = [];
    const basisCostPlns: string[] = [];
    const remainingCostPlns: string[] = [];
    const grossFxTables: (string | null)[] = [];
    const grossFxDays: (string | null)[] = [];
    const grossFxNs: (string | null)[] = [];
    const grossFxDs: (string | null)[] = [];
    const feeFxTables: (string | null)[] = [];
    const feeFxDays: (string | null)[] = [];
    const feeFxNs: (string | null)[] = [];
    const feeFxDs: (string | null)[] = [];
    const calcVersions: string[] = [];
    const fxPendings: boolean[] = [];

    for (let i = 0; i < rawBook.lots.length; i++) {
      const lot = rawBook.lots[i]!;
      const dbLotId = globalThis.crypto.randomUUID();
      lotUuidMap.set(lot.id, dbLotId);
      persistedLots.push({ ...lot, id: dbLotId });

      lotIds.push(dbLotId);
      instrumentIds.push(lot.instrumentId);
      buyTradeIds.push(lot.buyTradeId);
      lotIndices.push(0);
      acquiredAts.push(lot.acquiredAt);
      acquiredSequences.push(lot.acquiredSequence);
      taxDays.push(lot.taxDay);
      originalAtoms.push(lot.originalQty.atoms.toString(10));
      basisAtoms.push(lot.basisQty.atoms.toString(10));
      remainingAtoms.push(lot.remainingQty.atoms.toString(10));
      qtyScales.push(lot.remainingQty.scale);
      buyGrossPlns.push(lot.buyGrossPln.toString(10));
      buyFeePlns.push(lot.buyFeePln.toString(10));
      costBasisPlns.push(lot.costBasisPln.toString(10));
      basisCostPlns.push(lot.basisCostPln.toString(10));
      remainingCostPlns.push(lot.remainingCostBasisPln.toString(10));
      grossFxTables.push(lot.grossFxTableNumber);
      grossFxDays.push(lot.grossFxEffectiveDay);
      grossFxNs.push(lot.grossFxRate ? lot.grossFxRate.n.toString(10) : null);
      grossFxDs.push(lot.grossFxRate ? lot.grossFxRate.d.toString(10) : null);
      feeFxTables.push(lot.feeFxTableNumber);
      feeFxDays.push(lot.feeFxEffectiveDay);
      feeFxNs.push(lot.feeFxRate ? lot.feeFxRate.n.toString(10) : null);
      feeFxDs.push(lot.feeFxRate ? lot.feeFxRate.d.toString(10) : null);
      calcVersions.push(lot.calcVersion);
      fxPendings.push(lot.fxPending);
    }

    await client.query(
      `INSERT INTO public.lots (
         id, workspace_id, scope_id, owner_user_id, visibility,
         run_id, recalc_generation, is_current, portfolio_id,
         instrument_id, buy_trade_id, lot_index,
         acquired_at, acquired_sequence, tax_day,
         original_qty_atoms, basis_qty_atoms, remaining_qty_atoms, qty_scale,
         buy_gross_pln, buy_fee_pln, cost_basis_pln, basis_cost_pln, remaining_cost_basis_pln,
         gross_fx_table_number, gross_fx_effective_day, gross_fx_rate_n, gross_fx_rate_d,
         fee_fx_table_number, fee_fx_effective_day, fee_fx_rate_n, fee_fx_rate_d,
         calc_version, fx_pending
       )
       SELECT
         t.id, $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::integer, true, $7::uuid,
         t.instrument_id, t.buy_trade_id, t.lot_index,
         t.acquired_at, t.acquired_sequence, t.tax_day,
         t.original_qty_atoms, t.basis_qty_atoms, t.remaining_qty_atoms, t.qty_scale,
         t.buy_gross_pln, t.buy_fee_pln, t.cost_basis_pln, t.basis_cost_pln, t.remaining_cost_basis_pln,
         t.gross_fx_table_number, t.gross_fx_effective_day, t.gross_fx_rate_n, t.gross_fx_rate_d,
         t.fee_fx_table_number, t.fee_fx_effective_day, t.fee_fx_rate_n, t.fee_fx_rate_d,
         t.calc_version, t.fx_pending
       FROM unnest(
         $8::uuid[], $9::uuid[], $10::uuid[], $11::integer[],
         $12::timestamptz[], $13::integer[], $14::date[],
         $15::numeric(78,0)[], $16::numeric(78,0)[], $17::numeric(78,0)[], $18::smallint[],
         $19::bigint[], $20::bigint[], $21::bigint[], $22::bigint[], $23::bigint[],
         $24::text[], $25::date[], $26::numeric(78,0)[], $27::numeric(78,0)[],
         $28::text[], $29::date[], $30::numeric(78,0)[], $31::numeric(78,0)[],
         $32::text[], $33::boolean[]
       ) AS t(
         id, instrument_id, buy_trade_id, lot_index,
         acquired_at, acquired_sequence, tax_day,
         original_qty_atoms, basis_qty_atoms, remaining_qty_atoms, qty_scale,
         buy_gross_pln, buy_fee_pln, cost_basis_pln, basis_cost_pln, remaining_cost_basis_pln,
         gross_fx_table_number, gross_fx_effective_day, gross_fx_rate_n, gross_fx_rate_d,
         fee_fx_table_number, fee_fx_effective_day, fee_fx_rate_n, fee_fx_rate_d,
         calc_version, fx_pending
       )`,
      [
        portfolioRow.workspace_id,
        portfolioRow.scope_id,
        portfolioRow.owner_user_id,
        portfolioRow.visibility,
        runId,
        nextGeneration,
        portfolioId,
        lotIds,
        instrumentIds,
        buyTradeIds,
        lotIndices,
        acquiredAts,
        acquiredSequences,
        taxDays,
        originalAtoms,
        basisAtoms,
        remainingAtoms,
        qtyScales,
        buyGrossPlns,
        buyFeePlns,
        costBasisPlns,
        basisCostPlns,
        remainingCostPlns,
        grossFxTables,
        grossFxDays,
        grossFxNs,
        grossFxDs,
        feeFxTables,
        feeFxDays,
        feeFxNs,
        feeFxDs,
        calcVersions,
        fxPendings,
      ],
    );
  }

  // 8. Insert new lot matches (batch UNNEST)
  const matchUuidMap = new Map<string, string>();
  const persistedMatches: LotMatch[] = [];

  if (rawBook.matches.length > 0) {
    const matchIds: string[] = [];
    const instrumentIds: string[] = [];
    const lotIds: string[] = [];
    const buyTradeIds: string[] = [];
    const sellTradeIds: string[] = [];
    const matchKinds: string[] = [];
    const matchIndices: number[] = [];
    const acquiredAts: string[] = [];
    const acquiredTaxDays: string[] = [];
    const disposedAts: string[] = [];
    const disposedTaxDays: string[] = [];
    const matchedAtoms: string[] = [];
    const qtyScales: number[] = [];
    const fracNums: (string | null)[] = [];
    const fracDens: (string | null)[] = [];
    const costBasisPlns: string[] = [];
    const grossProceedsPlns: string[] = [];
    const sellFeePlns: string[] = [];
    const netProceedsPlns: string[] = [];
    const realizedGainPlns: string[] = [];
    const grossFxTables: (string | null)[] = [];
    const grossFxDays: (string | null)[] = [];
    const grossFxNs: (string | null)[] = [];
    const grossFxDs: (string | null)[] = [];
    const feeFxTables: (string | null)[] = [];
    const feeFxDays: (string | null)[] = [];
    const feeFxNs: (string | null)[] = [];
    const feeFxDs: (string | null)[] = [];
    const calcVersions: string[] = [];
    const fxPendings: boolean[] = [];

    for (const m of rawBook.matches) {
      const dbMatchId = globalThis.crypto.randomUUID();
      const dbLotId = lotUuidMap.get(m.lotId)!;
      matchUuidMap.set(m.id, dbMatchId);
      persistedMatches.push({ ...m, id: dbMatchId, lotId: dbLotId });

      matchIds.push(dbMatchId);
      instrumentIds.push(m.instrumentId);
      lotIds.push(dbLotId);
      buyTradeIds.push(m.buyTradeId);
      sellTradeIds.push(m.sellTradeId);
      matchKinds.push(m.kind);
      matchIndices.push(m.matchIndex);
      acquiredAts.push(m.acquiredAt);
      acquiredTaxDays.push(m.acquiredTaxDay);
      disposedAts.push(m.disposedAt);
      disposedTaxDays.push(m.disposedTaxDay);
      matchedAtoms.push(m.matchedQty.atoms.toString(10));
      qtyScales.push(m.matchedQty.scale);
      fracNums.push(m.fractionalQty ? m.fractionalQty.n.toString(10) : null);
      fracDens.push(m.fractionalQty ? m.fractionalQty.d.toString(10) : null);
      costBasisPlns.push(m.costBasisPln.toString(10));
      grossProceedsPlns.push(m.grossProceedsPln.toString(10));
      sellFeePlns.push(m.sellFeePln.toString(10));
      netProceedsPlns.push(m.netProceedsPln.toString(10));
      realizedGainPlns.push(m.realizedGainPln.toString(10));
      grossFxTables.push(m.grossFxTableNumber);
      grossFxDays.push(m.grossFxEffectiveDay);
      grossFxNs.push(m.grossFxRate ? m.grossFxRate.n.toString(10) : null);
      grossFxDs.push(m.grossFxRate ? m.grossFxRate.d.toString(10) : null);
      feeFxTables.push(m.feeFxTableNumber);
      feeFxDays.push(m.feeFxEffectiveDay);
      feeFxNs.push(m.feeFxRate ? m.feeFxRate.n.toString(10) : null);
      feeFxDs.push(m.feeFxRate ? m.feeFxRate.d.toString(10) : null);
      calcVersions.push(m.calcVersion);
      fxPendings.push(m.fxPending);
    }

    await client.query(
      `INSERT INTO public.lot_matches (
         id, workspace_id, scope_id, owner_user_id, visibility,
         run_id, recalc_generation, is_current, portfolio_id,
         instrument_id, lot_id, buy_trade_id, sell_trade_id,
         match_kind, match_index,
         acquired_at, acquired_tax_day, disposed_at, disposed_tax_day,
         matched_qty_atoms, qty_scale, fractional_num, fractional_den,
         cost_basis_pln, gross_proceeds_pln, sell_fee_pln, net_proceeds_pln, realized_gain_pln,
         gross_fx_table_number, gross_fx_effective_day, gross_fx_rate_n, gross_fx_rate_d,
         fee_fx_table_number, fee_fx_effective_day, fee_fx_rate_n, fee_fx_rate_d,
         calc_version, fx_pending
       )
       SELECT
         t.id, $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::integer, true, $7::uuid,
         t.instrument_id, t.lot_id, t.buy_trade_id, t.sell_trade_id,
         t.match_kind, t.match_index,
         t.acquired_at, t.acquired_tax_day, t.disposed_at, t.disposed_tax_day,
         t.matched_qty_atoms, t.qty_scale, t.fractional_num, t.fractional_den,
         t.cost_basis_pln, t.gross_proceeds_pln, t.sell_fee_pln, t.net_proceeds_pln, t.realized_gain_pln,
         t.gross_fx_table_number, t.gross_fx_effective_day, t.gross_fx_rate_n, t.gross_fx_rate_d,
         t.fee_fx_table_number, t.fee_fx_effective_day, t.fee_fx_rate_n, t.fee_fx_rate_d,
         t.calc_version, t.fx_pending
       FROM unnest(
         $8::uuid[], $9::uuid[], $10::uuid[], $11::uuid[], $12::uuid[],
         $13::text[], $14::integer[],
         $15::timestamptz[], $16::date[], $17::timestamptz[], $18::date[],
         $19::numeric(78,0)[], $20::smallint[], $21::numeric(78,0)[], $22::numeric(78,0)[],
         $23::bigint[], $24::bigint[], $25::bigint[], $26::bigint[], $27::bigint[],
         $28::text[], $29::date[], $30::numeric(78,0)[], $31::numeric(78,0)[],
         $32::text[], $33::date[], $34::numeric(78,0)[], $35::numeric(78,0)[],
         $36::text[], $37::boolean[]
       ) AS t(
         id, instrument_id, lot_id, buy_trade_id, sell_trade_id,
         match_kind, match_index,
         acquired_at, acquired_tax_day, disposed_at, disposed_tax_day,
         matched_qty_atoms, qty_scale, fractional_num, fractional_den,
         cost_basis_pln, gross_proceeds_pln, sell_fee_pln, net_proceeds_pln, realized_gain_pln,
         gross_fx_table_number, gross_fx_effective_day, gross_fx_rate_n, gross_fx_rate_d,
         fee_fx_table_number, fee_fx_effective_day, fee_fx_rate_n, fee_fx_rate_d,
         calc_version, fx_pending
       )`,
      [
        portfolioRow.workspace_id,
        portfolioRow.scope_id,
        portfolioRow.owner_user_id,
        portfolioRow.visibility,
        runId,
        nextGeneration,
        portfolioId,
        matchIds,
        instrumentIds,
        lotIds,
        buyTradeIds,
        sellTradeIds,
        matchKinds,
        matchIndices,
        acquiredAts,
        acquiredTaxDays,
        disposedAts,
        disposedTaxDays,
        matchedAtoms,
        qtyScales,
        fracNums,
        fracDens,
        costBasisPlns,
        grossProceedsPlns,
        sellFeePlns,
        netProceedsPlns,
        realizedGainPlns,
        grossFxTables,
        grossFxDays,
        grossFxNs,
        grossFxDs,
        feeFxTables,
        feeFxDays,
        feeFxNs,
        feeFxDs,
        calcVersions,
        fxPendings,
      ],
    );
  }

  const persistedRealized: RealizedDisposal[] = rawBook.realized.map((r) => ({
    ...r,
    matchIds: r.matchIds.map((mid) => matchUuidMap.get(mid)!),
  }));

  return {
    runId,
    generation: nextGeneration,
    portfolioId,
    book: {
      lots: persistedLots,
      matches: persistedMatches,
      realized: persistedRealized,
      fees: rawBook.fees,
      positions: rawBook.positions,
      totals: rawBook.totals,
    },
  };
}

async function assertPortfolioVisible(tx: Tx, portfolioId: Id): Promise<void> {
  if (!isUuid(portfolioId)) {
    throw new ValidationError("Invalid portfolioId: expected UUID", {
      code: "INVALID_PORTFOLIO_ID",
    });
  }
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT id FROM public.portfolios WHERE id = $1::uuid LIMIT 1`,
    [portfolioId],
  );
  if (res.rows.length === 0) {
    throw new NotFoundError("Portfolio not found in active scope", {
      code: "NOT_FOUND",
    });
  }
}

export async function listPortfolioLotRuns(
  tx: Tx,
  portfolioId: Id,
): Promise<LotRunRecord[]> {
  await assertPortfolioVisible(tx, portfolioId);
  const client = getQueryClient(tx);
  const res = await client.query(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       portfolio_id, generation, is_current, reason, trigger_trade_id,
       calc_version, fx_pending_count, event_count, lot_count, match_count,
       superseded_at, created_at, revision::text AS revision
     FROM public.lot_runs
     WHERE portfolio_id = $1::uuid
     ORDER BY generation ASC`,
    [portfolioId],
  );
  return (res.rows as unknown as LotRunDbRow[]).map(mapLotRunRow);
}

export async function getPortfolioLots(
  tx: Tx,
  portfolioId: Id,
  options: {
    readonly includeHistory?: boolean;
    readonly generation?: number;
    readonly includeClosed?: boolean;
  } = {},
): Promise<PersistedLotRecord[]> {
  await assertPortfolioVisible(tx, portfolioId);
  const client = getQueryClient(tx);
  const includeHistory = options.includeHistory ?? false;
  const generation = options.generation ?? null;
  const includeClosed = options.includeClosed ?? true;
  const res = await client.query(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       run_id, recalc_generation, is_current, portfolio_id,
       instrument_id, buy_trade_id, lot_index,
       acquired_at, acquired_sequence, tax_day::text AS tax_day,
       original_qty_atoms::text AS original_qty_atoms,
       basis_qty_atoms::text AS basis_qty_atoms,
       remaining_qty_atoms::text AS remaining_qty_atoms,
       qty_scale,
       buy_gross_pln::text AS buy_gross_pln,
       buy_fee_pln::text AS buy_fee_pln,
       cost_basis_pln::text AS cost_basis_pln,
       basis_cost_pln::text AS basis_cost_pln,
       remaining_cost_basis_pln::text AS remaining_cost_basis_pln,
       gross_fx_table_number,
       gross_fx_effective_day::text AS gross_fx_effective_day,
       gross_fx_rate_n::text AS gross_fx_rate_n,
       gross_fx_rate_d::text AS gross_fx_rate_d,
       fee_fx_table_number,
       fee_fx_effective_day::text AS fee_fx_effective_day,
       fee_fx_rate_n::text AS fee_fx_rate_n,
       fee_fx_rate_d::text AS fee_fx_rate_d,
       calc_version, fx_pending, superseded_at, created_at,
       revision::text AS revision
     FROM public.lots
     WHERE portfolio_id = $1::uuid
       AND ($2::integer IS NULL OR recalc_generation = $2::integer)
       AND ($3::boolean OR $2::integer IS NOT NULL OR is_current = true)
       AND ($4::boolean OR remaining_qty_atoms > 0)
     ORDER BY recalc_generation ASC, acquired_at ASC, acquired_sequence ASC, buy_trade_id ASC, lot_index ASC`,
    [portfolioId, generation, includeHistory, includeClosed],
  );
  return (res.rows as unknown as LotDbRow[]).map(mapLotRow);
}

export async function getCurrentPortfolioLots(
  tx: Tx,
  portfolioId: Id,
  options: { readonly includeClosed?: boolean } = {},
): Promise<PersistedLotRecord[]> {
  return getPortfolioLots(tx, portfolioId, {
    includeHistory: false,
    ...(options.includeClosed !== undefined
      ? { includeClosed: options.includeClosed }
      : {}),
  });
}

export async function getPortfolioLotMatches(
  tx: Tx,
  portfolioId: Id,
  options: { readonly includeHistory?: boolean; readonly generation?: number } = {},
): Promise<PersistedLotMatchRecord[]> {
  await assertPortfolioVisible(tx, portfolioId);
  const client = getQueryClient(tx);
  const includeHistory = options.includeHistory ?? false;
  const generation = options.generation ?? null;
  const res = await client.query(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       run_id, recalc_generation, is_current, portfolio_id,
       instrument_id, lot_id, buy_trade_id, sell_trade_id,
       match_kind, match_index,
       acquired_at, acquired_tax_day::text AS acquired_tax_day,
       disposed_at, disposed_tax_day::text AS disposed_tax_day,
       matched_qty_atoms::text AS matched_qty_atoms,
       qty_scale,
       fractional_num::text AS fractional_num,
       fractional_den::text AS fractional_den,
       cost_basis_pln::text AS cost_basis_pln,
       gross_proceeds_pln::text AS gross_proceeds_pln,
       sell_fee_pln::text AS sell_fee_pln,
       net_proceeds_pln::text AS net_proceeds_pln,
       realized_gain_pln::text AS realized_gain_pln,
       gross_fx_table_number,
       gross_fx_effective_day::text AS gross_fx_effective_day,
       gross_fx_rate_n::text AS gross_fx_rate_n,
       gross_fx_rate_d::text AS gross_fx_rate_d,
       fee_fx_table_number,
       fee_fx_effective_day::text AS fee_fx_effective_day,
       fee_fx_rate_n::text AS fee_fx_rate_n,
       fee_fx_rate_d::text AS fee_fx_rate_d,
       calc_version, fx_pending, superseded_at, created_at,
       revision::text AS revision
     FROM public.lot_matches
     WHERE portfolio_id = $1::uuid
       AND ($2::integer IS NULL OR recalc_generation = $2::integer)
       AND ($3::boolean OR $2::integer IS NOT NULL OR is_current = true)
     ORDER BY recalc_generation ASC, match_index ASC`,
    [portfolioId, generation, includeHistory],
  );
  return (res.rows as unknown as LotMatchDbRow[]).map(mapLotMatchRow);
}
