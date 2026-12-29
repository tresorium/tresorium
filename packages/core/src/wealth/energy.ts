import {
  assertIsoDay,
  assertPgBigInt,
  gcdBigInt,
  normalizeCurrency,
} from "../money.js";
import {
  type Day,
  type Id,
  type Money,
  type Qty,
  type Ratio,
  ValidationError,
} from "../types.js";
import type { AssetCostKind } from "./assetCosts.js";

export const ENERGY_CARRIERS = ["fuel", "electric"] as const;
export type EnergyCarrier = (typeof ENERGY_CARRIERS)[number];

export const MAX_ENERGY_QUANTITY_SCALE = 9;
export const VEHICLE_ENERGY_CALC_VERSION = "vehicle_energy.full_to_full.v1" as const;

const ENERGY_CARRIER_SET: ReadonlySet<string> = new Set(ENERGY_CARRIERS);

export function isEnergyCarrier(value: unknown): value is EnergyCarrier {
  return typeof value === "string" && ENERGY_CARRIER_SET.has(value);
}

/**
 * Maps an energy carrier to its canonical `AssetCostKind` in `asset_cost_parts`.
 * - `'fuel'`     -> `'fuel'`
 * - `'electric'` -> `'charging'`
 */
export function carrierToAssetCostKind(carrier: EnergyCarrier): AssetCostKind {
  return carrier === "fuel" ? "fuel" : "charging";
}

export function assetCostKindToCarrier(
  kind: AssetCostKind,
): EnergyCarrier | null {
  if (kind === "fuel") return "fuel";
  if (kind === "charging") return "electric";
  return null;
}

export interface EnergyFill {
  readonly assetId: Id;
  readonly day: Day;
  readonly km: bigint;
  readonly carrier: EnergyCarrier;
  readonly quantity: Qty;
  readonly full: boolean;
  readonly reset: boolean;
  readonly cost: Money;
  readonly transactionId: Id;
  /** Optional database row ID preserved in cycle & rejected-fragment diagnostics. */
  readonly id?: Id;
  /** Optional split ID when the entry is backed by a split-level allocation. */
  readonly splitId?: Id | null;
  /** Optional optimistic concurrency revision preserved in TCO provenance sources. */
  readonly revision?: string;
}

export type EnergyMetricKind =
  | "fuel_consumption_per_100km"
  | "energy_purchased_per_100km";

export type EnergyRejectedFragmentReason =
  | "missing_opening_full"
  | "missing_closing_full"
  | "odometer_decrease"
  | "odometer_unrecovered"
  | "non_positive_distance"
  | "meter_reset";

export interface EnergyCycle {
  readonly startDay: Day;
  readonly endDay: Day;
  readonly startKm: bigint;
  readonly endKm: bigint;
  readonly distanceKm: bigint;
  readonly quantity: Qty;
  readonly ratePer100Km: Ratio;
  readonly entryIds: readonly Id[];
}

export interface EnergyRejectedFragment {
  readonly reason: EnergyRejectedFragmentReason;
  readonly startDay: Day;
  readonly endDay: Day;
  readonly startKm: bigint;
  readonly endKm: bigint;
  readonly entryIds: readonly Id[];
}

export interface EnergyCarrierAnalysis {
  readonly carrier: EnergyCarrier;
  readonly metricKind: EnergyMetricKind;
  readonly ratePer100Km: Ratio | null;
  readonly validCycleCount: number;
  readonly totalDistanceKm: bigint;
  readonly totalQuantity: Qty | null;
  readonly cycles: readonly EnergyCycle[];
  readonly rejectedFragments: readonly EnergyRejectedFragment[];
  readonly incompleteData: boolean;
  readonly entryCount: number;
}

const MAX_NUMERIC_78_EXCLUSIVE = 10n ** 78n;

