import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provision } from "../../apps/api/src/bootstrap.js";
import { ForbiddenError, NotFoundError, ValidationError } from "../../packages/core/src/index.js";
import {
  fifo,
  getCurrentPortfolioLots,
  getPortfolioLotMatches,
  listPortfolioLotRuns,
  type PricedTrade,
  pricePlnTrades,
  recomputePortfolioLots,
} from "../../packages/core/src/wealth/fifo.js";
import {
  createPortfolio,
  listPortfolioTrades,
  record,
  supersedeTrade,
  upsertInstrument,
  voidTrade,
} from "../../packages/core/src/wealth/trades.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import fifoFixture from "../fixtures/fifo.json";
import { createTestDatabase, type TestDatabase } from "../pg.js";

function makePricedTrade(
  overrides: Partial<PricedTrade> & {
    readonly portfolioId: string;
    readonly kind: PricedTrade["kind"];
    readonly occurredAt: string;
    readonly taxDay: string;
    readonly grossPln: bigint;
    readonly feePln: bigint;
  },
): PricedTrade {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    instrument: overrides.instrument ?? null,
    sequence: overrides.sequence ?? 0,
    quantity: overrides.quantity ?? null,
    gross: overrides.gross ?? null,
    fee: overrides.fee ?? null,
    splitRatio: overrides.splitRatio ?? null,
    externalId: overrides.externalId ?? null,
    ...overrides,
  };
}

