import { assertPgBigInt, gcdBigInt, roundRatio } from "./money.js";
import { type Qty, type Ratio, ValidationError } from "./types.js";

export const PERSONAL_INFLATION_CALC_VERSION =
  "personal_inflation.laspeyres.l1.v1" as const;

export const PERSONAL_INFLATION_L2_CALC_VERSION =
  "personal_inflation.laspeyres.l2.v1" as const;

export const PERSONAL_INFLATION_SOURCE_KINDS = [
  "contract",
  "subscription",
  "scheduled_flow",
  "energy",
  "receipt_basket",
] as const;
export type PersonalInflationSourceKind =
  (typeof PERSONAL_INFLATION_SOURCE_KINDS)[number];

export const PERSONAL_INFLATION_EXCLUSION_REASONS = [
  "only_in_base",
  "only_in_current",
  "variable_bill_no_quantity",
  "cadence_mismatch",
  "non_recurring_once",
  "unconfirmed",
  "missing_fx",
  "different_unit",
  "invalid_pair",
  "already_in_level_1",
  "different_assortment",
  "missing_data",
  "private_basket_hidden_in_shared_view",
] as const;
export type PersonalInflationExclusionReason =
  (typeof PERSONAL_INFLATION_EXCLUSION_REASONS)[number];

export type PricePairQty = Qty & { readonly unit?: string };

export interface PricePair {
  readonly key: string;
  readonly basePrice: Ratio;
  readonly currentPrice: Ratio;
  readonly baseQty: PricePairQty;
  readonly currentQty: PricePairQty;
}

export interface Inflation {
  readonly rate: Ratio | null;
  readonly priceDelta: bigint;
  readonly quantityDelta: bigint;
  readonly mixDelta: bigint | null;
  readonly matched: number;
  readonly excluded: number;
}

export interface PriceIndexContribution {
  readonly key: string;
  readonly basePrice: Ratio;
  readonly currentPrice: Ratio;
  readonly baseQty: PricePairQty;
  readonly currentQty: PricePairQty;
  readonly baseSpendMinor: bigint;
  readonly currentSpendMinor: bigint;
  readonly priceDeltaMinor: bigint;
  readonly quantityDeltaMinor: bigint;
  readonly rate: Ratio;
}

export interface PriceIndexAnalysis {
  readonly inflation: Inflation;
  readonly matchedBaseSpendMinor: bigint;
  readonly matchedCurrentSpendMinor: bigint;
  readonly items: readonly PriceIndexContribution[];
}

const MAX_QTY_SCALE = 18;

function reduceSigned(n: bigint, d: bigint): Ratio {
  if (typeof n !== "bigint" || typeof d !== "bigint") {
    throw new TypeError("Ratio numerator and denominator must be bigint");
  }
  if (d === 0n) {
    throw new RangeError("Ratio denominator d must be non-zero");
  }
  if (n === 0n) {
    return { n: 0n, d: 1n };
  }
  const signedN = d < 0n ? -n : n;
  const posD = d < 0n ? -d : d;
  const g = gcdBigInt(signedN, posD);
  return { n: signedN / g, d: posD / g };
}

function addRatio(a: Ratio, b: Ratio): Ratio {
  return reduceSigned(a.n * b.d + b.n * a.d, a.d * b.d);
}

function subRatio(a: Ratio, b: Ratio): Ratio {
  return reduceSigned(a.n * b.d - b.n * a.d, a.d * b.d);
}

function mulRatio(a: Ratio, b: Ratio): Ratio {
  return reduceSigned(a.n * b.n, a.d * b.d);
}

function divRatio(a: Ratio, b: Ratio): Ratio {
  if (b.n === 0n) {
    throw new RangeError("Division by zero ratio");
  }
  return reduceSigned(a.n * b.d, a.d * b.n);
}

function qtyToRatio(qty: Qty): Ratio {
  return reduceSigned(qty.atoms, 10n ** BigInt(qty.scale));
}

