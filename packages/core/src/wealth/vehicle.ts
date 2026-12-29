import {
  assertIsoDay,
  assertPgBigInt,
  gcdBigInt,
  normalizeCurrency,
  type SupportedCurrency,
} from "../money.js";
import type { CalculationReportSource, Period } from "../reports.js";
import { addCalendarDays } from "../subscriptions.js";
import {
  type Day,
  type Id,
  type Ratio,
  ValidationError,
} from "../types.js";
import type { AssetCostKind } from "./assetCosts.js";
import {
  analyzeVehicleEnergy,
  type EnergyCarrierAnalysis,
  type EnergyFill,
} from "./energy.js";
import type { AppraisalMethod } from "./loans.js";

export const VEHICLE_TCO_CALC_VERSION = "vehicle.tco.v1" as const;

export const VEHICLE_TCO_CATEGORIES = [
  "fuel",
  "charging",
  "insurance",
  "service",
  "tires",
  "parking_tolls",
  "inspection",
  "wash_other",
  "other",
  "financing_fee",
  "loan_interest",
] as const;

export type VehicleTcoCategory = (typeof VEHICLE_TCO_CATEGORIES)[number];

/** Canonical §8.2 vehicle cost categories always rendered in breakdown tables. */
export const CANONICAL_VEHICLE_TCO_CATEGORIES: readonly VehicleTcoCategory[] =
  Object.freeze([
    "fuel",
    "charging",
    "insurance",
    "service",
    "tires",
    "parking_tolls",
    "inspection",
    "wash_other",
    "financing_fee",
    "loan_interest",
  ]);

const VEHICLE_OPERATING_KIND_SET: ReadonlySet<string> = new Set([
  "fuel",
  "charging",
  "insurance",
  "service",
  "tires",
  "parking_tolls",
  "inspection",
  "wash_other",
  "other",
]);

/**
 * Brief domain interface:
 * `Tco = { cash: bigint, operating: bigint, financing: bigint, valueChange: bigint | null, economic: bigint | null, perKm: Ratio | null }`
 */
export interface Tco {
  readonly cash: bigint;
  readonly operating: bigint;
  readonly financing: bigint;
  readonly valueChange: bigint | null;
  readonly economic: bigint | null;
  readonly perKm: Ratio | null;
}

export interface NullableTco {
  readonly cash: bigint | null;
  readonly operating: bigint | null;
  readonly financing: bigint | null;
  readonly valueChange: bigint | null;
  readonly economic: bigint | null;
  readonly perKm: Ratio | null;
}

export interface VehicleTcoWithoutAppreciation {
  readonly economicMinor: bigint | null;
  readonly perKm: Ratio | null;
}

export interface VehicleTcoValuationPoint {
  readonly source: "acquisition" | "appraisal" | "disposal";
  readonly day: Day;
  readonly valueMinor: bigint;
  readonly appraisalId: Id | null;
}

export interface VehicleTcoCategoryBreakdown {
  readonly category: VehicleTcoCategory;
  readonly group: "operating" | "financing";
  readonly totalMinor: bigint | null;
  readonly count: number;
  readonly fxMissing: boolean;
}

export interface VehicleTcoMonthlyBucket {
  readonly month: string;
  readonly cashMinor: bigint | null;
  readonly operatingMinor: bigint | null;
  readonly financingMinor: bigint | null;
  readonly installmentsTotalMinor: bigint | null;
  readonly loanPrincipalExtraMinor: bigint | null;
  readonly fuelMinor: bigint | null;
  readonly chargingMinor: bigint | null;
  readonly fxMissing: boolean;
}

export interface VehicleTcoAnnualBucket {
  readonly year: string;
  readonly cashMinor: bigint | null;
  readonly operatingMinor: bigint | null;
  readonly financingMinor: bigint | null;
  readonly installmentsTotalMinor: bigint | null;
  readonly loanPrincipalExtraMinor: bigint | null;
  readonly fuelMinor: bigint | null;
  readonly chargingMinor: bigint | null;
  readonly fxMissing: boolean;
}

export interface OdometerDistanceResult {
  readonly distanceKm: bigint | null;
  readonly startKm: bigint | null;
  readonly endKm: bigint | null;
  readonly readingCount: number;
  readonly hasDecrease: boolean;
  readonly hasReset: boolean;
  readonly incomplete: boolean;
}

export interface VehicleTcoPartInput {
  readonly id: Id;
  readonly transactionId: Id;
  readonly splitId: Id | null;
  readonly day: Day;
  /** Converted minor amount in vehicle currency, or `null` when FX is missing. */
  readonly minor: bigint | null;
  readonly sourceMinor: bigint;
  readonly sourceCurrency: SupportedCurrency;
  readonly kind: AssetCostKind;
  readonly fxMissing: boolean;
  readonly revision?: string;
}

export interface VehicleTcoInstallmentInput {
  readonly id: Id;
  readonly loanId: Id;
  readonly paidOn: Day;
  /** Converted components in vehicle currency, or `null` when FX is missing. */
  readonly principalMinor: bigint | null;
  readonly interestMinor: bigint | null;
  readonly extraMinor: bigint | null;
  readonly totalMinor: bigint | null;
  readonly sourceCurrency: SupportedCurrency;
  readonly linkedTransactionId: Id | null;
  readonly linkedTransactionAmountMismatch?: boolean;
  readonly fxMissing: boolean;
  readonly revision?: string;
}