function assertValidQty(qty: Qty, context: string): Qty {
  if (!qty || typeof qty !== "object") {
    throw new ValidationError(`${context} must be a Qty object`, {
      code: "INVALID_QUANTITY",
    });
  }
  if (typeof qty.atoms !== "bigint") {
    throw new ValidationError(`${context}.atoms must be a bigint`, {
      code: "INVALID_QUANTITY",
    });
  }
  if (qty.atoms <= 0n || qty.atoms >= MAX_NUMERIC_78_EXCLUSIVE) {
    throw new ValidationError(
      `${context}.atoms must be a positive integer within numeric(78, 0) bounds`,
      { code: "INVALID_QUANTITY" },
    );
  }
  if (
    typeof qty.scale !== "number" ||
    !Number.isInteger(qty.scale) ||
    qty.scale < 0 ||
    qty.scale > MAX_ENERGY_QUANTITY_SCALE
  ) {
    throw new ValidationError(
      `${context}.scale must be an integer between 0 and ${MAX_ENERGY_QUANTITY_SCALE}`,
      { code: "INVALID_QUANTITY" },
    );
  }
  return { atoms: qty.atoms, scale: qty.scale };
}

function assertValidOdometerKm(km: bigint, context: string): bigint {
  const val = assertPgBigInt(km, context);
  if (val < 0n) {
    throw new ValidationError(`${context} must be non-negative`, {
      code: "INVALID_ODOMETER",
    });
  }
  return val;
}

function reduceStrictPositiveRatio(n: bigint, d: bigint): Ratio {
  if (n <= 0n || d <= 0n) {
    throw new RangeError(
      "Energy ratio numerator and denominator must be strictly positive",
    );
  }
  const divisor = gcdBigInt(n, d);
  return { n: n / divisor, d: d / divisor };
}

function sumQuantities(quantities: readonly Qty[]): Qty {
  if (quantities.length === 0) {
    throw new RangeError("Cannot sum an empty quantity list");
  }
  let maxScale = 0;
  for (const q of quantities) {
    if (q.scale > maxScale) {
      maxScale = q.scale;
    }
  }
  let totalAtoms = 0n;
  for (const q of quantities) {
    const shift = maxScale - q.scale;
    totalAtoms += q.atoms * 10n ** BigInt(shift);
  }
  return { atoms: totalAtoms, scale: maxScale };
}

function entryKey(row: EnergyFill): Id {
  return row.id ?? row.transactionId;
}

function computeRatePer100(quantity: Qty, distanceKm: bigint): Ratio {
  // (atoms / 10^scale) / distanceKm * 100 = (atoms * 100) / (distanceKm * 10^scale)
  const n = quantity.atoms * 100n;
  const d = distanceKm * 10n ** BigInt(quantity.scale);
  return reduceStrictPositiveRatio(n, d);
}

/**
 * Computes exact unit price in minor currency units per whole energy unit
 * (e.g. grosz per litre or grosz per kWh), reduced by `gcd` with `d > 0n`.
 *
 * Example: 30 l (`{ atoms: 30n, scale: 0 }` or `{ atoms: 30000n, scale: 3 }`)
 * for `18000n` minor -> `{ n: 600n, d: 1n }`.
 */
export function unitPrice(row: EnergyFill): Ratio {
  if (!row || typeof row !== "object") {
    throw new ValidationError("EnergyFill row is required", {
      code: "VALIDATION_ERROR",
    });
  }
  const qty = assertValidQty(row.quantity, "quantity");
  if (!row.cost || typeof row.cost !== "object") {
    throw new ValidationError("EnergyFill cost is required", {
      code: "INVALID_COST",
    });
  }
  const costMinor = assertPgBigInt(row.cost.minor, "cost.minor");
  if (costMinor <= 0n) {
    throw new ValidationError("EnergyFill cost.minor must be strictly positive", {
      code: "INVALID_COST",
    });
  }
  normalizeCurrency(row.cost.currency);

  const n = costMinor * 10n ** BigInt(qty.scale);
  const d = qty.atoms;
  return reduceStrictPositiveRatio(n, d);
}

/**
 * Computes exact quantity-weighted average unit price in minor currency units
 * per whole energy unit for a single `(carrier, currency)` slice without ever
 * mixing currencies or using IEEE-754 floats.
 *
 * Used by Task 34 (`personal_inflation`) and energy summary panels.
 */