describe("M3-03 · Deterministic FIFO lot engine, split/fee cost conservation, and retroactive recalculation", () => {
  it("conserve_lot_cost: conserves exact cost basis across 3:2 split + 3 partial sells and rejects oversell across two lots with INSUFFICIENT_LOTS", () => {
    const portfolioId = "11111111-1111-4111-8111-111111111111";
    const instrumentId = "22222222-2222-4222-8222-222222222222";
    const s1 = fifoFixture.splitThreeToTwoThreeSells;

    const events: PricedTrade[] = [
      makePricedTrade({
        id: "00000001-0000-4000-8000-000000000001",
        portfolioId,
        instrument: instrumentId,
        kind: "buy",
        occurredAt: s1.buy.occurredAt,
        taxDay: s1.buy.taxDay,
        quantity: { atoms: BigInt(s1.buy.quantity.atoms), scale: s1.buy.quantity.scale },
        gross: { minor: BigInt(s1.buy.grossPln), currency: "PLN" },
        fee: { minor: BigInt(s1.buy.feePln), currency: "PLN" },
        grossPln: BigInt(s1.buy.grossPln),
        feePln: BigInt(s1.buy.feePln),
      }),
      makePricedTrade({
        id: "00000002-0000-4000-8000-000000000002",
        portfolioId,
        instrument: instrumentId,
        kind: "split",
        occurredAt: s1.split.occurredAt,
        taxDay: s1.split.taxDay,
        splitRatio: { n: BigInt(s1.split.splitRatio.n), d: BigInt(s1.split.splitRatio.d) },
        grossPln: 0n,
        feePln: 0n,
      }),
      ...s1.sells.map((sell, idx) =>
        makePricedTrade({
          id: `0000000${idx + 3}-0000-4000-8000-00000000000${idx + 3}`,
          portfolioId,
          instrument: instrumentId,
          kind: "sell",
          occurredAt: sell.occurredAt,
          taxDay: sell.taxDay,
          quantity: { atoms: BigInt(sell.quantity.atoms), scale: sell.quantity.scale },
          gross: { minor: BigInt(sell.grossPln), currency: "PLN" },
          fee: { minor: BigInt(sell.feePln), currency: "PLN" },
          grossPln: BigInt(sell.grossPln),
          feePln: BigInt(sell.feePln),
        }),
      ),
    ];

    const book = fifo(events);
    const costs = book.matches.map((m) => m.costBasisPln);
    const total = costs.reduce((acc, c) => acc + c, 0n);

    expect(costs).toEqual([334n, 333n, 334n]);
    expect(costs.map((c) => c.toString(10))).toEqual(s1.expectedCosts);
    expect(total).toBe(1001n);
    expect(total.toString(10)).toBe(s1.expectedTotalCost);
    expect(book.realized.map((r) => r.costBasisPln)).toEqual([334n, 333n, 334n]);
    expect(book.lots).toHaveLength(1);
    expect(book.lots[0]!.acquiredAt).toBe(s1.buy.occurredAt);
    expect(book.lots[0]!.taxDay).toBe(s1.buy.taxDay);
    expect(book.lots[0]!.remainingQty.atoms).toBe(0n);
    expect(book.lots[0]!.remainingCostBasisPln).toBe(0n);
    expect(book.lots[0]!.closed).toBe(true);
    expect(book.fees).toEqual([]);

    // Shuffled input order yields exact identical Book
    expect(fifo([events[4]!, events[1]!, events[3]!, events[0]!, events[2]!])).toEqual(book);

    // Two lots + oversell -> INSUFFICIENT_LOTS
    const mlo = fifoFixture.multiLotAndOversell;
    const lotEvents: PricedTrade[] = [
      ...mlo.lots.map((l, idx) =>
        makePricedTrade({
          id: `1000000${idx + 1}-0000-4000-8000-00000000000${idx + 1}`,
          portfolioId,
          instrument: instrumentId,
          kind: "buy",
          occurredAt: l.occurredAt,
          taxDay: l.taxDay,
          quantity: { atoms: BigInt(l.quantity.atoms), scale: l.quantity.scale },
          grossPln: BigInt(l.grossPln),
          feePln: BigInt(l.feePln),
        }),
      ),
      makePricedTrade({
        id: "10000003-0000-4000-8000-000000000003",
        portfolioId,
        instrument: instrumentId,
        kind: "sell",
        occurredAt: mlo.validSell.occurredAt,
        taxDay: mlo.validSell.taxDay,
        quantity: {
          atoms: BigInt(mlo.validSell.quantity.atoms),
          scale: mlo.validSell.quantity.scale,
        },
        grossPln: BigInt(mlo.validSell.grossPln),
        feePln: BigInt(mlo.validSell.feePln),
      }),
    ];

    const multiBook = fifo(lotEvents);
    expect(multiBook.matches.map((m) => m.costBasisPln.toString(10))).toEqual(
      mlo.expectedMatchCosts,
    );
    expect(multiBook.matches.map((m) => m.grossProceedsPln.toString(10))).toEqual(
      mlo.expectedMatchGross,
    );
    expect(multiBook.matches.map((m) => m.sellFeePln.toString(10))).toEqual(
      mlo.expectedMatchSellFees,
    );
    expect(multiBook.realized[0]!.costBasisPln.toString(10)).toBe(mlo.expectedRealizedCost);
    expect(multiBook.realized[0]!.netProceedsPln.toString(10)).toBe(
      mlo.expectedRealizedNetProceeds,
    );
    expect(multiBook.realized[0]!.gainPln.toString(10)).toBe(mlo.expectedRealizedGain);
    expect(multiBook.lots[1]!.remainingQty.atoms.toString(10)).toBe(
      mlo.expectedRemainingAtoms,
    );
    expect(multiBook.lots[1]!.remainingCostBasisPln.toString(10)).toBe(
      mlo.expectedRemainingCost,
    );

    const oversellEvent = makePricedTrade({
      id: "10000004-0000-4000-8000-000000000004",
      portfolioId,
      instrument: instrumentId,
      kind: "sell",
      occurredAt: mlo.oversell.occurredAt,
      taxDay: mlo.oversell.taxDay,
      quantity: {
        atoms: BigInt(mlo.oversell.quantity.atoms),
        scale: mlo.oversell.quantity.scale,
      },
      grossPln: BigInt(mlo.oversell.grossPln),
      feePln: BigInt(mlo.oversell.feePln),
    });

    let caughtErr: unknown;
    try {
      fifo([...lotEvents, oversellEvent]);
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(ValidationError);
    expect((caughtErr as ValidationError).code).toBe("INSUFFICIENT_LOTS");
    expect((caughtErr as ValidationError).statusCode).toBe(422);
  });

  it("conserves cost across partial sells BEFORE and AFTER a split", () => {
    const portfolioId = "11111111-1111-4111-8111-111111111111";
    const instrumentId = "22222222-2222-4222-8222-222222222222";
    const f = fifoFixture.sellBeforeAndAfterSplit;

    const book = fifo([
      makePricedTrade({
        id: "20000001-0000-4000-8000-000000000001",
        portfolioId,
        instrument: instrumentId,
        kind: "buy",
        occurredAt: f.buy.occurredAt,
        taxDay: f.buy.taxDay,
        quantity: { atoms: BigInt(f.buy.quantity.atoms), scale: f.buy.quantity.scale },
        grossPln: BigInt(f.buy.grossPln),
        feePln: BigInt(f.buy.feePln),
      }),
      makePricedTrade({
        id: "20000002-0000-4000-8000-000000000002",
        portfolioId,
        instrument: instrumentId,
        kind: "sell",
        occurredAt: f.preSplitSell.occurredAt,
        taxDay: f.preSplitSell.taxDay,
        quantity: {
          atoms: BigInt(f.preSplitSell.quantity.atoms),
          scale: f.preSplitSell.quantity.scale,
        },
        grossPln: BigInt(f.preSplitSell.grossPln),
        feePln: BigInt(f.preSplitSell.feePln),
      }),
      makePricedTrade({
        id: "20000003-0000-4000-8000-000000000003",
        portfolioId,
        instrument: instrumentId,
        kind: "split",
        occurredAt: f.split.occurredAt,
        taxDay: f.split.taxDay,
        splitRatio: { n: BigInt(f.split.splitRatio.n), d: BigInt(f.split.splitRatio.d) },
        grossPln: 0n,
        feePln: 0n,
      }),
      ...f.postSplitSells.map((sell, idx) =>
        makePricedTrade({
          id: `2000000${idx + 4}-0000-4000-8000-00000000000${idx + 4}`,
          portfolioId,
          instrument: instrumentId,
          kind: "sell",
          occurredAt: sell.occurredAt,
          taxDay: sell.taxDay,
          quantity: { atoms: BigInt(sell.quantity.atoms), scale: sell.quantity.scale },
          grossPln: BigInt(sell.grossPln),
          feePln: BigInt(sell.feePln),
        }),
      ),
    ]);

    const costs = book.matches.map((m) => m.costBasisPln);
    expect(costs.map((c) => c.toString(10))).toEqual(f.expectedCosts);
    expect(costs.reduce((a, b) => a + b, 0n).toString(10)).toBe(f.expectedTotalCost);
    expect(book.lots[0]!.remainingQty.atoms).toBe(0n);
    expect(book.lots[0]!.remainingCostBasisPln).toBe(0n);
  });

  it("isolates FIFO queues per portfolio & instrument, never double-counts embedded buy/sell fees, and ignores dividend/deposit/withdrawal", () => {
    const pA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const pB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const inst1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const inst2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    const idLow = "00000001-0000-4000-8000-000000000001";
    const idHigh = "ffffffff-0000-4000-8000-000000000002";

    // Tie on (occurredAt, sequence): sell with lower id before buy with higher id must fail with INSUFFICIENT_LOTS
    expect(() =>
      fifo([
        makePricedTrade({
          id: idHigh,
          portfolioId: pA,
          instrument: inst1,
          kind: "buy",
          occurredAt: "2026-03-01T10:00:00.000Z",
          sequence: 5,
          taxDay: "2026-03-01",
          quantity: { atoms: 1n, scale: 0 },
          grossPln: 100n,
          feePln: 1n,
        }),
        makePricedTrade({
          id: idLow,
          portfolioId: pA,
          instrument: inst1,
          kind: "sell",
          occurredAt: "2026-03-01T10:00:00.000Z",
          sequence: 5,
          taxDay: "2026-03-01",
          quantity: { atoms: 1n, scale: 0 },
          grossPln: 120n,
          feePln: 1n,
        }),
      ]),
    ).toThrowError(ValidationError);

    // Independent queues across pA/pB and inst1/inst2, plus standalone fee & non-lot events
    const book = fifo([
      makePricedTrade({
        id: "30000001-0000-4000-8000-000000000001",
        portfolioId: pA,
        instrument: null,
        kind: "deposit",
        occurredAt: "2026-03-01T08:00:00.000Z",
        taxDay: "2026-03-01",
        grossPln: 50000n,
        feePln: 0n,
      }),
      makePricedTrade({
        id: "30000002-0000-4000-8000-000000000002",
        portfolioId: pA,
        instrument: inst1,
        kind: "buy",
        occurredAt: "2026-03-01T09:00:00.000Z",
        taxDay: "2026-03-01",
        quantity: { atoms: 2n, scale: 0 },
        grossPln: 1000n,
        feePln: 15n,
      }),
      makePricedTrade({
        id: "30000003-0000-4000-8000-000000000003",
        portfolioId: pB,
        instrument: inst1,
        kind: "buy",
        occurredAt: "2026-03-01T09:30:00.000Z",
        taxDay: "2026-03-01",
        quantity: { atoms: 2n, scale: 0 },
        grossPln: 5000n,
        feePln: 25n,
      }),
      makePricedTrade({
        id: "30000004-0000-4000-8000-000000000004",
        portfolioId: pA,
        instrument: inst2,
        kind: "buy",
        occurredAt: "2026-03-01T10:00:00.000Z",
        taxDay: "2026-03-01",
        quantity: { atoms: 1n, scale: 0 },
        grossPln: 3000n,
        feePln: 0n,
      }),
      makePricedTrade({
        id: "30000005-0000-4000-8000-000000000005",
        portfolioId: pA,
        instrument: inst1,
        kind: "dividend",
        occurredAt: "2026-03-02T09:00:00.000Z",
        taxDay: "2026-03-02",
        grossPln: 200n,
        feePln: 30n,
      }),
      makePricedTrade({
        id: "30000006-0000-4000-8000-000000000006",
        portfolioId: pA,
        instrument: null,
        kind: "fee",
        occurredAt: "2026-03-03T09:00:00.000Z",
        taxDay: "2026-03-03",
        grossPln: 0n,
        feePln: 50n,
      }),
      makePricedTrade({
        id: "30000007-0000-4000-8000-000000000007",
        portfolioId: pA,
        instrument: null,
        kind: "withdrawal",
        occurredAt: "2026-03-04T09:00:00.000Z",
        taxDay: "2026-03-04",
        grossPln: 500n,
        feePln: 0n,
      }),
      makePricedTrade({
        id: "30000008-0000-4000-8000-000000000008",
        portfolioId: pA,
        instrument: inst1,
        kind: "sell",
        occurredAt: "2026-03-05T09:00:00.000Z",
        taxDay: "2026-03-05",
        quantity: { atoms: 2n, scale: 0 },
        grossPln: 1500n,
        feePln: 20n,
      }),
    ]);

    // pA/inst1 sold completely (cost 1015n, net 1480n, gain 465n); pB/inst1 and pA/inst2 untouched!
    expect(book.matches).toHaveLength(1);
    expect(book.matches[0]!.portfolioId).toBe(pA);
    expect(book.matches[0]!.instrumentId).toBe(inst1);
    expect(book.matches[0]!.costBasisPln).toBe(1015n);
    expect(book.matches[0]!.netProceedsPln).toBe(1480n);
    expect(book.matches[0]!.realizedGainPln).toBe(465n);

    // Standalone fees only (buy 15n and sell 20n and dividend 30n are NOT duplicated in Book.fees)
    expect(book.fees).toHaveLength(1);
    expect(book.fees[0]!.amountPln).toBe(50n);
    expect(book.totals.buyFeesPln).toBe(40n); // 15n + 25n
    expect(book.totals.sellFeesPln).toBe(20n);
    expect(book.totals.standaloneFeesPln).toBe(50n);

    // Selling from pB/inst1 > 2 fails even though pA/inst2 still holds 1 unit
    expect(() =>
      fifo([
        makePricedTrade({
          portfolioId: pB,
          instrument: inst1,
          kind: "buy",
          occurredAt: "2026-03-01T09:00:00.000Z",
          taxDay: "2026-03-01",
          quantity: { atoms: 2n, scale: 0 },
          grossPln: 5000n,
          feePln: 0n,
        }),
        makePricedTrade({
          portfolioId: pA,
          instrument: inst1,
          kind: "buy",
          occurredAt: "2026-03-01T09:00:00.000Z",
          taxDay: "2026-03-01",
          quantity: { atoms: 5n, scale: 0 },
          grossPln: 5000n,
          feePln: 0n,
        }),
        makePricedTrade({
          portfolioId: pB,
          instrument: inst1,
          kind: "sell",
          occurredAt: "2026-03-02T09:00:00.000Z",
          taxDay: "2026-03-02",
          quantity: { atoms: 3n, scale: 0 },
          grossPln: 6000n,
          feePln: 0n,
        }),
      ]),
    ).toThrowError(ValidationError);
  });

  it("rejects unresolved split fractions with UNRESOLVED_SPLIT_FRACTION (422) and settles explicit cash-in-lieu without losing a grosz", () => {
    const portfolioId = "11111111-1111-4111-8111-111111111111";
    const instrumentId = "22222222-2222-4222-8222-222222222222";
    const c = fifoFixture.cashInLieuSplit;

    const buyEvent = makePricedTrade({
      id: "40000001-0000-4000-8000-000000000001",
      portfolioId,
      instrument: instrumentId,
      kind: "buy",
      occurredAt: c.buy.occurredAt,
      taxDay: c.buy.taxDay,
      quantity: { atoms: BigInt(c.buy.quantity.atoms), scale: c.buy.quantity.scale },
      grossPln: BigInt(c.buy.grossPln),
      feePln: BigInt(c.buy.feePln),
    });

    const unresolvedSplit = makePricedTrade({
      id: "40000002-0000-4000-8000-000000000002",
      portfolioId,
      instrument: instrumentId,
      kind: "split",
      occurredAt: c.split.occurredAt,
      taxDay: c.split.taxDay,
      splitRatio: { n: BigInt(c.split.splitRatio.n), d: BigInt(c.split.splitRatio.d) },
      grossPln: 0n,
      feePln: 0n,
    });

    let err: unknown;
    try {
      fifo([buyEvent, unresolvedSplit]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe("UNRESOLVED_SPLIT_FRACTION");
    expect((err as ValidationError).statusCode).toBe(422);

    const resolvedSplit = makePricedTrade({
      ...unresolvedSplit,
      cashInLieu: {
        proceedsPln: BigInt(c.split.cashInLieu.proceedsPln),
        feePln: BigInt(c.split.cashInLieu.feePln),
      },
    });
    const finalSell = makePricedTrade({
      id: "40000003-0000-4000-8000-000000000003",
      portfolioId,
      instrument: instrumentId,
      kind: "sell",
      occurredAt: c.finalSell.occurredAt,
      taxDay: c.finalSell.taxDay,
      quantity: {
        atoms: BigInt(c.finalSell.quantity.atoms),
        scale: c.finalSell.quantity.scale,
      },
      grossPln: BigInt(c.finalSell.grossPln),
      feePln: BigInt(c.finalSell.feePln),
    });

    const book = fifo([buyEvent, resolvedSplit, finalSell]);
    expect(book.matches).toHaveLength(2);
    expect(book.matches[0]!.kind).toBe("cash_in_lieu");
    expect(book.matches[0]!.costBasisPln.toString(10)).toBe(c.expectedCashInLieuCost);
    expect(book.matches[1]!.kind).toBe("sell");
    expect(book.matches[1]!.costBasisPln.toString(10)).toBe(c.expectedFinalSellCost);
    expect(
      book.matches.reduce((acc, m) => acc + m.costBasisPln, 0n).toString(10),
    ).toBe(c.expectedTotalCost);

    // Multi-lot reverse-split consolidation (1 + 1 -> 1 whole share @ 1:2 with explicit zero-proceeds cashInLieu)
    const consolidatedBook = fifo([
      makePricedTrade({
        id: "50000001-0000-4000-8000-000000000001",
        portfolioId,
        instrument: instrumentId,
        kind: "buy",
        occurredAt: "2026-01-01T10:00:00.000Z",
        taxDay: "2026-01-02",
        quantity: { atoms: 1n, scale: 0 },
        grossPln: 100n,
        feePln: 0n,
      }),
      makePricedTrade({
        id: "50000002-0000-4000-8000-000000000002",
        portfolioId,
        instrument: instrumentId,
        kind: "buy",
        occurredAt: "2026-01-05T10:00:00.000Z",
        taxDay: "2026-01-07",
        quantity: { atoms: 1n, scale: 0 },
        grossPln: 200n,
        feePln: 0n,
      }),
      makePricedTrade({
        id: "50000003-0000-4000-8000-000000000003",
        portfolioId,
        instrument: instrumentId,
        kind: "split",
        occurredAt: "2026-01-10T08:00:00.000Z",
        taxDay: "2026-01-10",
        splitRatio: { n: 1n, d: 2n },
        grossPln: 0n,
        feePln: 0n,
        cashInLieu: { proceedsPln: 0n, feePln: 0n },
      }),
      makePricedTrade({
        id: "50000004-0000-4000-8000-000000000004",
        portfolioId,
        instrument: instrumentId,
        kind: "sell",
        occurredAt: "2026-01-20T10:00:00.000Z",
        taxDay: "2026-01-22",
        quantity: { atoms: 1n, scale: 0 },
        grossPln: 500n,
        feePln: 5n,
      }),
    ]);
    expect(consolidatedBook.totals.realizedCostBasisPln).toBe(300n);
    expect(consolidatedBook.totals.realizedNetProceedsPln).toBe(495n);
    expect(consolidatedBook.totals.realizedGainPln).toBe(195n);
    expect(consolidatedBook.totals.openCostBasisPln).toBe(0n);

    // Multi-lot reverse-split where 1st lot divides cleanly (2 -> 1) and 2nd lot (1 -> 0.5) settles as cash-in-lieu
    const partialCilBook = fifo([
      makePricedTrade({
        id: "51000001-0000-4000-8000-000000000001",
        portfolioId,
        instrument: instrumentId,
        kind: "buy",
        occurredAt: "2026-01-01T10:00:00.000Z",
        taxDay: "2026-01-02",
        quantity: { atoms: 2n, scale: 0 },
        grossPln: 200n,
        feePln: 0n,
      }),
      makePricedTrade({
        id: "51000002-0000-4000-8000-000000000002",
        portfolioId,
        instrument: instrumentId,
        kind: "buy",
        occurredAt: "2026-01-05T10:00:00.000Z",
        taxDay: "2026-01-07",
        quantity: { atoms: 1n, scale: 0 },
        grossPln: 150n,
        feePln: 0n,
      }),
      makePricedTrade({
        id: "51000003-0000-4000-8000-000000000003",
        portfolioId,
        instrument: instrumentId,
        kind: "split",
        occurredAt: "2026-01-10T08:00:00.000Z",
        taxDay: "2026-01-10",
        splitRatio: { n: 1n, d: 2n },
        grossPln: 0n,
        feePln: 0n,
        cashInLieu: { proceedsPln: 90n, feePln: 0n },
      }),
    ]);
    expect(partialCilBook.lots[0]!.remainingQty.atoms).toBe(1n);
    expect(partialCilBook.lots[0]!.remainingCostBasisPln).toBe(200n);
    expect(partialCilBook.lots[1]!.remainingQty.atoms).toBe(0n);
    expect(partialCilBook.lots[1]!.remainingCostBasisPln).toBe(0n);
    expect(partialCilBook.matches).toHaveLength(1);
    expect(partialCilBook.matches[0]!.kind).toBe("cash_in_lieu");
    expect(partialCilBook.matches[0]!.costBasisPln).toBe(150n);
    expect(partialCilBook.matches[0]!.realizedGainPln).toBe(-60n);

    // FX metadata & fxPending tracking + pricePlnTrades foreign-currency guard
    const fxBook = fifo([
      makePricedTrade({
        id: "52000001-0000-4000-8000-000000000001",
        portfolioId,
        instrument: instrumentId,
        kind: "buy",
        occurredAt: "2026-01-01T10:00:00.000Z",
        taxDay: "2026-01-02",
        quantity: { atoms: 1n, scale: 0 },
        grossPln: 41512n,
        feePln: 415n,
        grossFxTableNumber: "002/A/NBP/2025",
        grossFxEffectiveDay: "2025-01-03",
        grossFxRate: { n: 41512n, d: 10000n },
        calcVersion: "pl-tax-v1",
        fxPending: true,
      }),
    ]);
    expect(fxBook.totals.fxPendingCount).toBe(1);
    expect(fxBook.lots[0]!.grossFxTableNumber).toBe("002/A/NBP/2025");
    expect(fxBook.lots[0]!.grossFxRate).toEqual({ n: 41512n, d: 10000n });
    expect(fxBook.lots[0]!.calcVersion).toBe("pl-tax-v1");

    expect(() =>
      pricePlnTrades([
        {
          id: "53000001-0000-4000-8000-000000000001",
          workspaceId: portfolioId,
          scopeId: portfolioId,
          ownerUserId: portfolioId,
          visibility: "shared",
          portfolioId,
          instrumentId,
          instrumentSymbol: "EUNL",
          instrumentIsin: null,
          instrumentMic: null,
          instrumentName: "EUNL",
          instrumentKind: "etf",
          kind: "buy",
          occurredAt: "2026-01-01T10:00:00.000Z",
          sequence: 0,
          taxDay: "2026-01-02",
          quantity: { atoms: 1n, scale: 0 },
          gross: { minor: 10000n, currency: "EUR" },
          fee: null,
          splitRatio: null,
          externalId: null,
          settlementAccountId: null,
          linkedTransactionId: null,
          cashPosted: false,
          status: "active",
          version: 1,
          supersedesTradeId: null,
          createdAt: "2026-01-01T10:00:00.000Z",
          revision: 1n,
        },
      ]),
    ).toThrowError(ValidationError);
  });

  describe("PostgreSQL persistence, portfolio row lock, RLS isolation, and retroactive match history", () => {
    let db: TestDatabase;
    let adminPool: ReturnType<TestDatabase["createPool"]>;
    let appPool: ReturnType<TestDatabase["createPool"]>;
    let bootstrapPool: ReturnType<TestDatabase["createPool"]>;

    beforeAll(async () => {
      db = await createTestDatabase();
      await migrate({ connectionString: db.connectionString });
      adminPool = db.createPool(db.connectionString);
      appPool = db.createPool(await db.createRestrictedLoginUrl(["tresorium_app"]));
      bootstrapPool = db.createPool(
        await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
      );
    }, 60_000);

    afterAll(async () => {
      await db?.cleanup();
    }, 60_000);

    it("recalculates deterministically on backdated trade with portfolio lock, preserves match history across generations, and enforces RLS & immutability", async () => {
      const ownerId = crypto.randomUUID();
      const memberId = crypto.randomUUID();
      const viewerId = crypto.randomUUID();
      const foreignId = crypto.randomUUID();

      const ownerCtx = await provision(ownerId, { db: bootstrapPool });
      const foreignCtx = await provision(foreignId, { db: bootstrapPool });

      await adminPool.query(
        `INSERT INTO public.memberships (workspace_id, user_id, role, status)
         VALUES ($1, $2, 'member', 'active'), ($1, $3, 'viewer', 'active')`,
        [ownerCtx.workspace_id, memberId, viewerId],
      );
      await adminPool.query(
        `INSERT INTO public.scopes (workspace_id, owner_user_id, visibility)
         VALUES ($1, $2, 'private'), ($1, $3, 'private')`,
        [ownerCtx.workspace_id, memberId, viewerId],
      );

      const viewerCtx = {
        workspace_id: ownerCtx.workspace_id,
        user_id: viewerId,
        role: "viewer" as const,
      };

      const { portfolioId, instrumentId, sellId } = await withScope(
        ownerCtx,
        async (tx) => {
          const inst = await upsertInstrument(tx, {
            isin: "PLPKO0000016",
            mic: "XWAR",
            symbol: "PKO",
            name: "PKO Bank Polski",
            kind: "equity",
            currency: "PLN",
            scale: 8,
          });
          const port = await createPortfolio(tx, ownerCtx, {
            name: "BOSSA Akcje FIFO",
            taxWrapper: "taxable",
            assetClass: "equity",
            currency: "PLN",
            visibility: "private",
          });

          const f = fifoFixture.retroactiveBackdatedBuy;
          for (const b of f.initialBuys) {
            await record(tx, {
              portfolioId: port.id,
              instrument: inst.id,
              kind: "buy",
              occurredAt: b.occurredAt,
              sequence: 0,
              taxDay: b.taxDay,
              quantity: { atoms: BigInt(b.quantity.atoms), scale: b.quantity.scale },
              gross: { minor: BigInt(b.grossMinor), currency: "PLN" },
              fee: { minor: BigInt(b.feeMinor), currency: "PLN" },
              externalId: b.label,
            });
          }

          const sId = await record(tx, {
            portfolioId: port.id,
            instrument: inst.id,
            kind: "sell",
            occurredAt: f.sell.occurredAt,
            sequence: 0,
            taxDay: f.sell.taxDay,
            quantity: { atoms: BigInt(f.sell.quantity.atoms), scale: f.sell.quantity.scale },
            gross: { minor: BigInt(f.sell.grossMinor), currency: "PLN" },
            fee: { minor: BigInt(f.sell.feeMinor), currency: "PLN" },
            externalId: f.sell.label,
          });

          const trades = await listPortfolioTrades(tx, port.id);
          const priced: PricedTrade[] = trades.map((t) => ({
            ...t,
            instrument: t.instrumentId,
            grossPln: t.gross?.minor ?? 0n,
            feePln: t.fee?.minor ?? 0n,
          }));

          const run1 = await recomputePortfolioLots(tx, port.id, priced, {
            reason: "initial",
          });
          expect(run1.generation).toBe(1);
          expect(run1.book.matches).toHaveLength(1);
          expect(run1.book.matches[0]!.costBasisPln.toString(10)).toBe(
            f.expectedGen1MatchCost,
          );
          expect(run1.book.matches[0]!.realizedGainPln.toString(10)).toBe(
            f.expectedGen1Gain,
          );

          return { portfolioId: port.id, instrumentId: inst.id, sellId: sId };
        },
        { pool: appPool },
      );

      // Foreign user -> 404 NotFoundError
      await expect(
        withScope(
          foreignCtx,
          async (tx) => getCurrentPortfolioLots(tx, portfolioId),
          { pool: appPool },
        ),
      ).rejects.toBeInstanceOf(NotFoundError);

      // Viewer cannot recompute lots (throws 403 ForbiddenError / RLS violation)
      await expect(
        withScope(
          viewerCtx,
          async (tx) => recomputePortfolioLots(tx, portfolioId, []),
          { pool: appPool },
        ),
      ).rejects.toThrow();

      // Retroactive backdated buy -> generation 2 recomputed, generation 1 preserved in history!
      const backdatedBuyId = await withScope(
        ownerCtx,
        async (tx) => {
          const f = fifoFixture.retroactiveBackdatedBuy;
          const b0Id = await record(tx, {
            portfolioId,
            instrument: instrumentId,
            kind: "buy",
            occurredAt: f.backdatedBuy.occurredAt,
            sequence: 0,
            taxDay: f.backdatedBuy.taxDay,
            quantity: {
              atoms: BigInt(f.backdatedBuy.quantity.atoms),
              scale: f.backdatedBuy.quantity.scale,
            },
            gross: { minor: BigInt(f.backdatedBuy.grossMinor), currency: "PLN" },
            fee: { minor: BigInt(f.backdatedBuy.feeMinor), currency: "PLN" },
            externalId: f.backdatedBuy.label,
          });

          const trades = await listPortfolioTrades(tx, portfolioId);
          const priced: PricedTrade[] = trades.map((t) => ({
            ...t,
            instrument: t.instrumentId,
            grossPln: t.gross?.minor ?? 0n,
            feePln: t.fee?.minor ?? 0n,
          }));

          const run2 = await recomputePortfolioLots(tx, portfolioId, priced, {
            reason: "backdated_trade",
            triggerTradeId: b0Id,
          });
          expect(run2.generation).toBe(2);
          expect(run2.book.matches).toHaveLength(1);
          expect(run2.book.matches[0]!.buyTradeId).toBe(b0Id);
          expect(run2.book.matches[0]!.sellTradeId).toBe(sellId);
          expect(run2.book.matches[0]!.costBasisPln.toString(10)).toBe(
            f.expectedGen2MatchCost,
          );
          expect(run2.book.matches[0]!.realizedGainPln.toString(10)).toBe(
            f.expectedGen2Gain,
          );

          // History preservation checks
          const runs = await listPortfolioLotRuns(tx, portfolioId);
          expect(runs.map((r) => ({ gen: r.generation, isCurrent: r.isCurrent }))).toEqual([
            { gen: 1, isCurrent: false },
            { gen: 2, isCurrent: true },
          ]);

          const currentLots = await getCurrentPortfolioLots(tx, portfolioId);
          expect(currentLots).toHaveLength(3);

          const allMatches = await getPortfolioLotMatches(tx, portfolioId, {
            includeHistory: true,
          });
          expect(allMatches).toHaveLength(2);
          expect(allMatches[0]!.recalcGeneration).toBe(1);
          expect(allMatches[0]!.isCurrent).toBe(false);
          expect(allMatches[0]!.costBasisPln).toBe(1010n);
          expect(allMatches[1]!.recalcGeneration).toBe(2);
          expect(allMatches[1]!.isCurrent).toBe(true);
          expect(allMatches[1]!.costBasisPln).toBe(606n);

          // Historical matches cannot be deleted or tampered with
          await tx.client.query("SAVEPOINT sp_del_match");
          await expect(
            tx.client.query("DELETE FROM public.lot_matches WHERE id = $1::uuid", [
              allMatches[0]!.id,
            ]),
          ).rejects.toMatchObject({ code: "42501" });
          await tx.client.query("ROLLBACK TO SAVEPOINT sp_del_match");

          await tx.client.query("SAVEPOINT sp_revive_match");
          await expect(
            tx.client.query(
              "UPDATE public.lot_matches SET is_current = true WHERE id = $1::uuid",
              [allMatches[0]!.id],
            ),
          ).rejects.toMatchObject({ code: "22023" });
          await tx.client.query("ROLLBACK TO SAVEPOINT sp_revive_match");

          return b0Id;
        },
        { pool: appPool },
      );

      // Superseding the backdated buy triggers deterministic generation 3
      await withScope(
        ownerCtx,
        async (tx) => {
          const amendedBuyId = await supersedeTrade(tx, backdatedBuyId, {
            gross: { minor: 700n, currency: "PLN" },
            fee: { minor: 7n, currency: "PLN" },
          });
          const trades = await listPortfolioTrades(tx, portfolioId);
          const priced: PricedTrade[] = trades.map((t) => ({
            ...t,
            instrument: t.instrumentId,
            grossPln: t.gross?.minor ?? 0n,
            feePln: t.fee?.minor ?? 0n,
          }));
          const run3 = await recomputePortfolioLots(tx, portfolioId, priced, {
            reason: "supersede",
            triggerTradeId: amendedBuyId,
          });
          expect(run3.generation).toBe(3);
          expect(run3.book.matches[0]!.costBasisPln).toBe(707n);
          expect(run3.book.matches[0]!.realizedGainPln).toBe(2278n);

          const allMatches = await getPortfolioLotMatches(tx, portfolioId, {
            includeHistory: true,
          });
          expect(allMatches).toHaveLength(3);
          expect(allMatches.map((m) => m.recalcGeneration)).toEqual([1, 2, 3]);
          expect(allMatches.map((m) => m.isCurrent)).toEqual([false, false, true]);
        },
        { pool: appPool },
      );

      // Concurrent recomputePortfolioLots on the same portfolio serializes cleanly via portfolio FOR UPDATE lock
      const [concA, concB] = await Promise.all([
        withScope(
          ownerCtx,
          async (tx) => {
            const trades = await listPortfolioTrades(tx, portfolioId);
            return recomputePortfolioLots(tx, portfolioId, pricePlnTrades(trades), {
              reason: "manual",
            });
          },
          { pool: appPool },
        ),
        withScope(
          ownerCtx,
          async (tx) => {
            const trades = await listPortfolioTrades(tx, portfolioId);
            return recomputePortfolioLots(tx, portfolioId, pricePlnTrades(trades), {
              reason: "manual",
            });
          },
          { pool: appPool },
        ),
      ]);
      expect([concA.generation, concB.generation].sort((a, b) => a - b)).toEqual([4, 5]);

      // Voiding the sell trade -> generation 6 has 0 current matches while keeping all historical matches intact
      await withScope(
        ownerCtx,
        async (tx) => {
          await voidTrade(tx, sellId);
          const trades = await listPortfolioTrades(tx, portfolioId);
          const run6 = await recomputePortfolioLots(
            tx,
            portfolioId,
            pricePlnTrades(trades),
            { reason: "void", triggerTradeId: sellId },
          );
          expect(run6.generation).toBe(6);
          expect(run6.book.matches).toHaveLength(0);
          expect(run6.book.lots).toHaveLength(3);

          const currentMatches = await getPortfolioLotMatches(tx, portfolioId);
          expect(currentMatches).toHaveLength(0);

          const fullMatchHistory = await getPortfolioLotMatches(tx, portfolioId, {
            includeHistory: true,
          });
          expect(fullMatchHistory).toHaveLength(5);
          expect(fullMatchHistory.every((m) => !m.isCurrent)).toBe(true);
        },
        { pool: appPool },
      );
    });
  });
});
