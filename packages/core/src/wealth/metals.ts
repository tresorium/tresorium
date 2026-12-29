import {
  assertIsoDay,
  assertPgBigInt,
  convertMoney,
  currencyScale,
  normalizeCurrency,
  parseFxInstrument,
  reducePositiveRatio,
  roundRatio,
  type SupportedCurrency,
} from "../money.js";
import type { Quote } from "../ports.js";
import {
  assertValidRatio,
  type Currency,
  type Day,
  type Id,
  type Ratio,
  ValidationError,
} from "../types.js";

export const PRECIOUS_METAL_CODES = ["XAU", "XAG", "XPT", "XPD"] as const;
export type PreciousMetalCode = (typeof PRECIOUS_METAL_CODES)[number];

export const METAL_FORMS = ["coin", "bar", "other"] as const;
export type MetalForm = (typeof METAL_FORMS)[number];

export const METAL_DISPLAY_UNITS = ["g", "oz"] as const;
export type MetalDisplayUnit = (typeof METAL_DISPLAY_UNITS)[number];

/**
 * Exact NIST Handbook 133 Appendix E conversion factor:
 * 1 international troy ounce = 31.1034768 grams exactly.
 */
export const TROY_OUNCE_GRAMS: Ratio = Object.freeze({
  n: 311034768n,
  d: 10000000n,
});

export const MAX_PURITY_PER_MILLE_N = 1000n;
export const MAX_SPREAD_BPS = 10000n;

const PRECIOUS_METAL_SET: ReadonlySet<string> = new Set(PRECIOUS_METAL_CODES);
const METAL_FORM_SET: ReadonlySet<string> = new Set(METAL_FORMS);
const METAL_DISPLAY_UNIT_SET: ReadonlySet<string> = new Set(METAL_DISPLAY_UNITS);
const STRICT_UNSIGNED_DECIMAL_RE = /^\+?(\d+)(?:\.(\d+))?$/;

export function isPreciousMetalCode(value: unknown): value is PreciousMetalCode {
  return typeof value === "string" && PRECIOUS_METAL_SET.has(value);
}

export function isMetalForm(value: unknown): value is MetalForm {
  return typeof value === "string" && METAL_FORM_SET.has(value);
}

export function isMetalDisplayUnit(value: unknown): value is MetalDisplayUnit {
  return typeof value === "string" && METAL_DISPLAY_UNIT_SET.has(value);
}

export function normalizeMetalLotCode(raw: string): PreciousMetalCode {
  if (typeof raw !== "string") {
    throw new ValidationError("Metal code must be a string", {
      code: "INVALID_METAL_CODE",
    });
  }
  const upper = raw.trim().toUpperCase();
  if (!PRECIOUS_METAL_SET.has(upper)) {
    throw new ValidationError(
      `Unsupported metal code "${raw}"; expected one of ${PRECIOUS_METAL_CODES.join(", ")}`,
      { code: "UNSUPPORTED_METAL_CODE" },
    );
  }
  return upper as PreciousMetalCode;
}

export function assertPurityPerMille(purityPerMille: Ratio): Ratio {
  if (
    !purityPerMille ||
    typeof purityPerMille.n !== "bigint" ||
    typeof purityPerMille.d !== "bigint"
  ) {
    throw new TypeError("purityPerMille must be a Ratio with bigint n and d");
  }
  assertValidRatio(purityPerMille);
  if (purityPerMille.n <= 0n) {
    throw new RangeError("purityPerMille must be strictly positive");
  }
  if (purityPerMille.n > purityPerMille.d * MAX_PURITY_PER_MILLE_N) {
    throw new ValidationError("Metal purity cannot exceed 1000‰", {
      code: "INVALID_METAL_PURITY",
    });
  }
  return reducePositiveRatio(purityPerMille.n, purityPerMille.d);
}

export function assertSpreadBps(spreadBps: bigint): bigint {
  if (typeof spreadBps !== "bigint") {
    throw new TypeError("spreadBps must be a bigint");
  }
  if (spreadBps < 0n || spreadBps > MAX_SPREAD_BPS) {
    throw new ValidationError(
      `Dealer spread must be between 0 and 10000 bps (received ${spreadBps.toString()})`,
      { code: "INVALID_SPREAD_BPS" },
    );
  }
  return spreadBps;
}