export function weightedUnitPrice(
  rows: readonly EnergyFill[],
  carrier: EnergyCarrier,
  currency: string,
): Ratio | null {
  if (!isEnergyCarrier(carrier)) {
    throw new ValidationError(`Invalid energy carrier: "${String(carrier)}"`, {
      code: "INVALID_CARRIER",
    });
  }
  const targetCurrency = normalizeCurrency(currency);
  const matching: EnergyFill[] = [];
  let totalCostMinor = 0n;
  const quantities: Qty[] = [];

  for (const row of rows) {
    if (row.carrier !== carrier) continue;
    const rowCurrency = normalizeCurrency(row.cost.currency);
    if (rowCurrency !== targetCurrency) continue;
    const qty = assertValidQty(row.quantity, "quantity");
    const costMinor = assertPgBigInt(row.cost.minor, "cost.minor");
    if (costMinor <= 0n) {
      throw new ValidationError("EnergyFill cost.minor must be strictly positive", {
        code: "INVALID_COST",
      });
    }
    matching.push(row);
    totalCostMinor += costMinor;
    quantities.push(qty);
  }

  if (matching.length === 0) {
    return null;
  }

  const totalQty = sumQuantities(quantities);
  const n = totalCostMinor * 10n ** BigInt(totalQty.scale);
  const d = totalQty.atoms;
  return reduceStrictPositiveRatio(n, d);
}

/**
 * Full-to-full consumption / EV purchased-energy analyzer for a single carrier.
 *
 * Rules (§8.2):
 * - Strictly isolates `carrier` so hybrid vehicles compute `'fuel'` and
 *   `'electric'` completely independently.
 * - First `full: true` entry establishes the opening boundary (its quantity is
 *   not included in the cycle it opens).
 * - Subsequent `full: false` entries are accumulated until the next `full: true`
 *   entry with strictly positive odometer distance (`endKm > startKm`).
 * - `reset: true` (odometer / meter replacement) NEVER bridges cycles across the
 *   reset; any unclosed prior fills are flagged as `"meter_reset"`. If the reset
 *   entry itself is `full: true`, it establishes a fresh opening boundary on the
 *   new meter.
 * - Odometer rollback (`km < lastKm` without `reset: true`) breaks and rejects
 *   the active cycle (`"odometer_decrease"`) so corrupted readings never pollute
 *   consumption averages.
 * - Zero distance between comparable full fills (`endKm === startKm`) is rejected
 *   as `"non_positive_distance"`.
 * - Trailing unclosed partial fills (or a lone opening full with no completed
 *   cycle) are flagged as `"missing_closing_full"`.
 * - Leading partials before any opening full are flagged as
 *   `"missing_opening_full"`.
 */
