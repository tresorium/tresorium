import type { BrokerEvent } from "../ports.js";
import type { Id } from "../types.js";

export interface BrokerDiff {
  readonly added: number;
  readonly linked: number;
  readonly revised: number;
  readonly unresolved: readonly string[];
  readonly basisMissing: readonly Id[];
}

export interface ExistingLedgerTrade {
  readonly id: Id;
  readonly instrumentId: Id | null;
  readonly kind: string;
  readonly occurredAt: string;
  readonly qtyAtoms: bigint | null;
  readonly qtyScale: number | null;
  readonly grossMinor: bigint | null;
  readonly grossCurrency: string | null;
  readonly feeMinor: bigint | null;
  readonly feeCurrency: string | null;
  readonly externalId: string | null;
  readonly version: number;
  readonly linkedTransactionId: Id | null;
}

export interface PriorExternalLink {
  readonly tradeId: Id;
  readonly version: number;
}

export interface MatchBrokerFillOptions {
  /**
   * Prior link for `(broker_account_id, event.externalId)` from `broker_events`.
   * Preserves execution identity across pages and across CSV-linked trades.
   */
  readonly priorExternalLink?: PriorExternalLink;
  /**
   * Trade IDs already claimed by a DIFFERENT broker account on the same portfolio.
   * Prevents cross-account externalId conflation.
   */
  readonly otherAccountTradeIds?: ReadonlySet<Id>;
}

export type BrokerMatchAction =
  | { readonly action: "noop"; readonly tradeId: Id }
  | { readonly action: "link"; readonly tradeId: Id }
  | { readonly action: "revise"; readonly tradeId: Id }
  | { readonly action: "add" }
  | { readonly action: "unresolved"; readonly reason: string };

function normalizeIsoSecond(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms).toISOString();
}

function isCsvOrManualExternalId(externalId: string | null): boolean {
  return externalId === null || externalId.startsWith("brk:");
}

function extractTradeInstrumentId(
  trade: NonNullable<BrokerEvent["trade"]>,
): Id | null {
  const inst = trade.instrument;
  if (
    inst &&
    typeof inst === "object" &&
    "id" in inst &&
    typeof inst.id === "string"
  ) {
    return inst.id;
  }
  return null;
}

function evaluateVersionedMatch(
  existing: ExistingLedgerTrade,
  priorVersion: number,
  event: BrokerEvent,
  trade: NonNullable<BrokerEvent["trade"]>,
  tradeInstId: Id | null,
): BrokerMatchAction {
  if (event.version <= priorVersion) {
    return { action: "noop", tradeId: existing.id };
  }
  // Check immutable fields (instrumentId, kind, or already linked cash transaction)
  if (
    existing.instrumentId !== tradeInstId ||
    existing.kind !== trade.kind ||
    existing.linkedTransactionId !== null
  ) {
    return {
      action: "unresolved",
      reason: "IMMUTABLE_FIELD_OR_LINKED_CASH_CONFLICT",
    };
  }
  return { action: "revise", tradeId: existing.id };
}

/**
 * Matches an incoming broker fill event against existing active ledger trades:
 * 1. First by account-scoped `priorExternalLink` (from `broker_events`, including CSV-linked trades!).
 * 2. Next by exact `externalId` (excluding trades claimed by a different broker account).
 * 3. Next by exact CSV/manual fingerprint (instrumentId, kind, occurredAt, qty, gross, fee)
 *    for unclaimed trades with `externalId === null` OR deterministic CSV `brk:...` prefix -> `link`.
 * 4. Otherwise -> `add`.
 */