function assertNonNegativeMetalRatio(ratio: Ratio, label: string): Ratio {
  if (!ratio || typeof ratio.n !== "bigint" || typeof ratio.d !== "bigint") {
    throw new TypeError(`${label} must be a Ratio with bigint n and d`);
  }
  assertValidRatio(ratio);
  if (ratio.n < 0n) {
    throw new RangeError(`${label} cannot be negative`);
  }
  if (ratio.n === 0n) {
    return { n: 0n, d: 1n };
  }
  return reducePositiveRatio(ratio.n, ratio.d);
}

/**
 * Parses a positive decimal text string (e.g. `"31.1034768"` or `"999.9"`)
 * into an exact reduced `Ratio` without touching IEEE-754 `number`.
 */
export function parsePositiveDecimalToRatio(
  raw: string,
  maxFractionDigits = 24,
): Ratio {
  if (typeof raw !== "string") {
    throw new ValidationError("Decimal value must be a string", {
      code: "INVALID_DECIMAL",
    });
  }
  const trimmed = raw.trim().replace(/,/g, ".");
  const match = STRICT_UNSIGNED_DECIMAL_RE.exec(trimmed);
  if (!match) {
    throw new ValidationError(`Invalid positive decimal "${raw}"`, {
      code: "INVALID_DECIMAL",
    });
  }
  const intPart = match[1]!;
  const fracPart = (match[2] ?? "").replace(/0+$/, "");
  if (fracPart.length > maxFractionDigits) {
    throw new ValidationError(
      `Fractional precision (${fracPart.length}) exceeds maximum ${maxFractionDigits} digits`,
      { code: "INVALID_DECIMAL" },
    );
  }
  const significantInt = intPart.replace(/^0+/, "");
  const combinedDigits = `${significantInt}${fracPart}`.replace(/^0+/, "");
  if (combinedDigits.length === 0) {
    throw new ValidationError("Value must be strictly positive", {
      code: "INVALID_DECIMAL",
    });
  }
  if (combinedDigits.length > 78 || fracPart.length >= 78) {
    throw new ValidationError("Decimal exceeds numeric(78,0) precision", {
      code: "NUMERIC_PRECISION_OVERFLOW",
    });
  }
  return reducePositiveRatio(
    BigInt(combinedDigits),
    10n ** BigInt(fracPart.length),
  );
}

/**
 * Parses a percentage string (`"2"` or `"2.5"`, 0..100 with up to 2 decimals)
 * into exact `bigint` basis points (`0n..10000n`) without floating-point math.
 */
export function percentTextToSpreadBps(raw: string): bigint {
  if (typeof raw !== "string") {
    throw new ValidationError("Spread percent must be a string", {
      code: "INVALID_SPREAD_BPS",
    });
  }
  const trimmed = raw.trim().replace(/,/g, ".");
  const match = STRICT_UNSIGNED_DECIMAL_RE.exec(trimmed);
  if (!match) {
    throw new ValidationError(`Invalid spread percent "${raw}"`, {
      code: "INVALID_SPREAD_BPS",
    });
  }
  const intPart = match[1]!;
  const fracPart = (match[2] ?? "").replace(/0+$/, "");
  if (fracPart.length > 2) {
    throw new ValidationError(
      "Spread percent supports at most 2 decimal places (basis points)",
      { code: "INVALID_SPREAD_BPS" },
    );
  }
  const bpsText = `${intPart}${fracPart.padEnd(2, "0")}`;
  const bps = BigInt(bpsText);
  return assertSpreadBps(bps);
}

/**
 * Formats a positive or zero rational `Ratio` as an exact trimmed decimal
 * string using pure `bigint` long division (never IEEE-754 `number`).
 */
export function formatRatioDecimalText(
  ratio: Ratio,
  maxDecimals = 12,
): string {
  const checked = assertNonNegativeMetalRatio(ratio, "ratio");
  if (checked.n === 0n) return "0";
  const intPart = checked.n / checked.d;
  let rem = checked.n % checked.d;
  if (rem === 0n || maxDecimals <= 0) {
    return intPart.toString(10);
  }
  const digits: string[] = [];
  for (let i = 0; i < maxDecimals && rem !== 0n; i += 1) {
    rem *= 10n;
    const digit = rem / checked.d;
    digits.push(digit.toString(10));
    rem %= checked.d;
  }
  while (digits.length > 0 && digits[digits.length - 1] === "0") {
    digits.pop();
  }
  return digits.length > 0
    ? `${intPart.toString(10)}.${digits.join("")}`
    : intPart.toString(10);
}