export function analyzeVehicleEnergy(
  rows: readonly EnergyFill[],
  carrier: EnergyCarrier,
): EnergyCarrierAnalysis {
  if (!isEnergyCarrier(carrier)) {
    throw new ValidationError(`Invalid energy carrier: "${String(carrier)}"`, {
      code: "INVALID_CARRIER",
    });
  }

  const metricKind: EnergyMetricKind =
    carrier === "fuel"
      ? "fuel_consumption_per_100km"
      : "energy_purchased_per_100km";

  // Establish vehicle-wide chronological order BEFORE filtering by carrier so
  // meter_reset events on ANY carrier establish vehicle-wide odometer epochs
  // and can NEVER be bridged across carriers, while non-reset entries on other
  // carriers remain strictly isolated.
  const allIndexed: Array<{ readonly row: EnergyFill; readonly index: number }> =
    [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    assertIsoDay(row.day);
    assertValidOdometerKm(row.km, `rows[${i}].km`);
    if (row.carrier === carrier) {
      assertValidQty(row.quantity, `rows[${i}].quantity`);
      const costMinor = assertPgBigInt(row.cost.minor, `rows[${i}].cost.minor`);
      if (costMinor <= 0n) {
        throw new ValidationError(
          `rows[${i}].cost.minor must be strictly positive`,
          { code: "INVALID_COST" },
        );
      }
      normalizeCurrency(row.cost.currency);
    }
    allIndexed.push({ row, index: i });
  }

  allIndexed.sort((a, b) => {
    if (a.row.day < b.row.day) return -1;
    if (a.row.day > b.row.day) return 1;
    return a.index - b.index;
  });

  const cycles: EnergyCycle[] = [];
  const rejectedFragments: EnergyRejectedFragment[] = [];

  let carrierEntryCount = 0;
  let anchor: EnergyFill | null = null;
  let prevEntry: EnergyFill | null = null;
  let highWaterKm: bigint | null = null;
  let awaitingRecovery = false;
  let pending: EnergyFill[] = [];
  let leadingPartials: EnergyFill[] = [];
  let completedSinceAnchorSet = false;
  let anchorIsFromReset = false;
  let crossCarrierResetPending = false;
  let pendingCrossCarrierResetEntry: EnergyFill | null = null;

  const flushLeadingPartials = () => {
    if (leadingPartials.length === 0) return;
    const first = leadingPartials[0]!;
    const last = leadingPartials[leadingPartials.length - 1]!;
    rejectedFragments.push({
      reason: "missing_opening_full",
      startDay: first.day,
      endDay: last.day,
      startKm: first.km,
      endKm: last.km,
      entryIds: leadingPartials.map(entryKey),
    });
    leadingPartials = [];
  };

  const flushOpenCycleOnMeterReset = (): boolean => {
    flushLeadingPartials();
    let emittedMeterReset = false;
    if (anchor !== null && pending.length > 0) {
      const lastPending = pending[pending.length - 1]!;
      rejectedFragments.push({
        reason: "meter_reset",
        startDay: anchor.day,
        endDay: lastPending.day,
        startKm: anchor.km,
        endKm: lastPending.km,
        entryIds: [entryKey(anchor), ...pending.map(entryKey)],
      });
      emittedMeterReset = true;
    } else if (anchor !== null && !completedSinceAnchorSet) {
      rejectedFragments.push({
        reason: "meter_reset",
        startDay: anchor.day,
        endDay: anchor.day,
        startKm: anchor.km,
        endKm: anchor.km,
        entryIds: [entryKey(anchor)],
      });
      emittedMeterReset = true;
    }
    anchor = null;
    prevEntry = null;
    highWaterKm = null;
    awaitingRecovery = false;
    pending = [];
    completedSinceAnchorSet = false;
    anchorIsFromReset = false;
    return emittedMeterReset;
  };

  for (const item of allIndexed) {
    const entry = item.row;

    // Cross-carrier entries remain completely separate EXCEPT when they record
    // a vehicle-wide odometer meter_reset, which starts a new odometer epoch.
    if (entry.carrier !== carrier) {
      if (entry.reset) {
        const emitted = flushOpenCycleOnMeterReset();
        crossCarrierResetPending = true;
        if (!emitted && carrierEntryCount > 0) {
          pendingCrossCarrierResetEntry = entry;
        }
      }
      continue;
    }

    carrierEntryCount += 1;

    // 1. Meter replacement on this carrier resets the odometer coordinate system
    if (entry.reset) {
      flushOpenCycleOnMeterReset();
      crossCarrierResetPending = false;
      pendingCrossCarrierResetEntry = null;
      if (entry.full) {
        anchor = entry;
        prevEntry = entry;
        highWaterKm = entry.km;
        completedSinceAnchorSet = false;
        anchorIsFromReset = true;
      } else {
        rejectedFragments.push({
          reason: "meter_reset",
          startDay: entry.day,
          endDay: entry.day,
          startKm: entry.km,
          endKm: entry.km,
          entryIds: [entryKey(entry)],
        });
        anchor = null;
        prevEntry = entry;
        highWaterKm = entry.km;
        completedSinceAnchorSet = false;
        anchorIsFromReset = false;
      }
      continue;
    }

    // 2. Recovery after an un-reset odometer decrease: do NOT anchor on corrupted
    //    readings below the pre-rollback high-water mark.
    if (awaitingRecovery) {
      if (highWaterKm !== null && entry.km < highWaterKm) {
        if (prevEntry !== null && entry.km < prevEntry.km) {
          rejectedFragments.push({
            reason: "odometer_decrease",
            startDay: prevEntry.day,
            endDay: entry.day,
            startKm: prevEntry.km,
            endKm: entry.km,
            entryIds: [entryKey(prevEntry), entryKey(entry)],
          });
        } else {
          rejectedFragments.push({
            reason: "odometer_unrecovered",
            startDay: entry.day,
            endDay: entry.day,
            startKm: highWaterKm,
            endKm: entry.km,
            entryIds: [entryKey(entry)],
          });
        }
        prevEntry = entry;
        continue;
      }

      // Reading reached or exceeded pre-rollback high-water mark: establish a
      // trustworthy fresh boundary without bridging across the rollback.
      awaitingRecovery = false;
      highWaterKm = entry.km;
      prevEntry = entry;
      if (entry.full) {
        anchor = entry;
        pending = [];
        completedSinceAnchorSet = false;
        anchorIsFromReset = false;
      } else {
        leadingPartials.push(entry);
      }
      continue;
    }

    // 3. No opening full anchor established yet
    if (anchor === null) {
      if (prevEntry !== null && entry.km < prevEntry.km) {
        // Odometer decrease before opening full: reject and wait for recovery
        const group = [...leadingPartials, entry];
        rejectedFragments.push({
          reason: "odometer_decrease",
          startDay: prevEntry.day,
          endDay: entry.day,
          startKm: prevEntry.km,
          endKm: entry.km,
          entryIds: group.map(entryKey),
        });
        leadingPartials = [];
        prevEntry = entry;
        awaitingRecovery = true;
        continue;
      }

      highWaterKm =
        highWaterKm === null || entry.km > highWaterKm ? entry.km : highWaterKm;
      prevEntry = entry;
      if (entry.full) {
        flushLeadingPartials();
        anchor = entry;
        pending = [];
        completedSinceAnchorSet = false;
        anchorIsFromReset = crossCarrierResetPending;
        crossCarrierResetPending = false;
        pendingCrossCarrierResetEntry = null;
      } else {
        leadingPartials.push(entry);
        crossCarrierResetPending = false;
        pendingCrossCarrierResetEntry = null;
      }
      continue;
    }

    // 4. Active anchor exists — check for odometer rollback first
    if (prevEntry !== null && entry.km < prevEntry.km) {
      const brokenEntries = [anchor, ...pending, entry];
      rejectedFragments.push({
        reason: "odometer_decrease",
        startDay: prevEntry.day,
        endDay: entry.day,
        startKm: prevEntry.km,
        endKm: entry.km,
        entryIds: brokenEntries.map(entryKey),
      });
      anchor = null;
      pending = [];
      completedSinceAnchorSet = false;
      anchorIsFromReset = false;
      prevEntry = entry;
      awaitingRecovery = true;
      continue;
    }

    highWaterKm =
      highWaterKm === null || entry.km > highWaterKm ? entry.km : highWaterKm;

    // 5. Intermediate partial fill
    if (!entry.full) {
      pending.push(entry);
      prevEntry = entry;
      continue;
    }

    // 6. Closing full fill
    const distanceKm = entry.km - anchor.km;
    if (distanceKm <= 0n) {
      const zeroEntries = [anchor, ...pending, entry];
      rejectedFragments.push({
        reason: "non_positive_distance",
        startDay: anchor.day,
        endDay: entry.day,
        startKm: anchor.km,
        endKm: entry.km,
        entryIds: zeroEntries.map(entryKey),
      });
      anchor = entry;
      prevEntry = entry;
      pending = [];
      completedSinceAnchorSet = false;
      anchorIsFromReset = false;
      continue;
    }

    const cycleFillEntries = [...pending, entry];
    const cycleQty = sumQuantities(cycleFillEntries.map((e) => e.quantity));
    const cycleRate = computeRatePer100(cycleQty, distanceKm);

    cycles.push({
      startDay: anchor.day,
      endDay: entry.day,
      startKm: anchor.km,
      endKm: entry.km,
      distanceKm,
      quantity: cycleQty,
      ratePer100Km: cycleRate,
      entryIds: [entryKey(anchor), ...cycleFillEntries.map(entryKey)],
    });

    // Closing full becomes the opening boundary for the next cycle
    anchor = entry;
    prevEntry = entry;
    pending = [];
    completedSinceAnchorSet = true;
    anchorIsFromReset = false;
  }

  // Flush any trailing incomplete fragments
  flushLeadingPartials();
  if (anchor !== null && pending.length > 0) {
    const lastPending = pending[pending.length - 1]!;
    rejectedFragments.push({
      reason: "missing_closing_full",
      startDay: anchor.day,
      endDay: lastPending.day,
      startKm: anchor.km,
      endKm: lastPending.km,
      entryIds: [entryKey(anchor), ...pending.map(entryKey)],
    });
  } else if (anchor !== null && !completedSinceAnchorSet) {
    if (anchorIsFromReset) {
      // Flag a terminal meter_reset even when earlier completed cycles exist
      rejectedFragments.push({
        reason: "meter_reset",
        startDay: anchor.day,
        endDay: anchor.day,
        startKm: anchor.km,
        endKm: anchor.km,
        entryIds: [entryKey(anchor)],
      });
    } else if (cycles.length === 0) {
      // Only an opening full boundary was recorded with no subsequent closing full
      rejectedFragments.push({
        reason: "missing_closing_full",
        startDay: anchor.day,
        endDay: anchor.day,
        startKm: anchor.km,
        endKm: anchor.km,
        entryIds: [entryKey(anchor)],
      });
    }
  } else if (pendingCrossCarrierResetEntry !== null && carrierEntryCount > 0) {
    // Flag a terminal vehicle-wide odometer meter_reset recorded on another
    // carrier after this carrier already had readings/completed cycles.
    rejectedFragments.push({
      reason: "meter_reset",
      startDay: pendingCrossCarrierResetEntry.day,
      endDay: pendingCrossCarrierResetEntry.day,
      startKm: pendingCrossCarrierResetEntry.km,
      endKm: pendingCrossCarrierResetEntry.km,
      entryIds: [entryKey(pendingCrossCarrierResetEntry)],
    });
  }

  if (cycles.length === 0) {
    return {
      carrier,
      metricKind,
      ratePer100Km: null,
      validCycleCount: 0,
      totalDistanceKm: 0n,
      totalQuantity: null,
      cycles: [],
      rejectedFragments,
      incompleteData: carrierEntryCount > 0 || rejectedFragments.length > 0,
      entryCount: carrierEntryCount,
    };
  }

  let totalDistanceKm = 0n;
  for (const cycle of cycles) {
    totalDistanceKm += cycle.distanceKm;
  }
  const totalQuantity = sumQuantities(cycles.map((c) => c.quantity));
  const aggregateRate = computeRatePer100(totalQuantity, totalDistanceKm);

  return {
    carrier,
    metricKind,
    ratePer100Km: aggregateRate,
    validCycleCount: cycles.length,
    totalDistanceKm,
    totalQuantity,
    cycles,
    rejectedFragments,
    incompleteData: rejectedFragments.length > 0,
    entryCount: carrierEntryCount,
  };
}

/**
 * Brief domain interface:
 * `energyRate(rows: EnergyFill[], carrier: EnergyFill['carrier']): Ratio | null`
 *
 * Returns exact reduced `Ratio` in units per 100 km (`L / 100 km` for `'fuel'`,
 * `kWh purchased / 100 km` for `'electric'`), or `null` when no valid
 * full-to-full cycle exists.
 */
export function energyRate(
  rows: readonly EnergyFill[],
  carrier: EnergyFill["carrier"],
): Ratio | null {
  return analyzeVehicleEnergy(rows, carrier).ratePer100Km;
}