export interface VehicleTcoAppraisalInput {
  readonly id: Id;
  readonly valuedOn: Day;
  /** Converted valuation in vehicle currency, or `null` when FX is missing. */
  readonly valueMinor: bigint | null;
  readonly sourceCurrency: SupportedCurrency;
  readonly method: AppraisalMethod;
  readonly fxMissing: boolean;
  readonly createdAt?: string;
  readonly revision?: string;
}

export interface ComputeVehicleTcoInput {
  readonly period: Period;
  readonly asOf: Day;
  readonly currency: SupportedCurrency;
  readonly acquiredOn: Day;
  readonly acquisitionCostMinor: bigint;
  readonly disposedOn: Day | null;
  readonly disposalProceedsMinor: bigint | null;
  readonly parts: readonly VehicleTcoPartInput[];
  readonly installments: readonly VehicleTcoInstallmentInput[];
  /**
   * Optional set of all `linked_transaction_id` values across every installment
   * on loans linked to this vehicle (guards against booking-date vs paid-date
   * boundary drift so loan repayments NEVER leak into operating costs).
   */
  readonly allVehicleInstallmentLinkedTxIds?: ReadonlySet<Id>;
  /**
   * Optional set of `linked_transaction_id` values across installments belonging
   * to OTHER loans (different asset or unlinked loan) in the same scope. Any
   * `asset_cost_parts` referencing these transactions is excluded from totals
   * and flagged as `conflicting_installment_link:<txId>` so principal can never
   * leak into economic TCO even on pre-existing inconsistent rows.
   */
  readonly conflictingInstallmentLinkedTxIds?: ReadonlySet<Id>;
  /**
   * Optional set of `linked_transaction_id` values on this vehicle's loans whose
   * current ledger transaction amount disagrees with `installments.total_minor`
   * (e.g. legacy DB discrepancy). Flagged as `installment_amount_mismatch:<txId>`
   * so `complete` becomes `false` instead of silently deduplicating a mismatch.
   */
  readonly mismatchedInstallmentLinkedTxIds?: ReadonlySet<Id>;
  readonly appraisals: readonly VehicleTcoAppraisalInput[];
  readonly energyFills: readonly EnergyFill[];
}

export interface VehicleTcoAnalysis {
  readonly requestedPeriod: Period;
  readonly clippedPeriod: Period | null;
  readonly asOf: Day;
  readonly currency: SupportedCurrency;
  /** Non-null strict `Tco` when `cash`, `operating`, and `financing` are exact. */
  readonly tco: Tco | null;
  /** Granular nullable totals preserving unaffected components when FX is missing. */
  readonly nullableTco: NullableTco;
  /** `operating + financing` (partial economic TCO when valuation is missing). */
  readonly partialTcoMinor: bigint | null;
  /** Present when asset appreciated (`valueChange < 0n`): TCO excluding appreciation. */
  readonly withoutAppreciation: VehicleTcoWithoutAppreciation | null;
  readonly appreciated: boolean;
  readonly startValuation: VehicleTcoValuationPoint | null;
  readonly endValuation: VehicleTcoValuationPoint | null;
  readonly latestAppraisal: VehicleTcoAppraisalInput | null;
  readonly odometer: OdometerDistanceResult;
  readonly fuelAnalysis: EnergyCarrierAnalysis;
  readonly electricAnalysis: EnergyCarrierAnalysis;
  readonly byCategory: readonly VehicleTcoCategoryBreakdown[];
  readonly monthly: readonly VehicleTcoMonthlyBucket[];
  readonly annual: readonly VehicleTcoAnnualBucket[];
  readonly deduplicatedInstallmentTransactions: number;
  readonly installmentsTotalMinor: bigint | null;
  readonly loanPrincipalMinor: bigint | null;
  readonly loanInterestMinor: bigint | null;
  readonly loanExtraMinor: bigint | null;
  readonly financingFeesMinor: bigint | null;
  readonly complete: boolean;
  readonly missing: readonly string[];
  readonly assumptions: readonly string[];
  readonly sources: readonly CalculationReportSource[];
}

/**
 * Reduces a signed rational `n / d` (`d > 0n`) by `gcd(|n|, d)` with `d > 0n`.
 */
export function reduceSignedRatio(n: bigint, d: bigint): Ratio {
  if (typeof n !== "bigint" || typeof d !== "bigint") {
    throw new TypeError("Ratio numerator and denominator must be bigint");
  }
  if (d <= 0n) {
    throw new RangeError("Ratio denominator d must be strictly positive (d > 0)");
  }
  if (n === 0n) {
    return { n: 0n, d: 1n };
  }
  const absN = n < 0n ? -n : n;
  const g = gcdBigInt(absN, d);
  return { n: n / g, d: d / g };
}

/**
 * Clips a half-open analysis period `[period.from, period.to)` to the vehicle's
 * actual ownership window `[acquiredOn, disposedOn + 1 day)` (remembering that
 * `disposedOn` is inclusive while `Period` is half-open `[from, to)`).
 *
 * Returns `null` when the requested period does not overlap ownership at all.
 */