export function matchBrokerFillEvent(
  event: BrokerEvent,
  existingTrades: readonly ExistingLedgerTrade[],
  claimedTradeIds: ReadonlySet<Id>,
  options: MatchBrokerFillOptions = {},
): BrokerMatchAction {
  const trade = event.trade;
  if (!trade) {
    return { action: "unresolved", reason: "MISSING_TRADE_PAYLOAD" };
  }
  const tradeInstId = extractTradeInstrumentId(trade);

  // 1. Account-scoped prior link from broker_events (works even if original trade was a CSV trade!)
  if (options.priorExternalLink) {
    const linkedTrade = existingTrades.find(
      (t) => t.id === options.priorExternalLink!.tradeId,
    );
    if (linkedTrade) {
      return evaluateVersionedMatch(
        linkedTrade,
        Math.max(linkedTrade.version, options.priorExternalLink.version),
        event,
        trade,
        tradeInstId,
      );
    }
  }

  // 2. Exact externalId match (skip trades owned by another broker account)
  const byExt = existingTrades.find(
    (t) =>
      t.externalId !== null &&
      t.externalId === event.externalId &&
      !(options.otherAccountTradeIds?.has(t.id) ?? false),
  );
  if (byExt) {
    return evaluateVersionedMatch(byExt, byExt.version, event, trade, tradeInstId);
  }

  // 3. Exact CSV / manual fingerprint match (instrument, kind, timestamp, qty, gross, fee)
  // Supports both manual trades (externalId === null) and real CSV imports (`brk:...` deterministic IDs)
  const eventAt = normalizeIsoSecond(trade.occurredAt);
  const csvMatch = existingTrades.find((t) => {
    if (!isCsvOrManualExternalId(t.externalId)) return false;
    if (claimedTradeIds.has(t.id)) return false;
    if (options.otherAccountTradeIds?.has(t.id)) return false;
    if (t.instrumentId !== tradeInstId) return false;
    if (t.kind !== trade.kind) return false;
    if (normalizeIsoSecond(t.occurredAt) !== eventAt) return false;
    if (
      (t.qtyAtoms ?? null) !== (trade.quantity?.atoms ?? null) ||
      (t.qtyScale ?? null) !== (trade.quantity?.scale ?? null)
    ) {
      return false;
    }
    if (
      (t.grossMinor ?? null) !== (trade.gross?.minor ?? null) ||
      (t.grossCurrency ?? null) !== (trade.gross?.currency ?? null)
    ) {
      return false;
    }
    if (
      (t.feeMinor ?? null) !== (trade.fee?.minor ?? null) ||
      (t.feeCurrency ?? null) !== (trade.fee?.currency ?? null)
    ) {
      return false;
    }
    return true;
  });

  if (csvMatch) {
    return { action: "link", tradeId: csvMatch.id };
  }

  return { action: "add" };
}

export interface PositionObservation {
  readonly instrumentId: Id;
  readonly atoms: bigint;
  readonly scale: number;
}

export interface ScaledQuantity {
  readonly atoms: bigint;
  readonly scale: number;
}

function compareScaledQty(a: ScaledQuantity, b: ScaledQuantity): number {
  const maxScale = Math.max(a.scale, b.scale);
  const aNorm = a.atoms * 10n ** BigInt(maxScale - a.scale);
  const bNorm = b.atoms * 10n ** BigInt(maxScale - b.scale);
  if (aNorm > bNorm) return 1;
  if (aNorm < bNorm) return -1;
  return 0;
}

/**
 * Control position check: if broker reports positive holdings exceeding ledger acquired quantity
 * (compared on a scale-normalized bigint basis), NEVER create synthetic buys — return the
 * instrument IDs with missing cost basis!
 */
export function detectMissingBasisFromObservations(
  observations: readonly PositionObservation[],
  ledgerByInstrument: ReadonlyMap<Id, ScaledQuantity | bigint>,
): Id[] {
  const missing: Id[] = [];
  for (const obs of observations) {
    if (obs.atoms <= 0n) continue;
    const rawLedger = ledgerByInstrument.get(obs.instrumentId);
    const ledgerQty: ScaledQuantity =
      rawLedger === undefined
        ? { atoms: 0n, scale: obs.scale }
        : typeof rawLedger === "bigint"
          ? { atoms: rawLedger, scale: obs.scale }
          : rawLedger;
    if (compareScaledQty({ atoms: obs.atoms, scale: obs.scale }, ledgerQty) > 0) {
      if (!missing.includes(obs.instrumentId)) {
        missing.push(obs.instrumentId);
      }
    }
  }
  return missing;
}