/**
 * Computes exact total gross mass in grams from per-unit gross grams and integer unit count.
 */
export function totalGrossGrams(
  grossGramsPerUnit: Ratio,
  units: number | bigint,
): Ratio {
  const checkedUnitMass = assertNonNegativeMetalRatio(
    grossGramsPerUnit,
    "grossGramsPerUnit",
  );
  if (checkedUnitMass.n === 0n) {
    throw new ValidationError("grossGramsPerUnit must be strictly positive", {
      code: "INVALID_METAL_MASS",
    });
  }
  const unitBigInt =
    typeof units === "bigint"
      ? units
      : Number.isSafeInteger(units)
        ? BigInt(units)
        : (() => {
            throw new ValidationError("units must be a safe positive integer", {
              code: "INVALID_METAL_UNITS",
            });
          })();
  if (unitBigInt < 1n) {
    throw new ValidationError("units must be >= 1", {
      code: "INVALID_METAL_UNITS",
    });
  }
  return reducePositiveRatio(checkedUnitMass.n * unitBigInt, checkedUnitMass.d);
}

/**
 * Computes pure precious metal mass in grams ONCE as an exact reduced rational
 * (`grossGrams * purityPerMille / 1000`), never rounding intermediate mass.
 */
export function pureGrams(grossGrams: Ratio, purityPerMille: Ratio): Ratio {
  const checkedGross = assertNonNegativeMetalRatio(grossGrams, "grossGrams");
  const checkedPurity = assertPurityPerMille(purityPerMille);
  if (checkedGross.n === 0n) {
    return { n: 0n, d: 1n };
  }
  return reducePositiveRatio(
    checkedGross.n * checkedPurity.n,
    checkedGross.d * checkedPurity.d * 1000n,
  );
}

/**
 * Converts grams into exact troy ounces using NIST `1 t oz = 31.1034768 g`.
 */
export function gramsToTroyOunces(grams: Ratio): Ratio {
  const checked = assertNonNegativeMetalRatio(grams, "grams");
  if (checked.n === 0n) return { n: 0n, d: 1n };
  return reducePositiveRatio(
    checked.n * TROY_OUNCE_GRAMS.d,
    checked.d * TROY_OUNCE_GRAMS.n,
  );
}

/**
 * Converts troy ounces into exact grams using NIST `1 t oz = 31.1034768 g`.
 */
export function troyOuncesToGrams(oz: Ratio): Ratio {
  const checked = assertNonNegativeMetalRatio(oz, "oz");
  if (checked.n === 0n) return { n: 0n, d: 1n };
  return reducePositiveRatio(
    checked.n * TROY_OUNCE_GRAMS.n,
    checked.d * TROY_OUNCE_GRAMS.d,
  );
}

/**
 * Values a physical metal holding in minor units of currency using exact rational
 * arithmetic, computing pure weight ONCE and rounding ONLY at the very end via
 * `roundRatio(..., 10000n)` (halves away from zero).
 */
export function metalValue(
  grams: Ratio,
  purityPerMille: Ratio,
  minorPerGram: Ratio,
  spreadBps: bigint,
): bigint {
  const pure = pureGrams(grams, purityPerMille);
  const checkedPrice = assertNonNegativeMetalRatio(minorPerGram, "minorPerGram");
  const checkedSpread = assertSpreadBps(spreadBps);

  if (
    pure.n === 0n ||
    checkedPrice.n === 0n ||
    checkedSpread === MAX_SPREAD_BPS
  ) {
    return 0n;
  }

  const keepFactor = MAX_SPREAD_BPS - checkedSpread;
  const numerator = pure.n * checkedPrice.n * keepFactor;
  const denominator = pure.d * checkedPrice.d * MAX_SPREAD_BPS;
  return roundRatio(numerator, denominator);
}

/**
 * Converts a market quote (in major units per `oz` or `g` of `quoteCurrency`)
 * into an exact rational `minorPerGram` in `targetCurrency` without ANY
 * intermediate rounding.
 */