export function clipOwnershipPeriod(
  period: Period,
  acquiredOn: Day,
  disposedOn: Day | null,
): Period | null {
  const reqFrom = assertIsoDay(period.from);
  const reqTo = assertIsoDay(period.to);
  if (reqFrom >= reqTo) {
    throw new ValidationError(
      "Half-open period requires from strictly before to",
      { code: "INVALID_DATE_RANGE" },
    );
  }
  const acq = assertIsoDay(acquiredOn);
  const disp = disposedOn !== null ? assertIsoDay(disposedOn) : null;
  if (disp !== null && disp < acq) {
    throw new ValidationError("Disposal date cannot precede acquisition date", {
      code: "INVALID_DISPOSAL_DATE",
    });
  }

  const clippedFrom = reqFrom >= acq ? reqFrom : acq;
  const ownershipExclusiveEnd = disp !== null ? addCalendarDays(disp, 1) : null;
  const clippedTo =
    ownershipExclusiveEnd !== null && ownershipExclusiveEnd < reqTo
      ? ownershipExclusiveEnd
      : reqTo;

  if (clippedFrom >= clippedTo) {
    return null;
  }
  return { from: clippedFrom, to: clippedTo };
}

/**
 * Computes exact distance driven (km) across odometer readings sorted
 * chronologically:
 * - Respects `reset: true` (meter replacement) by starting a new odometer epoch
 *   without bridging across the reset.
 * - Invalidates decreasing odometer segments (`km < prevKm` without `reset: true`)
 *   and flags `hasDecrease: true` / `incomplete: true`.
 * - Returns `distanceKm: null` when fewer than 2 readings exist or no valid
 *   non-decreasing segment exists.
 */
export function computeOdometerDistance(
  rows: readonly Pick<EnergyFill, "day" | "km" | "reset">[],
): OdometerDistanceResult {
  if (rows.length === 0) {
    return {
      distanceKm: null,
      startKm: null,
      endKm: null,
      readingCount: 0,
      hasDecrease: false,
      hasReset: false,
      incomplete: true,
    };
  }

  const indexed = rows.map((row, index) => {
    const day = assertIsoDay(row.day);
    const km = assertPgBigInt(row.km, `odometer[${index}].km`);
    if (km < 0n) {
      throw new ValidationError("Odometer reading must be non-negative", {
        code: "INVALID_ODOMETER",
      });
    }
    return { day, km, reset: Boolean(row.reset), index };
  });

  indexed.sort((a, b) => {
    if (a.day < b.day) return -1;
    if (a.day > b.day) return 1;
    return a.index - b.index;
  });

  const startKm = indexed[0]!.km;
  const endKm = indexed[indexed.length - 1]!.km;

  if (indexed.length < 2) {
    return {
      distanceKm: null,
      startKm,
      endKm,
      readingCount: indexed.length,
      hasDecrease: false,
      hasReset: Boolean(indexed[0]!.reset),
      incomplete: true,
    };
  }

  let totalDistance = 0n;
  let validSegmentCount = 0;
  let hasDecrease = false;
  let hasReset = false;
  let prevKm = indexed[0]!.km;

  if (indexed[0]!.reset) {
    hasReset = true;
  }

  for (let i = 1; i < indexed.length; i += 1) {
    const cur = indexed[i]!;
    if (cur.reset) {
      hasReset = true;
      prevKm = cur.km;
      continue;
    }
    if (cur.km < prevKm) {
      hasDecrease = true;
      // Invalidate the decreasing segment without lowering prevKm so subsequent
      // readings can never double-count already-driven distance.
      continue;
    }
    const delta = cur.km - prevKm;
    totalDistance = assertPgBigInt(totalDistance + delta, "odometer distance");
    validSegmentCount += 1;
    prevKm = cur.km;
  }

  const distanceKm = !hasDecrease && validSegmentCount > 0 ? totalDistance : null;
  const incomplete =
    distanceKm === null || distanceKm <= 0n || hasDecrease || hasReset;

  return {
    distanceKm,
    startKm,
    endKm,
    readingCount: indexed.length,
    hasDecrease,
    hasReset,
    incomplete,
  };
}

function mapPartKindToVehicleCategory(kind: AssetCostKind): VehicleTcoCategory {
  if (kind === "financing_fee") return "financing_fee";
  if (VEHICLE_OPERATING_KIND_SET.has(kind)) {
    return kind as VehicleTcoCategory;
  }
  return "other";
}

function addMissingReason(list: string[], reason: string): void {
  if (!list.includes(reason)) {
    list.push(reason);
  }
}

function sortAppraisalsNewestFirst(
  appraisals: readonly VehicleTcoAppraisalInput[],
): VehicleTcoAppraisalInput[] {
  return [...appraisals].sort((a, b) => {
    if (a.valuedOn !== b.valuedOn) return a.valuedOn > b.valuedOn ? -1 : 1;
    const ca = a.createdAt ?? "";
    const cb = b.createdAt ?? "";
    if (ca !== cb) return ca > cb ? -1 : 1;
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
  });
}

interface PeriodBucketAccumulator {
  cash: bigint;
  operating: bigint;
  financing: bigint;
  installmentsTotal: bigint;
  loanPrincipalExtra: bigint;
  fuel: bigint;
  charging: bigint;
  cashFxMissing: boolean;
  operatingFxMissing: boolean;
  financingFxMissing: boolean;
  installmentsFxMissing: boolean;
  fuelFxMissing: boolean;
  chargingFxMissing: boolean;
}