function isComparableQty(qty: PricePairQty | undefined): qty is PricePairQty {
  return (
    Boolean(qty) &&
    typeof qty === "object" &&
    typeof qty.atoms === "bigint" &&
    qty.atoms > 0n &&
    typeof qty.scale === "number" &&
    Number.isInteger(qty.scale) &&
    qty.scale >= 0 &&
    qty.scale <= MAX_QTY_SCALE
  );
}

function isPositiveRatio(ratio: Ratio | undefined): ratio is Ratio {
  return (
    Boolean(ratio) &&
    typeof ratio === "object" &&
    typeof ratio.n === "bigint" &&
    typeof ratio.d === "bigint" &&
    ratio.n > 0n &&
    ratio.d > 0n
  );
}

function floorDivRatio(ratio: Ratio): {
  readonly floor: bigint;
  readonly remN: bigint;
  readonly d: bigint;
} {
  const { n, d } = ratio;
  if (n >= 0n) {
    return { floor: n / d, remN: n % d, d };
  }
  const rem = n % d;
  if (rem === 0n) {
    return { floor: n / d, remN: 0n, d };
  }
  return { floor: n / d - 1n, remN: rem + d, d };
}

/**
 * Deterministically allocates an exact integer `targetTotal` across rational
 * item targets using largest-remainder on fractional parts (exact cross-
 * multiplication, tie-break by `key ASC`, then original index ASC).
 */
function allocateRationalLargestRemainder(
  targetTotal: bigint,
  entries: readonly { readonly key: string; readonly ratio: Ratio }[],
): bigint[] {
  const count = entries.length;
  if (count === 0) return [];
  const parts = entries.map((e, idx) => {
    const fd = floorDivRatio(e.ratio);
    return {
      idx,
      key: e.key,
      floor: fd.floor,
      remN: fd.remN,
      d: fd.d,
    };
  });

  let baseSum = 0n;
  for (const p of parts) {
    baseSum += p.floor;
  }

  let diff = targetTotal - baseSum;
  const allocated = parts.map((p) => p.floor);

  if (diff > 0n) {
    const sorted = [...parts].sort((a, b) => {
      const lhs = b.remN * a.d;
      const rhs = a.remN * b.d;
      if (lhs !== rhs) return lhs > rhs ? 1 : -1;
      if (a.key !== b.key) return a.key < b.key ? -1 : 1;
      return a.idx - b.idx;
    });
    const bumpCount = Number(diff);
    for (let i = 0; i < bumpCount; i += 1) {
      const slot = sorted[i % count]!;
      allocated[slot.idx] = allocated[slot.idx]! + 1n;
    }
  } else if (diff < 0n) {
    const sorted = [...parts].sort((a, b) => {
      const lhs = a.remN * b.d;
      const rhs = b.remN * a.d;
      if (lhs !== rhs) return lhs > rhs ? 1 : -1;
      if (a.key !== b.key) return a.key > b.key ? -1 : 1;
      return b.idx - a.idx;
    });
    const dropCount = Number(-diff);
    for (let i = 0; i < dropCount; i += 1) {
      const slot = sorted[i % count]!;
      allocated[slot.idx] = allocated[slot.idx]! - 1n;
    }
  }

  return allocated;
}

/**
 * Pure exact `bigint`/`Ratio` Laspeyres personal inflation decomposition with
 * per-item contributions:
 * - Comparable basket index: `rate = Σ(p1·q0) / Σ(p0·q0) − 1`
 * - Price effect: `priceDelta = round(Σ(p1 − p0)·q0)`
 * - Quantity effect: `quantityDelta = matchedChange − priceDelta` (exact integer minor conservation)
 * - Mix / outside-basket residual: `mixDelta = totalChange − priceDelta − quantityDelta` (or `null` when `totalChange` is omitted)
 * - Per-item contributions conserve headline `priceDelta`, `quantityDelta`, and spend change exactly:
 *   `Σ item.priceDeltaMinor === inflation.priceDelta`,
 *   `Σ item.quantityDeltaMinor === inflation.quantityDelta`,
 *   `item.priceDeltaMinor + item.quantityDeltaMinor === item.currentSpendMinor - item.baseSpendMinor`.
 *
 * Invalid or unit-mismatched rows are safely skipped and added to `excluded`.
 */