export function quotePricePerGramMinor(params: {
  readonly quoteValue: Ratio;
  readonly quoteCurrency: Currency;
  readonly quoteUnit: MetalDisplayUnit;
  readonly targetCurrency: Currency;
  readonly fxQuote?: Quote | null;
}): Ratio {
  const quoteVal = assertNonNegativeMetalRatio(params.quoteValue, "quoteValue");
  if (quoteVal.n === 0n) {
    throw new ValidationError("quoteValue must be strictly positive", {
      code: "INVALID_QUOTE",
    });
  }
  if (!isMetalDisplayUnit(params.quoteUnit)) {
    throw new ValidationError(`Unsupported quote unit "${String(params.quoteUnit)}"`, {
      code: "INVALID_METAL_UNIT",
    });
  }

  const fromCcy = normalizeCurrency(params.quoteCurrency);
  const toCcy = normalizeCurrency(params.targetCurrency);
  let num = quoteVal.n;
  let den = quoteVal.d;

  if (fromCcy !== toCcy) {
    const fx = params.fxQuote;
    if (!fx) {
      throw new ValidationError(
        `Missing FX quote for converting ${fromCcy} metal quote into ${toCcy}`,
        { code: "MISSING_FX_QUOTE" },
      );
    }
    const parsedFx = parseFxInstrument(fx.instrument, toCcy);
    if (parsedFx.from !== fromCcy) {
      throw new ValidationError(
        `FX quote ${fx.instrument} does not convert from ${fromCcy} to ${toCcy}`,
        { code: "CURRENCY_MISMATCH" },
      );
    }
    const fxVal = assertNonNegativeMetalRatio(fx.value, "fxQuote.value");
    if (fxVal.n === 0n) {
      throw new ValidationError("fxQuote value must be strictly positive", {
        code: "INVALID_QUOTE",
      });
    }
    num *= fxVal.n;
    den *= fxVal.d;
  }

  if (params.quoteUnit === "oz") {
    // Price per gram = (price per troy ounce) / TROY_OUNCE_GRAMS
    num *= TROY_OUNCE_GRAMS.d;
    den *= TROY_OUNCE_GRAMS.n;
  }

  const scale = currencyScale(toCcy);
  num *= 10n ** BigInt(scale);
  return reducePositiveRatio(num, den);
}

/**
 * Converts a market quote into exact major and minor prices for a display unit
 * (`"g"` or `"oz"`) in `targetCurrency` without intermediate rounding.
 */
export function convertMetalQuoteToDisplayUnit(params: {
  readonly quoteValue: Ratio;
  readonly quoteCurrency: Currency;
  readonly quoteUnit: MetalDisplayUnit;
  readonly targetCurrency: Currency;
  readonly displayUnit: MetalDisplayUnit;
  readonly fxQuote?: Quote | null;
}): {
  readonly minorPerGram: Ratio;
  readonly minorPerDisplayUnit: Ratio;
  readonly majorPerDisplayUnit: Ratio;
  readonly majorPerDisplayUnitDecimal: string;
  readonly minorPerDisplayUnitRounded: bigint;
} {
  const minorPerGram = quotePricePerGramMinor({
    quoteValue: params.quoteValue,
    quoteCurrency: params.quoteCurrency,
    quoteUnit: params.quoteUnit,
    targetCurrency: params.targetCurrency,
    fxQuote: params.fxQuote,
  });

  const minorPerDisplayUnit =
    params.displayUnit === "oz"
      ? reducePositiveRatio(
          minorPerGram.n * TROY_OUNCE_GRAMS.n,
          minorPerGram.d * TROY_OUNCE_GRAMS.d,
        )
      : minorPerGram;

  const toScale = currencyScale(normalizeCurrency(params.targetCurrency));
  const majorPerDisplayUnit = reducePositiveRatio(
    minorPerDisplayUnit.n,
    minorPerDisplayUnit.d * 10n ** BigInt(toScale),
  );

  return {
    minorPerGram,
    minorPerDisplayUnit,
    majorPerDisplayUnit,
    majorPerDisplayUnitDecimal: formatRatioDecimalText(
      majorPerDisplayUnit,
      Math.max(4, toScale + 2),
    ),
    minorPerDisplayUnitRounded: roundRatio(
      minorPerDisplayUnit.n,
      minorPerDisplayUnit.d,
    ),
  };
}

export interface MetalLotInput {
  readonly id: Id;
  readonly metalCode: PreciousMetalCode;
  readonly name: string;
  readonly form: MetalForm;
  readonly units: number;
  readonly grossGramsPerUnit: Ratio;
  readonly purityPerMille: Ratio;
  readonly acquiredOn: Day;
  readonly costMinor: bigint;
  readonly costCurrency: Currency;
  readonly spreadBps: bigint;
}