function createEmptyBucket(): PeriodBucketAccumulator {
  return {
    cash: 0n,
    operating: 0n,
    financing: 0n,
    installmentsTotal: 0n,
    loanPrincipalExtra: 0n,
    fuel: 0n,
    charging: 0n,
    cashFxMissing: false,
    operatingFxMissing: false,
    financingFxMissing: false,
    installmentsFxMissing: false,
    fuelFxMissing: false,
    chargingFxMissing: false,
  };
}

/**
 * Pure exact-bigint Vehicle TCO analyzer (§8.2 & §3.4, Review Focus #5):
 * - Clips requested period to `[acquiredOn, disposedOn + 1 day)`.
 * - Cash outflows = operating + financing_fee + actual loan installments (`total_minor`),
 *   deduplicating `installments.linked_transaction_id` so a transaction linked BOTH
 *   as an installment and in `asset_cost_parts` is counted ONLY ONCE.
 * - Acquisition purchase price is NEVER mixed into operating or economic TCO.
 * - Economic TCO = operating + financing (interest + financing_fee) + valueChange,
 *   strictly EXCLUDING `principal_minor`, `extra_minor`, and `acquisition_cost_minor`.
 * - Value change = `startValue - endValue` (positive = depreciation cost; negative = appreciation).
 * - When `valueChange < 0n` (appreciation), exposes `withoutAppreciation` alongside `economic`.
 * - Missing valuation -> `valueChange = null, economic = null, perKm = null`, while preserving
 *   `cash`, `operating`, `financing`, and `partialTcoMinor`.
 * - Zero / unknown distance -> `perKm = null` + missing reason.
 * - Missing FX for any foreign-currency item -> NEVER sums across currencies; flags
 *   `missing_fx_rate:<CCY>-><PROP_CCY>` and sets affected totals to `null`.
 */