export function analyzePriceIndex(
  rows: readonly PricePair[],
  totalChange?: bigint,
  excluded = 0,
): PriceIndexAnalysis {
  if (!Array.isArray(rows)) {
    throw new ValidationError("priceIndex rows must be an array", {
      code: "INVALID_PRICE_PAIRS",
    });
  }
  if (!Number.isInteger(excluded) || excluded < 0) {
    throw new ValidationError("excluded count must be a non-negative integer", {
      code: "INVALID_EXCLUDED_COUNT",
    });
  }
  if (totalChange !== undefined) {
    assertPgBigInt(totalChange, "totalChange");
  }

  let sumP0Q0: Ratio = { n: 0n, d: 1n };
  let sumP1Q0: Ratio = { n: 0n, d: 1n };
  let sumP1Q1: Ratio = { n: 0n, d: 1n };
  let skippedInvalid = 0;
  const rawItems: Array<{
    readonly key: string;
    readonly p0: Ratio;
    readonly p1: Ratio;
    readonly baseQty: PricePairQty;
    readonly currentQty: PricePairQty;
    readonly p0q0: Ratio;
    readonly p1q1: Ratio;
    readonly rawPriceDelta: Ratio;
    readonly pairRate: Ratio;
  }> = [];

  for (const row of rows) {
    if (
      !row ||
      typeof row !== "object" ||
      typeof row.key !== "string" ||
      row.key.trim().length === 0 ||
      !isPositiveRatio(row.basePrice) ||
      !isPositiveRatio(row.currentPrice) ||
      !isComparableQty(row.baseQty) ||
      !isComparableQty(row.currentQty)
    ) {
      skippedInvalid += 1;
      continue;
    }

    const baseUnit =
      row.baseQty.unit !== undefined ? row.baseQty.unit.trim() : undefined;
    const currentUnit =
      row.currentQty.unit !== undefined ? row.currentQty.unit.trim() : undefined;
    if (baseUnit !== currentUnit) {
      skippedInvalid += 1;
      continue;
    }

    const p0 = reduceSigned(row.basePrice.n, row.basePrice.d);
    const p1 = reduceSigned(row.currentPrice.n, row.currentPrice.d);
    const q0 = qtyToRatio(row.baseQty);
    const q1 = qtyToRatio(row.currentQty);

    const p0q0 = mulRatio(p0, q0);
    const p1q0 = mulRatio(p1, q0);
    const p1q1 = mulRatio(p1, q1);

    sumP0Q0 = addRatio(sumP0Q0, p0q0);
    sumP1Q0 = addRatio(sumP1Q0, p1q0);
    sumP1Q1 = addRatio(sumP1Q1, p1q1);

    const rawPriceDelta = subRatio(p1q0, p0q0);
    const pairRate = divRatio(subRatio(p1, p0), p0);

    rawItems.push({
      key: row.key.trim(),
      p0,
      p1,
      baseQty: row.baseQty,
      currentQty: row.currentQty,
      p0q0,
      p1q1,
      rawPriceDelta,
      pairRate,
    });
  }

  const totalExcluded = excluded + skippedInvalid;
  if (rawItems.length === 0 || sumP0Q0.n <= 0n) {
    return {
      inflation: {
        rate: null,
        priceDelta: 0n,
        quantityDelta: 0n,
        mixDelta: null,
        matched: 0,
        excluded: totalExcluded,
      },
      matchedBaseSpendMinor: 0n,
      matchedCurrentSpendMinor: 0n,
      items: [],
    };
  }

  const priceNumRatio = subRatio(sumP1Q0, sumP0Q0);
  const rate = divRatio(priceNumRatio, sumP0Q0);

  const matchedBaseSpendMinor = assertPgBigInt(
    roundRatio(sumP0Q0.n, sumP0Q0.d),
    "matchedBaseSpendMinor",
  );
  const matchedCurrentSpendMinor = assertPgBigInt(
    roundRatio(sumP1Q1.n, sumP1Q1.d),
    "matchedCurrentSpendMinor",
  );
  const matchedSpendDelta = assertPgBigInt(
    matchedCurrentSpendMinor - matchedBaseSpendMinor,
    "matchedSpendDelta",
  );
  const priceDelta = assertPgBigInt(
    roundRatio(priceNumRatio.n, priceNumRatio.d),
    "priceDelta",
  );
  const quantityDelta = assertPgBigInt(
    matchedSpendDelta - priceDelta,
    "quantityDelta",
  );
  const mixDelta =
    totalChange !== undefined
      ? assertPgBigInt(totalChange - priceDelta - quantityDelta, "mixDelta")
      : null;

  const baseSpendAlloc = allocateRationalLargestRemainder(
    matchedBaseSpendMinor,
    rawItems.map((it) => ({ key: it.key, ratio: it.p0q0 })),
  );
  const curSpendAlloc = allocateRationalLargestRemainder(
    matchedCurrentSpendMinor,
    rawItems.map((it) => ({ key: it.key, ratio: it.p1q1 })),
  );
  const priceDeltaAlloc = allocateRationalLargestRemainder(
    priceDelta,
    rawItems.map((it) => ({ key: it.key, ratio: it.rawPriceDelta })),
  );

  const items: PriceIndexContribution[] = rawItems.map((it, idx) => {
    const baseSpendMinor = assertPgBigInt(
      baseSpendAlloc[idx]!,
      "pair baseSpendMinor",
    );
    const currentSpendMinor = assertPgBigInt(
      curSpendAlloc[idx]!,
      "pair currentSpendMinor",
    );
    const priceDeltaMinor = assertPgBigInt(
      priceDeltaAlloc[idx]!,
      "pair priceDeltaMinor",
    );
    const pairSpendDelta = assertPgBigInt(
      currentSpendMinor - baseSpendMinor,
      "pair totalChange",
    );
    const quantityDeltaMinor = assertPgBigInt(
      pairSpendDelta - priceDeltaMinor,
      "pair quantityDeltaMinor",
    );
    return {
      key: it.key,
      basePrice: it.p0,
      currentPrice: it.p1,
      baseQty: it.baseQty,
      currentQty: it.currentQty,
      baseSpendMinor,
      currentSpendMinor,
      priceDeltaMinor,
      quantityDeltaMinor,
      rate: it.pairRate,
    };
  });

  return {
    inflation: {
      rate,
      priceDelta,
      quantityDelta,
      mixDelta,
      matched: items.length,
      excluded: totalExcluded,
    },
    matchedBaseSpendMinor,
    matchedCurrentSpendMinor,
    items,
  };
}

