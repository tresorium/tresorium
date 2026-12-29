export interface BondPositionSummaryInput {
  readonly position: {
    readonly redeemedOn: string | null;
  };
  readonly valuation: {
    readonly redemptionMinor: string;
    readonly accruedMinor: string;
  } | null;
}

export interface BondsTotalsSummary {
  readonly redemptionMinor: string | null;
  readonly accruedMinor: string | null;
  readonly activeCount: number;
  readonly valuedCount: number;
  readonly unvaluedCount: number;
  readonly isPartial: boolean;
  readonly isAllUnvalued: boolean;
}

/**
 * Aggregates active bond valuations honestly:
 * - If active positions exist and none are valued, returns `null` totals (`isAllUnvalued = true`)
 *   instead of misleading `0,00 zł`.
 * - If some active positions lack valuation, marks `isPartial = true` with exact `valuedCount` vs `activeCount`.
 */
export function summarizeBondTotals(
  positions: readonly BondPositionSummaryInput[],
): BondsTotalsSummary {
  let redemptionMinor = 0n;
  let accruedMinor = 0n;
  let activeCount = 0;
  let valuedCount = 0;

  for (const entry of positions) {
    if (entry.position.redeemedOn !== null) continue;
    activeCount += 1;
    if (entry.valuation) {
      valuedCount += 1;
      redemptionMinor += BigInt(entry.valuation.redemptionMinor);
      accruedMinor += BigInt(entry.valuation.accruedMinor);
    }
  }

  const unvaluedCount = Math.max(0, activeCount - valuedCount);
  const isAllUnvalued = activeCount > 0 && valuedCount === 0;
  const isPartial = activeCount > 0 && valuedCount > 0 && valuedCount < activeCount;

  return {
    redemptionMinor: isAllUnvalued ? null : redemptionMinor.toString(10),
    accruedMinor: isAllUnvalued ? null : accruedMinor.toString(10),
    activeCount,
    valuedCount,
    unvaluedCount,
    isPartial,
    isAllUnvalued,
  };
}