export function computeVehicleTco(
  input: ComputeVehicleTcoInput,
): VehicleTcoAnalysis {
  const currency = normalizeCurrency(input.currency);
  const asOf = assertIsoDay(input.asOf);
  const acquiredOn = assertIsoDay(input.acquiredOn);
  const acquisitionCostMinor = assertPgBigInt(
    input.acquisitionCostMinor,
    "acquisitionCostMinor",
  );
  const disposedOn =
    input.disposedOn !== null ? assertIsoDay(input.disposedOn) : null;
  const disposalProceedsMinor =
    input.disposalProceedsMinor !== null
      ? assertPgBigInt(input.disposalProceedsMinor, "disposalProceedsMinor")
      : null;

  const requestedPeriod: Period = {
    from: assertIsoDay(input.period.from),
    to: assertIsoDay(input.period.to),
  };
  const clippedPeriod = clipOwnershipPeriod(
    requestedPeriod,
    acquiredOn,
    disposedOn,
  );

  const sortedAppraisals = sortAppraisalsNewestFirst(input.appraisals);
  const latestAppraisal = sortedAppraisals[0] ?? null;

  const assumptions: string[] = [
    "Half-open analysis period [from, to) clipped to actual ownership [acquiredOn, disposedOn + 1 day)",
    "Cash outflows include actual operating expenses, financing fees, and full loan installments (principal + interest + extra); purchase price is shown separately",
    "Economic TCO = operating + financing (loan interest + financing fees) + value change (start - end), strictly excluding loan principal, extra prepayments, and acquisition cost",
    "Transactions linked both in installments.linked_transaction_id and asset_cost_parts are counted once via the authoritative installment split",
    "All monetary amounts and per-km ratios use exact integer minor units and reduced rational bigint math (zero floating-point arithmetic)",
  ];

  const missing: string[] = [];
  const sources: CalculationReportSource[] = [];

  if (clippedPeriod === null) {
    addMissingReason(missing, "period_outside_ownership");
    return {
      requestedPeriod,
      clippedPeriod: null,
      asOf,
      currency,
      tco: null,
      nullableTco: {
        cash: null,
        operating: null,
        financing: null,
        valueChange: null,
        economic: null,
        perKm: null,
      },
      partialTcoMinor: null,
      withoutAppreciation: null,
      appreciated: false,
      startValuation: null,
      endValuation: null,
      latestAppraisal,
      odometer: computeOdometerDistance([]),
      fuelAnalysis: analyzeVehicleEnergy([], "fuel"),
      electricAnalysis: analyzeVehicleEnergy([], "electric"),
      byCategory: CANONICAL_VEHICLE_TCO_CATEGORIES.map((category) => ({
        category,
        group:
          category === "financing_fee" || category === "loan_interest"
            ? "financing"
            : "operating",
        totalMinor: 0n,
        count: 0,
        fxMissing: false,
      })),
      monthly: [],
      annual: [],
      deduplicatedInstallmentTransactions: 0,
      installmentsTotalMinor: 0n,
      loanPrincipalMinor: 0n,
      loanInterestMinor: 0n,
      loanExtraMinor: 0n,
      financingFeesMinor: 0n,
      complete: false,
      missing,
      assumptions,
      sources,
    };
  }

  const clippedFrom = clippedPeriod.from;
  const clippedTo = clippedPeriod.to;
  const clippedEndInclusive = addCalendarDays(clippedTo, -1);

  // 1. Filter installments to clipped period and build authoritative linked_transaction_id set
  const periodInstallments: VehicleTcoInstallmentInput[] = [];
  const installmentLinkedTxIds = new Set<Id>(
    input.allVehicleInstallmentLinkedTxIds ?? [],
  );
  const mismatchedInstallmentLinkedTxIds = new Set<Id>(
    input.mismatchedInstallmentLinkedTxIds ?? [],
  );

  for (const inst of input.installments) {
    const paidOn = assertIsoDay(inst.paidOn);
    if (inst.linkedTransactionId) {
      installmentLinkedTxIds.add(inst.linkedTransactionId);
      if (inst.linkedTransactionAmountMismatch) {
        mismatchedInstallmentLinkedTxIds.add(inst.linkedTransactionId);
      }
    }
    if (paidOn >= clippedFrom && paidOn < clippedTo) {
      periodInstallments.push(inst);
      if (
        inst.linkedTransactionId &&
        mismatchedInstallmentLinkedTxIds.has(inst.linkedTransactionId)
      ) {
        addMissingReason(
          missing,
          `installment_amount_mismatch:${inst.linkedTransactionId}`,
        );
      }
    }
  }

  // 2. Filter cost parts to clipped period, deduplicate this vehicle's linked
  //    installments, and exclude contradictory links to OTHER loans' installments
  const periodParts: VehicleTcoPartInput[] = [];
  const deduplicatedTxIds = new Set<Id>();
  const conflictingInstallmentLinkedTxIds =
    input.conflictingInstallmentLinkedTxIds ?? new Set<Id>();

  for (const part of input.parts) {
    const day = assertIsoDay(part.day);
    if (day < clippedFrom || day >= clippedTo) continue;
    if (installmentLinkedTxIds.has(part.transactionId)) {
      deduplicatedTxIds.add(part.transactionId);
      if (mismatchedInstallmentLinkedTxIds.has(part.transactionId)) {
        addMissingReason(
          missing,
          `installment_amount_mismatch:${part.transactionId}`,
        );
      }
      continue;
    }
    if (conflictingInstallmentLinkedTxIds.has(part.transactionId)) {
      addMissingReason(
        missing,
        `conflicting_installment_link:${part.transactionId}`,
      );
      continue;
    }
    periodParts.push(part);
  }

  // 3. Aggregate parts & installments with strict multi-currency FX safety
  const categoryAcc = new Map<
    VehicleTcoCategory,
    { total: bigint; count: number; fxMissing: boolean }
  >();
  for (const cat of CANONICAL_VEHICLE_TCO_CATEGORIES) {
    categoryAcc.set(cat, { total: 0n, count: 0, fxMissing: false });
  }

  const monthlyMap = new Map<string, PeriodBucketAccumulator>();
  const annualMap = new Map<string, PeriodBucketAccumulator>();
  const getMonthly = (day: Day): PeriodBucketAccumulator => {
    const key = day.slice(0, 7);
    let bucket = monthlyMap.get(key);
    if (!bucket) {
      bucket = createEmptyBucket();
      monthlyMap.set(key, bucket);
    }
    return bucket;
  };
  const getAnnual = (day: Day): PeriodBucketAccumulator => {
    const key = day.slice(0, 4);
    let bucket = annualMap.get(key);
    if (!bucket) {
      bucket = createEmptyBucket();
      annualMap.set(key, bucket);
    }
    return bucket;
  };

  let operatingSum = 0n;
  let operatingFxMissing = false;
  let financingFeesSum = 0n;
  let financingFeesFxMissing = false;

  for (const part of periodParts) {
    const cat = mapPartKindToVehicleCategory(part.kind);
    let catEntry = categoryAcc.get(cat);
    if (!catEntry) {
      catEntry = { total: 0n, count: 0, fxMissing: false };
      categoryAcc.set(cat, catEntry);
    }
    catEntry.count += 1;

    const mBucket = getMonthly(part.day);
    const yBucket = getAnnual(part.day);

    sources.push({
      id: `asset_cost_part:${part.id}`,
      day: part.day,
      version: part.revision ?? "1",
    });

    if (part.fxMissing || part.minor === null) {
      const srcCcy = normalizeCurrency(part.sourceCurrency);
      addMissingReason(missing, `missing_fx_rate:${srcCcy}->${currency}`);
      catEntry.fxMissing = true;
      mBucket.cashFxMissing = true;
      yBucket.cashFxMissing = true;
      if (cat === "financing_fee") {
        financingFeesFxMissing = true;
        mBucket.financingFxMissing = true;
        yBucket.financingFxMissing = true;
      } else {
        operatingFxMissing = true;
        mBucket.operatingFxMissing = true;
        yBucket.operatingFxMissing = true;
        if (cat === "fuel") {
          mBucket.fuelFxMissing = true;
          yBucket.fuelFxMissing = true;
        } else if (cat === "charging") {
          mBucket.chargingFxMissing = true;
          yBucket.chargingFxMissing = true;
        }
      }
      continue;
    }

    const partMinor = assertPgBigInt(part.minor, "part.minor");
    catEntry.total = assertPgBigInt(catEntry.total + partMinor, "category total");
    mBucket.cash = assertPgBigInt(mBucket.cash + partMinor, "monthly cash");
    yBucket.cash = assertPgBigInt(yBucket.cash + partMinor, "annual cash");

    if (cat === "financing_fee") {
      financingFeesSum = assertPgBigInt(
        financingFeesSum + partMinor,
        "financingFeesSum",
      );
      mBucket.financing = assertPgBigInt(
        mBucket.financing + partMinor,
        "monthly financing",
      );
      yBucket.financing = assertPgBigInt(
        yBucket.financing + partMinor,
        "annual financing",
      );
    } else {
      operatingSum = assertPgBigInt(operatingSum + partMinor, "operatingSum");
      mBucket.operating = assertPgBigInt(
        mBucket.operating + partMinor,
        "monthly operating",
      );
      yBucket.operating = assertPgBigInt(
        yBucket.operating + partMinor,
        "annual operating",
      );
      if (cat === "fuel") {
        mBucket.fuel = assertPgBigInt(mBucket.fuel + partMinor, "monthly fuel");
        yBucket.fuel = assertPgBigInt(yBucket.fuel + partMinor, "annual fuel");
      } else if (cat === "charging") {
        mBucket.charging = assertPgBigInt(
          mBucket.charging + partMinor,
          "monthly charging",
        );
        yBucket.charging = assertPgBigInt(
          yBucket.charging + partMinor,
          "annual charging",
        );
      }
    }
  }

  let installmentsTotalSum = 0n;
  let loanPrincipalSum = 0n;
  let loanInterestSum = 0n;
  let loanExtraSum = 0n;
  let installmentsFxMissing = false;

  const loanInterestCat = categoryAcc.get("loan_interest")!;

  for (const inst of periodInstallments) {
    const mBucket = getMonthly(inst.paidOn);
    const yBucket = getAnnual(inst.paidOn);

    sources.push({
      id: `installment:${inst.id}`,
      day: inst.paidOn,
      version: inst.revision ?? "1",
    });

    if (
      inst.fxMissing ||
      inst.totalMinor === null ||
      inst.interestMinor === null ||
      inst.principalMinor === null ||
      inst.extraMinor === null
    ) {
      const srcCcy = normalizeCurrency(inst.sourceCurrency);
      addMissingReason(missing, `missing_fx_rate:${srcCcy}->${currency}`);
      installmentsFxMissing = true;
      loanInterestCat.fxMissing = true;
      loanInterestCat.count += 1;
      mBucket.cashFxMissing = true;
      mBucket.financingFxMissing = true;
      mBucket.installmentsFxMissing = true;
      yBucket.cashFxMissing = true;
      yBucket.financingFxMissing = true;
      yBucket.installmentsFxMissing = true;
      continue;
    }

    const total = assertPgBigInt(inst.totalMinor, "installment.totalMinor");
    const principal = assertPgBigInt(
      inst.principalMinor,
      "installment.principalMinor",
    );
    const interest = assertPgBigInt(
      inst.interestMinor,
      "installment.interestMinor",
    );
    const extra = assertPgBigInt(inst.extraMinor, "installment.extraMinor");
    const principalPlusExtra = assertPgBigInt(
      principal + extra,
      "installment.principal+extra",
    );

    installmentsTotalSum = assertPgBigInt(
      installmentsTotalSum + total,
      "installmentsTotalSum",
    );
    loanPrincipalSum = assertPgBigInt(
      loanPrincipalSum + principal,
      "loanPrincipalSum",
    );
    loanInterestSum = assertPgBigInt(
      loanInterestSum + interest,
      "loanInterestSum",
    );
    loanExtraSum = assertPgBigInt(loanExtraSum + extra, "loanExtraSum");

    if (interest > 0n || total > 0n) {
      loanInterestCat.total = assertPgBigInt(
        loanInterestCat.total + interest,
        "loan_interest total",
      );
      loanInterestCat.count += 1;
    }

    mBucket.cash = assertPgBigInt(mBucket.cash + total, "monthly cash");
    mBucket.financing = assertPgBigInt(
      mBucket.financing + interest,
      "monthly financing",
    );
    mBucket.installmentsTotal = assertPgBigInt(
      mBucket.installmentsTotal + total,
      "monthly installmentsTotal",
    );
    mBucket.loanPrincipalExtra = assertPgBigInt(
      mBucket.loanPrincipalExtra + principalPlusExtra,
      "monthly loanPrincipalExtra",
    );

    yBucket.cash = assertPgBigInt(yBucket.cash + total, "annual cash");
    yBucket.financing = assertPgBigInt(
      yBucket.financing + interest,
      "annual financing",
    );
    yBucket.installmentsTotal = assertPgBigInt(
      yBucket.installmentsTotal + total,
      "annual installmentsTotal",
    );
    yBucket.loanPrincipalExtra = assertPgBigInt(
      yBucket.loanPrincipalExtra + principalPlusExtra,
      "annual loanPrincipalExtra",
    );
  }

  const operatingMinor: bigint | null = operatingFxMissing ? null : operatingSum;
  const financingFeesMinor: bigint | null = financingFeesFxMissing
    ? null
    : financingFeesSum;
  const installmentsTotalMinor: bigint | null = installmentsFxMissing
    ? null
    : installmentsTotalSum;
  const loanPrincipalMinor: bigint | null = installmentsFxMissing
    ? null
    : loanPrincipalSum;
  const loanInterestMinor: bigint | null = installmentsFxMissing
    ? null
    : loanInterestSum;
  const loanExtraMinor: bigint | null = installmentsFxMissing
    ? null
    : loanExtraSum;

  const financingMinor: bigint | null =
    financingFeesMinor !== null && loanInterestMinor !== null
      ? assertPgBigInt(financingFeesMinor + loanInterestMinor, "financingMinor")
      : null;

  const cashMinor: bigint | null =
    operatingMinor !== null &&
    financingFeesMinor !== null &&
    installmentsTotalMinor !== null
      ? assertPgBigInt(
          operatingMinor + financingFeesMinor + installmentsTotalMinor,
          "cashMinor",
        )
      : null;

  const partialTcoMinor: bigint | null =
    operatingMinor !== null && financingMinor !== null
      ? assertPgBigInt(operatingMinor + financingMinor, "partialTcoMinor")
      : null;

  // 4. Resolve Start & End Valuations for [clippedFrom, clippedEndInclusive]
  //    Collapse multiple same-day appraisal corrections to the single latest
  //    authoritative record (`createdAt DESC, id DESC`) per `valuedOn` day so
  //    an earlier same-day record can never masquerade as a closing valuation.
  const dailyAppraisals: VehicleTcoAppraisalInput[] = [];
  const seenValuedOn = new Set<Day>();
  for (const appraisal of sortedAppraisals) {
    if (!seenValuedOn.has(appraisal.valuedOn)) {
      seenValuedOn.add(appraisal.valuedOn);
      dailyAppraisals.push(appraisal);
    }
  }

  let startValuation: VehicleTcoValuationPoint | null = null;
  let startAppraisalId: Id | null = null;
  let valuationFxMissing = false;

  if (clippedFrom === acquiredOn) {
    startValuation = {
      source: "acquisition",
      day: acquiredOn,
      valueMinor: acquisitionCostMinor,
      appraisalId: null,
    };
  } else {
    const startAppraisal =
      dailyAppraisals.find((a) => a.valuedOn <= clippedFrom) ?? null;
    if (startAppraisal) {
      if (startAppraisal.fxMissing || startAppraisal.valueMinor === null) {
        const srcCcy = normalizeCurrency(startAppraisal.sourceCurrency);
        addMissingReason(missing, `missing_fx_rate:${srcCcy}->${currency}`);
        valuationFxMissing = true;
      } else {
        startValuation = {
          source: "appraisal",
          day: startAppraisal.valuedOn,
          valueMinor: assertPgBigInt(
            startAppraisal.valueMinor,
            "startAppraisal.valueMinor",
          ),
          appraisalId: startAppraisal.id,
        };
        startAppraisalId = startAppraisal.id;
        sources.push({
          id: `appraisal:${startAppraisal.id}`,
          day: startAppraisal.valuedOn,
          version: startAppraisal.revision ?? "1",
        });
      }
    } else {
      addMissingReason(missing, "missing_start_valuation");
    }
  }

  let endValuation: VehicleTcoValuationPoint | null = null;
  if (
    disposedOn !== null &&
    disposedOn <= clippedEndInclusive &&
    disposalProceedsMinor !== null
  ) {
    endValuation = {
      source: "disposal",
      day: disposedOn,
      valueMinor: disposalProceedsMinor,
      appraisalId: null,
    };
  } else {
    // End valuation appraisal must be recorded within [clippedFrom, clippedEndInclusive],
    // collapsed to the latest same-day correction, strictly chronologically later than
    // startValuation (unless single-day clippedFrom === clippedEndInclusive), and when
    // startValuation comes from acquisition must NOT masquerade as a closing valuation
    // via a `method: "purchase"` or acquisition-day opening appraisal.
    const isSingleDayWindow = clippedFrom === clippedEndInclusive;
    const endAppraisal =
      dailyAppraisals.find(
        (a) =>
          a.valuedOn <= clippedEndInclusive &&
          a.valuedOn >= clippedFrom &&
          (startAppraisalId === null || a.id !== startAppraisalId) &&
          (startValuation === null ||
            a.valuedOn > startValuation.day ||
            (isSingleDayWindow && a.valuedOn >= startValuation.day)) &&
          (startValuation?.source !== "acquisition" ||
            (a.method !== "purchase" &&
              (a.valuedOn > acquiredOn || clippedEndInclusive === acquiredOn))),
      ) ?? null;
    if (endAppraisal) {
      if (endAppraisal.fxMissing || endAppraisal.valueMinor === null) {
        const srcCcy = normalizeCurrency(endAppraisal.sourceCurrency);
        addMissingReason(missing, `missing_fx_rate:${srcCcy}->${currency}`);
        valuationFxMissing = true;
      } else {
        endValuation = {
          source: "appraisal",
          day: endAppraisal.valuedOn,
          valueMinor: assertPgBigInt(
            endAppraisal.valueMinor,
            "endAppraisal.valueMinor",
          ),
          appraisalId: endAppraisal.id,
        };
        sources.push({
          id: `appraisal:${endAppraisal.id}`,
          day: endAppraisal.valuedOn,
          version: endAppraisal.revision ?? "1",
        });
      }
    } else {
      addMissingReason(missing, "missing_end_valuation");
    }
  }

  const valueChangeMinor: bigint | null =
    !valuationFxMissing && startValuation !== null && endValuation !== null
      ? assertPgBigInt(
          startValuation.valueMinor - endValuation.valueMinor,
          "valueChangeMinor",
        )
      : null;

  const appreciated = valueChangeMinor !== null && valueChangeMinor < 0n;

  const economicMinor: bigint | null =
    partialTcoMinor !== null && valueChangeMinor !== null
      ? assertPgBigInt(partialTcoMinor + valueChangeMinor, "economicMinor")
      : null;

  // 5. Filter energy fills to clipped period -> distance & carrier rates
  const periodFills = input.energyFills.filter(
    (f) => f.day >= clippedFrom && f.day < clippedTo,
  );
  const odometer = computeOdometerDistance(periodFills);
  const fuelAnalysis = analyzeVehicleEnergy(periodFills, "fuel");
  const electricAnalysis = analyzeVehicleEnergy(periodFills, "electric");

  for (const f of periodFills) {
    sources.push({
      id: `vehicle_energy:${f.id ?? f.transactionId}`,
      day: f.day,
      version: f.revision ?? "1",
    });
  }

  if (odometer.hasDecrease) {
    addMissingReason(missing, "odometer_decrease");
  }
  if (odometer.hasReset) {
    addMissingReason(missing, "odometer_meter_reset");
  }
  if (odometer.distanceKm === null) {
    addMissingReason(missing, "missing_distance");
  } else if (odometer.distanceKm <= 0n) {
    addMissingReason(missing, "zero_distance");
  }

  const positiveDistanceKm =
    !odometer.hasDecrease &&
    odometer.distanceKm !== null &&
    odometer.distanceKm > 0n
      ? odometer.distanceKm
      : null;

  const perKm: Ratio | null =
    economicMinor !== null && positiveDistanceKm !== null
      ? reduceSignedRatio(economicMinor, positiveDistanceKm)
      : null;

  const withoutAppreciation: VehicleTcoWithoutAppreciation | null = appreciated
    ? {
        economicMinor: partialTcoMinor,
        perKm:
          partialTcoMinor !== null && positiveDistanceKm !== null
            ? reduceSignedRatio(partialTcoMinor, positiveDistanceKm)
            : null,
      }
    : null;

  // 6. Build ordered category, monthly, and annual breakdowns
  const byCategory: VehicleTcoCategoryBreakdown[] = [];
  for (const cat of VEHICLE_TCO_CATEGORIES) {
    const entry = categoryAcc.get(cat);
    if (!entry) continue;
    if (cat === "other" && entry.count === 0) continue;
    byCategory.push({
      category: cat,
      group:
        cat === "financing_fee" || cat === "loan_interest"
          ? "financing"
          : "operating",
      totalMinor: entry.fxMissing ? null : entry.total,
      count: entry.count,
      fxMissing: entry.fxMissing,
    });
  }

  const monthly: VehicleTcoMonthlyBucket[] = [...monthlyMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([month, b]) => ({
      month,
      cashMinor: b.cashFxMissing ? null : b.cash,
      operatingMinor: b.operatingFxMissing ? null : b.operating,
      financingMinor: b.financingFxMissing ? null : b.financing,
      installmentsTotalMinor: b.installmentsFxMissing
        ? null
        : b.installmentsTotal,
      loanPrincipalExtraMinor: b.installmentsFxMissing
        ? null
        : b.loanPrincipalExtra,
      fuelMinor: b.fuelFxMissing ? null : b.fuel,
      chargingMinor: b.chargingFxMissing ? null : b.charging,
      fxMissing:
        b.cashFxMissing ||
        b.operatingFxMissing ||
        b.financingFxMissing ||
        b.installmentsFxMissing,
    }));

  const annual: VehicleTcoAnnualBucket[] = [...annualMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([year, b]) => ({
      year,
      cashMinor: b.cashFxMissing ? null : b.cash,
      operatingMinor: b.operatingFxMissing ? null : b.operating,
      financingMinor: b.financingFxMissing ? null : b.financing,
      installmentsTotalMinor: b.installmentsFxMissing
        ? null
        : b.installmentsTotal,
      loanPrincipalExtraMinor: b.installmentsFxMissing
        ? null
        : b.loanPrincipalExtra,
      fuelMinor: b.fuelFxMissing ? null : b.fuel,
      chargingMinor: b.chargingFxMissing ? null : b.charging,
      fxMissing:
        b.cashFxMissing ||
        b.operatingFxMissing ||
        b.financingFxMissing ||
        b.installmentsFxMissing,
    }));

  const nullableTco: NullableTco = {
    cash: cashMinor,
    operating: operatingMinor,
    financing: financingMinor,
    valueChange: valueChangeMinor,
    economic: economicMinor,
    perKm,
  };

  const tco: Tco | null =
    cashMinor !== null && operatingMinor !== null && financingMinor !== null
      ? {
          cash: cashMinor,
          operating: operatingMinor,
          financing: financingMinor,
          valueChange: valueChangeMinor,
          economic: economicMinor,
          perKm,
        }
      : null;

  const complete = missing.length === 0 && tco !== null && economicMinor !== null && perKm !== null;

  return {
    requestedPeriod,
    clippedPeriod,
    asOf,
    currency,
    tco,
    nullableTco,
    partialTcoMinor,
    withoutAppreciation,
    appreciated,
    startValuation,
    endValuation,
    latestAppraisal,
    odometer,
    fuelAnalysis,
    electricAnalysis,
    byCategory,
    monthly,
    annual,
    deduplicatedInstallmentTransactions: deduplicatedTxIds.size,
    installmentsTotalMinor,
    loanPrincipalMinor,
    loanInterestMinor,
    loanExtraMinor,
    financingFeesMinor,
    complete,
    missing,
    assumptions,
    sources,
  };
}