export interface MetalLotPricingResult {
  readonly unitGrossGrams: Ratio;
  readonly totalGrossGrams: Ratio;
  readonly purityPerMille: Ratio;
  readonly pureGrams: Ratio;
  readonly pureTroyOunces: Ratio;
  readonly displayPureMassText: string;
  readonly targetCurrency: SupportedCurrency;
  readonly displayUnit: MetalDisplayUnit;
  readonly spotMinor: bigint | null;
  readonly buybackMinor: bigint | null;
  readonly costInTargetMinor: bigint | null;
  readonly spotGainLossMinor: bigint | null;
  readonly buybackGainLossMinor: bigint | null;
  readonly spreadCostMinor: bigint | null;
  readonly fxMissing: boolean;
}

/**
 * Computes immutable mass breakdowns (computed ONCE as reduced rationals) plus
 * spot vs buyback ("odkup") valuation and cost P&L in `targetCurrency`.
 */
export function priceMetalLot(
  lot: MetalLotInput,
  options: {
    readonly targetCurrency: Currency;
    readonly displayUnit: MetalDisplayUnit;
    readonly minorPerGram?: Ratio | null;
    readonly costFxQuote?: Quote | null;
  },
): MetalLotPricingResult {
  normalizeMetalLotCode(lot.metalCode);
  if (!isMetalForm(lot.form)) {
    throw new ValidationError(`Unsupported metal form "${String(lot.form)}"`, {
      code: "INVALID_METAL_FORM",
    });
  }
  if (!isMetalDisplayUnit(options.displayUnit)) {
    throw new ValidationError(
      `Unsupported display unit "${String(options.displayUnit)}"`,
      { code: "INVALID_METAL_UNIT" },
    );
  }
  assertIsoDay(lot.acquiredOn);
  assertPgBigInt(lot.costMinor, "lot.costMinor");
  if (lot.costMinor < 0n) {
    throw new ValidationError("lot.costMinor must be non-negative", {
      code: "INVALID_AMOUNT",
    });
  }
  const costCurrency = normalizeCurrency(lot.costCurrency);
  const targetCurrency = normalizeCurrency(options.targetCurrency);
  const spreadBps = assertSpreadBps(lot.spreadBps);

  const unitGrossGrams = assertNonNegativeMetalRatio(
    lot.grossGramsPerUnit,
    "grossGramsPerUnit",
  );
  const totalGross = totalGrossGrams(unitGrossGrams, lot.units);
  const purity = assertPurityPerMille(lot.purityPerMille);

  // Pure mass computed ONCE as exact reduced rational; never altered by display toggles
  const pure = pureGrams(totalGross, purity);
  const pureOz = gramsToTroyOunces(pure);
  const displayPureMassText = formatRatioDecimalText(
    options.displayUnit === "oz" ? pureOz : pure,
    6,
  );

  let costInTargetMinor: bigint | null = null;
  let fxMissing = false;
  if (costCurrency === targetCurrency) {
    costInTargetMinor = lot.costMinor;
  } else if (options.costFxQuote) {
    costInTargetMinor = convertMoney(
      { minor: lot.costMinor, currency: costCurrency },
      options.costFxQuote,
    ).minor;
  } else {
    fxMissing = true;
  }

  let spotMinor: bigint | null = null;
  let buybackMinor: bigint | null = null;
  let spreadCostMinor: bigint | null = null;
  if (options.minorPerGram) {
    spotMinor = metalValue(totalGross, purity, options.minorPerGram, 0n);
    buybackMinor = metalValue(totalGross, purity, options.minorPerGram, spreadBps);
    spreadCostMinor = assertPgBigInt(spotMinor - buybackMinor, "spreadCostMinor");
  }

  const spotGainLossMinor =
    spotMinor !== null && costInTargetMinor !== null
      ? assertPgBigInt(spotMinor - costInTargetMinor, "spotGainLossMinor")
      : null;
  const buybackGainLossMinor =
    buybackMinor !== null && costInTargetMinor !== null
      ? assertPgBigInt(buybackMinor - costInTargetMinor, "buybackGainLossMinor")
      : null;

  return {
    unitGrossGrams,
    totalGrossGrams: totalGross,
    purityPerMille: purity,
    pureGrams: pure,
    pureTroyOunces: pureOz,
    displayPureMassText,
    targetCurrency,
    displayUnit: options.displayUnit,
    spotMinor,
    buybackMinor,
    costInTargetMinor,
    spotGainLossMinor,
    buybackGainLossMinor,
    spreadCostMinor,
    fxMissing,
  };
}