/**
 * Brief domain interface:
 * `priceIndex(rows: PricePair[], totalChange?: bigint, excluded?: number): Inflation`
 */
export function priceIndex(
  rows: readonly PricePair[],
  totalChange?: bigint,
  excluded = 0,
): Inflation {
  return analyzePriceIndex(rows, totalChange, excluded).inflation;
}

/**
 * Computes exact discrete monthly-compounded variable expense indexing for a
 * single Forecast scenario month `m` (`1..12`) using pure `bigint` rational math:
 *
 * `indexedMinor(m) = round(monthlyVariableMinor * (1 + annualRate / 12)^m)`
 * `deltaOutflowMinor(m) = monthlyVariableMinor - indexedMinor(m)`
 *
 * Positive inflation yields a negative `deltaOutflowMinor` (additional cash
 * outflow) while leaving known fixed scheduled flows, subscriptions, loans,
 * and historical ledger transactions completely untouched.
 */
export function indexVariableExpenseForMonth(
  monthlyVariableMinor: bigint,
  annualInflationRate: Ratio,
  monthIndex: number,
): { readonly indexedMinor: bigint; readonly deltaOutflowMinor: bigint } {
  const baseMinor = assertPgBigInt(
    monthlyVariableMinor,
    "monthlyVariableMinor",
  );
  if (baseMinor < 0n) {
    throw new ValidationError(
      "monthlyVariableMinor magnitude must be non-negative",
      { code: "INVALID_AMOUNT" },
    );
  }
  if (!Number.isInteger(monthIndex) || monthIndex < 1 || monthIndex > 12) {
    throw new ValidationError(
      "monthIndex must be an integer between 1 and 12",
      { code: "INVALID_FORECAST_MONTH" },
    );
  }
  if (
    !annualInflationRate ||
    typeof annualInflationRate.n !== "bigint" ||
    typeof annualInflationRate.d !== "bigint" ||
    annualInflationRate.d <= 0n
  ) {
    throw new ValidationError(
      "annualInflationRate must be a Ratio with positive denominator d > 0",
      { code: "INVALID_INFLATION_RATE" },
    );
  }
  const normalized = reduceSigned(
    annualInflationRate.n,
    annualInflationRate.d,
  );
  if (normalized.n <= -normalized.d) {
    throw new ValidationError(
      "annualInflationRate must be strictly greater than -100%",
      { code: "INVALID_INFLATION_RATE" },
    );
  }
  if (normalized.n > normalized.d * 10n) {
    throw new ValidationError(
      "annualInflationRate cannot exceed +1000%",
      { code: "INVALID_INFLATION_RATE" },
    );
  }

  if (baseMinor === 0n || normalized.n === 0n) {
    return { indexedMinor: baseMinor, deltaOutflowMinor: 0n };
  }

  const step = reduceSigned(
    12n * normalized.d + normalized.n,
    12n * normalized.d,
  );
  const powN = step.n ** BigInt(monthIndex);
  const powD = step.d ** BigInt(monthIndex);
  const rawIndexed = roundRatio(baseMinor * powN, powD);
  const indexedMinor = rawIndexed < 0n ? 0n : rawIndexed;
  const deltaOutflowMinor = assertPgBigInt(
    baseMinor - indexedMinor,
    "variable expense inflation delta",
  );

  return { indexedMinor, deltaOutflowMinor };
}

/**
 * Formats a signed rational rate (e.g. `{ n: 9n, d: 125n }`) as a canonical
 * percentage string (`"+7.20%"`) using exact `bigint` rounding (zero floats).
 */
export function formatRatioPercentExact(
  ratio: Ratio,
  fractionDigits = 2,
  options: { readonly signed?: boolean } = {},
): string {
  const digits = Math.max(0, Math.min(6, Math.trunc(fractionDigits)));
  const norm = reduceSigned(ratio.n, ratio.d);
  const scale = 10n ** BigInt(digits);
  const scaledPct = roundRatio(norm.n * 100n * scale, norm.d);
  const isNeg = scaledPct < 0n;
  const absVal = isNeg ? -scaledPct : scaledPct;
  const raw = absVal.toString(10);

  let text: string;
  if (digits === 0) {
    text = raw;
  } else if (raw.length <= digits) {
    text = `0.${raw.padStart(digits, "0")}`;
  } else {
    const splitAt = raw.length - digits;
    text = `${raw.slice(0, splitAt)}.${raw.slice(splitAt)}`;
  }

  const prefix = isNeg ? "-" : options.signed && absVal > 0n ? "+" : "";
  return `${prefix}${text}%`;
}
