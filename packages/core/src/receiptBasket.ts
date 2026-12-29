import {
  assertPgBigInt,
  gcdBigInt,
  normalizeCurrency,
  reducePositiveRatio,
} from "./money.js";
import {
  type Money,
  type Qty,
  type Ratio,
  ValidationError,
} from "./types.js";

export const BASKET_UNITS = ["g", "kg", "ml", "l", "piece"] as const;
export type BasketUnit = (typeof BASKET_UNITS)[number];

export const CANONICAL_BASKET_UNITS = ["kg", "l", "piece"] as const;
export type CanonicalBasketUnit = (typeof CANONICAL_BASKET_UNITS)[number];

export interface BasketLine {
  readonly sku: string;
  readonly amount: Money;
  readonly quantityMilli: bigint;
  readonly pack: Qty;
  readonly unit: BasketUnit;
}

export interface NormalizedBasketLine {
  readonly quantity: Qty;
  readonly unitPrice: Ratio;
  readonly canonicalUnit: CanonicalBasketUnit;
  readonly packCanonical: Qty;
}

export interface ShrinkflationAssessment {
  readonly shrinkflation: boolean;
  readonly basePack: Qty;
  readonly currentPack: Qty;
  readonly canonicalUnit: CanonicalBasketUnit;
  readonly packSizeChangeRatio: Ratio;
  readonly unitPriceChangeRatio: Ratio;
}

export type BasketComparabilityResult =
  | {
      readonly comparable: true;
      readonly canonicalUnit: CanonicalBasketUnit;
    }
  | {
      readonly comparable: false;
      readonly reason:
        | "different_assortment"
        | "different_unit"
        | "currency_mismatch";
    };

const MAX_PACK_SCALE = 18;
const MAX_SKU_LEN = 120;

export function canonicalizeBasketUnit(unit: BasketUnit): {
  readonly canonicalUnit: CanonicalBasketUnit;
  readonly scaleShift: number;
} {
  switch (unit) {
    case "g":
      return { canonicalUnit: "kg", scaleShift: 3 };
    case "kg":
      return { canonicalUnit: "kg", scaleShift: 0 };
    case "ml":
      return { canonicalUnit: "l", scaleShift: 3 };
    case "l":
      return { canonicalUnit: "l", scaleShift: 0 };
    case "piece":
      return { canonicalUnit: "piece", scaleShift: 0 };
    default:
      throw new ValidationError(
        `Unsupported basket unit "${String(unit)}"; expected g, kg, ml, l, or piece`,
        { code: "INVALID_BASKET_UNIT" },
      );
  }
}

export function normalizePositiveQty(atoms: bigint, scale: number): Qty {
  if (typeof atoms !== "bigint" || atoms <= 0n) {
    throw new ValidationError("Quantity atoms must be a positive bigint", {
      code: "INVALID_BASKET_QUANTITY",
    });
  }
  if (!Number.isInteger(scale) || scale < 0) {
    throw new ValidationError("Quantity scale must be a non-negative integer", {
      code: "INVALID_BASKET_QUANTITY",
    });
  }

  let curAtoms = atoms;
  let curScale = scale;
  while (curScale > 0 && curAtoms % 10n === 0n) {
    curAtoms /= 10n;
    curScale -= 1;
  }

  if (curScale > MAX_PACK_SCALE) {
    throw new ValidationError(
      `Normalized quantity scale (${curScale}) exceeds maximum supported scale (${MAX_PACK_SCALE})`,
      { code: "INVALID_BASKET_QUANTITY" },
    );
  }

  return { atoms: curAtoms, scale: curScale };
}

function qtyToPositiveRatio(qty: Qty): Ratio {
  return reducePositiveRatio(qty.atoms, 10n ** BigInt(qty.scale));
}

function comparePositiveRatios(a: Ratio, b: Ratio): -1 | 0 | 1 {
  const lhs = a.n * b.d;
  const rhs = b.n * a.d;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

function relativeChangeRatio(base: Ratio, current: Ratio): Ratio {
  const num = current.n * base.d - base.n * current.d;
  const den = base.n * current.d;
  if (num === 0n) return { n: 0n, d: 1n };
  const g = gcdBigInt(num, den);
  return { n: num / g, d: den / g };
}

/**
 * Pure exact `bigint`/`Ratio` normalization of a receipt basket line into
 * canonical units (`kg`, `l`, `piece`):
 * - `g` -> `kg` (scale + 3), `ml` -> `l` (scale + 3), `kg`/`l`/`piece` unchanged.
 * - `quantity = (quantityMilli / 1000) * packCanonical`, stripped of trailing
 *   decimal zeros so `1 kg` === `1000 g` and `1 l` === `1000 ml`.
 * - `unitPrice = amount.minor / quantity` (exact reduced minor per canonical unit).
 */
export function normalizeLine(line: BasketLine): NormalizedBasketLine {
  if (!line || typeof line !== "object") {
    throw new ValidationError("Basket line must be an object", {
      code: "INVALID_BASKET_LINE",
    });
  }
  const sku = typeof line.sku === "string" ? line.sku.trim() : "";
  if (sku.length === 0 || sku.length > MAX_SKU_LEN) {
    throw new ValidationError(
      `Basket line SKU must be between 1 and ${MAX_SKU_LEN} characters`,
      { code: "INVALID_BASKET_SKU" },
    );
  }
  if (!line.amount || typeof line.amount !== "object") {
    throw new ValidationError("Basket line amount is required", {
      code: "INVALID_BASKET_AMOUNT",
    });
  }
  const minorVal = assertPgBigInt(line.amount.minor, "basketLine.amount.minor");
  if (minorVal <= 0n) {
    throw new ValidationError("Basket line amount.minor must be positive", {
      code: "INVALID_BASKET_AMOUNT",
    });
  }
  normalizeCurrency(line.amount.currency);

  const qtyMilli = assertPgBigInt(
    line.quantityMilli,
    "basketLine.quantityMilli",
  );
  if (qtyMilli <= 0n) {
    throw new ValidationError("Basket line quantityMilli must be positive", {
      code: "INVALID_BASKET_QUANTITY",
    });
  }

  if (
    !line.pack ||
    typeof line.pack !== "object" ||
    typeof line.pack.atoms !== "bigint" ||
    line.pack.atoms <= 0n ||
    !Number.isInteger(line.pack.scale) ||
    line.pack.scale < 0 ||
    line.pack.scale > MAX_PACK_SCALE
  ) {
    throw new ValidationError(
      "Basket line pack requires positive bigint atoms and integer scale in 0..18",
      { code: "INVALID_BASKET_PACK" },
    );
  }

  const { canonicalUnit, scaleShift } = canonicalizeBasketUnit(line.unit);
  const packCanonical = normalizePositiveQty(
    line.pack.atoms,
    line.pack.scale + scaleShift,
  );
  const quantity = normalizePositiveQty(
    qtyMilli * packCanonical.atoms,
    3 + packCanonical.scale,
  );

  // unitPrice = minor / (quantity.atoms / 10^quantity.scale) = (minor * 10^quantity.scale) / quantity.atoms
  const unitPrice = reducePositiveRatio(
    minorVal * 10n ** BigInt(quantity.scale),
    quantity.atoms,
  );

  return {
    quantity,
    unitPrice,
    canonicalUnit,
    packCanonical,
  };
}

/**
 * Checks whether two receipt basket lines can be compared across periods.
 * Rejects different SKUs (`different_assortment`), different currencies
 * (`currency_mismatch`), and incompatible units (`different_unit`, e.g. `ml` vs `g`).
 */
export function areBasketLinesComparable(
  base: BasketLine,
  current: BasketLine,
): BasketComparabilityResult {
  const baseSku = base.sku.trim().toLowerCase();
  const curSku = current.sku.trim().toLowerCase();
  if (baseSku.length === 0 || curSku.length === 0 || baseSku !== curSku) {
    return { comparable: false, reason: "different_assortment" };
  }

  const baseCcy = normalizeCurrency(base.amount.currency);
  const curCcy = normalizeCurrency(current.amount.currency);
  if (baseCcy !== curCcy) {
    return { comparable: false, reason: "currency_mismatch" };
  }

  const baseCanonical = canonicalizeBasketUnit(base.unit).canonicalUnit;
  const curCanonical = canonicalizeBasketUnit(current.unit).canonicalUnit;
  if (baseCanonical !== curCanonical) {
    return { comparable: false, reason: "different_unit" };
  }

  return { comparable: true, canonicalUnit: baseCanonical };
}

/**
 * Evaluates whether a comparable SKU experienced shrinkflation between base
 * and current periods: pack size strictly shrank (`currentPack < basePack`)
 * while unit price strictly increased (`currentUnitPrice > baseUnitPrice`).
 */
export function detectShrinkflation(params: {
  readonly basePack: Qty;
  readonly currentPack: Qty;
  readonly baseUnitPrice: Ratio;
  readonly currentUnitPrice: Ratio;
  readonly canonicalUnit: CanonicalBasketUnit;
}): ShrinkflationAssessment {
  const basePackNorm = normalizePositiveQty(
    params.basePack.atoms,
    params.basePack.scale,
  );
  const curPackNorm = normalizePositiveQty(
    params.currentPack.atoms,
    params.currentPack.scale,
  );
  const basePackRatio = qtyToPositiveRatio(basePackNorm);
  const curPackRatio = qtyToPositiveRatio(curPackNorm);
  const basePriceNorm = reducePositiveRatio(
    params.baseUnitPrice.n,
    params.baseUnitPrice.d,
  );
  const curPriceNorm = reducePositiveRatio(
    params.currentUnitPrice.n,
    params.currentUnitPrice.d,
  );

  const packShrank = comparePositiveRatios(curPackRatio, basePackRatio) < 0;
  const unitPriceRose = comparePositiveRatios(curPriceNorm, basePriceNorm) > 0;

  return {
    shrinkflation: packShrank && unitPriceRose,
    basePack: basePackNorm,
    currentPack: curPackNorm,
    canonicalUnit: params.canonicalUnit,
    packSizeChangeRatio: relativeChangeRatio(basePackRatio, curPackRatio),
    unitPriceChangeRatio: relativeChangeRatio(basePriceNorm, curPriceNorm),
  };
}

/**
 * Sums an array of exact decimal `Qty` values into one normalized `Qty`
 * without floating-point arithmetic.
 */
export function sumPositiveQtys(qtys: readonly Qty[]): Qty {
  if (qtys.length === 0) {
    throw new ValidationError("Cannot sum empty Qty list", {
      code: "INVALID_BASKET_QUANTITY",
    });
  }
  let maxScale = 0;
  for (const q of qtys) {
    if (q.scale > maxScale) maxScale = q.scale;
  }
  let totalAtoms = 0n;
  for (const q of qtys) {
    totalAtoms += q.atoms * 10n ** BigInt(maxScale - q.scale);
  }
  return normalizePositiveQty(totalAtoms, maxScale);
}

/**
 * Computes exact quantity-weighted average pack size `totalQuantity / totalPacks`
 * as a normalized `Qty` when exact decimal, or rounded to at most 6 decimal places
 * if `totalPacks` has non-terminating decimal factors (e.g. 3 packs).
 */
export function averagePackQty(
  totalQuantity: Qty,
  totalQuantityMilli: bigint,
): Qty {
  if (totalQuantityMilli <= 0n) {
    throw new ValidationError("totalQuantityMilli must be positive", {
      code: "INVALID_BASKET_QUANTITY",
    });
  }
  // averagePack = (totalQuantity.atoms / 10^totalQuantity.scale) / (totalQuantityMilli / 1000)
  //             = (totalQuantity.atoms * 1000) / (totalQuantityMilli * 10^totalQuantity.scale)
  const exact = reducePositiveRatio(
    totalQuantity.atoms * 1000n,
    totalQuantityMilli * 10n ** BigInt(totalQuantity.scale),
  );
  // Check if denominator divides 10^k for some k <= 6
  let d = exact.d;
  let twos = 0;
  let fives = 0;
  while (d % 2n === 0n) {
    d /= 2n;
    twos += 1;
  }
  while (d % 5n === 0n) {
    d /= 5n;
    fives += 1;
  }
  if (d === 1n) {
    const scale = Math.max(twos, fives);
    if (scale <= MAX_PACK_SCALE) {
      const mul = 2n ** BigInt(scale - twos) * 5n ** BigInt(scale - fives);
      return normalizePositiveQty(exact.n * mul, scale);
    }
  }
  // Fallback exact half-even rounding to 6 decimal places
  const fallbackScale = 6;
  const scaledNum = exact.n * 10n ** BigInt(fallbackScale);
  const q = scaledNum / exact.d;
  const r = scaledNum % exact.d;
  const twiceR = r * 2n;
  let rounded = q;
  if (twiceR > exact.d || (twiceR === exact.d && q % 2n !== 0n)) {
    rounded += 1n;
  }
  return normalizePositiveQty(rounded > 0n ? rounded : 1n, fallbackScale);
}
