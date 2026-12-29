import {
  assertIsoDay,
  assertPgBigInt,
  gcdBigInt,
  normalizeCurrency,
  type SupportedCurrency,
} from "../money.js";
import type {
  CalculationReportSource,
  Period,
  SourcePart,
} from "../reports.js";
import { addCalendarDays } from "../subscriptions.js";
import {
  ConflictError,
  type Day,
  type Id,
  isUuid,
  type Ratio,
  ValidationError,
} from "../types.js";
import type { PropertyAssetKind } from "./loans.js";
import { clipOwnershipPeriod } from "./vehicle.js";

/**
 * Canonical Wave C cost kinds covering both vehicles (§8.2) and real estate
 * (§8.3 / §8.4) so Tasks 28–31 extend analytics without altering migration 047.
 */
export const ASSET_COST_KINDS = [
  "fuel",
  "charging",
  "insurance",
  "service",
  "tires",
  "parking_tolls",
  "inspection",
  "wash_other",
  "financing_fee",
  "utilities",
  "admin_hoa",
  "property_tax",
  "maintenance",
  "renovation",
  "capex",
  "other",
] as const;

export type AssetCostKind = (typeof ASSET_COST_KINDS)[number];

export const VEHICLE_COST_KINDS: readonly AssetCostKind[] = Object.freeze([
  "fuel",
  "charging",
  "insurance",
  "service",
  "tires",
  "parking_tolls",
  "inspection",
  "wash_other",
  "financing_fee",
  "other",
]);

export const REAL_ESTATE_COST_KINDS: readonly AssetCostKind[] = Object.freeze([
  "utilities",
  "admin_hoa",
  "insurance",
  "property_tax",
  "maintenance",
  "renovation",
  "capex",
  "financing_fee",
  "other",
]);

export const ASSET_COST_SUM_CALC_VERSION = "asset_costs.parts.v1" as const;
export const MAX_ASSET_COST_PARTS_PER_TRANSACTION = 200;

const ASSET_COST_KIND_SET: ReadonlySet<string> = new Set(ASSET_COST_KINDS);

export function isAssetCostKind(value: unknown): value is AssetCostKind {
  return typeof value === "string" && ASSET_COST_KIND_SET.has(value);
}

export function getRecommendedCostKindsForAsset(
  assetKind: PropertyAssetKind,
): readonly AssetCostKind[] {
  return assetKind === "vehicle" ? VEHICLE_COST_KINDS : REAL_ESTATE_COST_KINDS;
}

export type AssetPart = SourcePart & {
  readonly assetId: Id;
  readonly kind: AssetCostKind;
};

export interface ValidateAssetPartsInput {
  readonly transactionId: Id;
  readonly transactionAmountMinor: bigint;
  readonly splits: ReadonlyMap<Id, bigint>;
  readonly parts: readonly AssetPart[];
}

export interface ValidatedAssetPartsResult {
  readonly parts: readonly AssetPart[];
  readonly totalMinor: bigint;
  readonly mode: "empty" | "whole" | "splits";
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

/**
 * Pure exact-bigint validation of asset cost allocations for a single posted
 * ledger transaction.
 *
 * Enforces:
 * - Disjointness: whole-transaction (`splitId === null`) and split-level
 *   (`splitId !== null`) allocations can NEVER coexist on the same transaction
 *   (`409 ASSET_COST_DISJOINTNESS_CONFLICT`).
 * - Single whole-tx rule: whole-transaction allocation allows at most ONE entry
 *   without splits; allocating across multiple assets requires ledger splits
 *   (`409 ASSET_COST_WHOLE_TX_CONFLICT`).
 * - Sign compatibility: allocated costs require strictly negative (outflow)
 *   source transaction and split amounts (`409 ASSET_COST_SIGN_MISMATCH`).
 * - No over-allocation: per-split sum <= abs(split.amountMinor) and total sum
 *   <= abs(transaction.amountMinor) (`409 ASSET_COST_OVER_ALLOCATION`).
 */
export function validateAssetPartsForTransaction(
  input: ValidateAssetPartsInput,
): ValidatedAssetPartsResult {
  if (!isUuid(input.transactionId)) {
    throw new ValidationError("Invalid transactionId: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }
  const txAmountMinor = assertPgBigInt(
    input.transactionAmountMinor,
    "transactionAmountMinor",
  );
  if (!Array.isArray(input.parts)) {
    throw new ValidationError("parts must be an array", {
      code: "VALIDATION_ERROR",
    });
  }
  if (input.parts.length > MAX_ASSET_COST_PARTS_PER_TRANSACTION) {
    throw new ValidationError(
      `A transaction can have at most ${MAX_ASSET_COST_PARTS_PER_TRANSACTION} asset cost parts`,
      { code: "TOO_MANY_ASSET_COST_PARTS" },
    );
  }

  if (input.parts.length === 0) {
    return {
      parts: [],
      totalMinor: 0n,
      mode: "empty",
    };
  }

  let wholeCount = 0;
  let splitCount = 0;
  let totalMinor = 0n;
  const allocatedBySplit = new Map<Id, bigint>();
  const normalized: AssetPart[] = [];

  for (let i = 0; i < input.parts.length; i += 1) {
    const raw = input.parts[i]!;
    if (!raw || typeof raw !== "object") {
      throw new ValidationError(`parts[${i}] must be an object`, {
        code: "VALIDATION_ERROR",
      });
    }
    if (!isUuid(raw.assetId)) {
      throw new ValidationError(`parts[${i}].assetId must be a valid UUID`, {
        code: "INVALID_ASSET_ID",
      });
    }
    if (raw.transactionId !== input.transactionId) {
      throw new ValidationError(
        `parts[${i}].transactionId must match target transactionId`,
        { code: "TRANSACTION_MISMATCH" },
      );
    }
    if (raw.splitId !== null && !isUuid(raw.splitId)) {
      throw new ValidationError(`parts[${i}].splitId must be a valid UUID or null`, {
        code: "INVALID_SPLIT_ID",
      });
    }
    if (!isAssetCostKind(raw.kind)) {
      throw new ValidationError(`parts[${i}].kind "${String(raw.kind)}" is invalid`, {
        code: "INVALID_ASSET_COST_KIND",
      });
    }
    const partMinor = assertPgBigInt(raw.minor, `parts[${i}].minor`);
    if (partMinor <= 0n) {
      throw new ValidationError(`parts[${i}].minor must be strictly positive`, {
        code: "INVALID_ASSET_COST_AMOUNT",
      });
    }

    if (raw.splitId === null) {
      wholeCount += 1;
    } else {
      splitCount += 1;
      const prev = allocatedBySplit.get(raw.splitId) ?? 0n;
      allocatedBySplit.set(
        raw.splitId,
        assertPgBigInt(prev + partMinor, `split[${raw.splitId}] sum`),
      );
    }

    totalMinor = assertPgBigInt(totalMinor + partMinor, "asset cost parts sum");
    normalized.push({
      assetId: raw.assetId,
      transactionId: input.transactionId,
      splitId: raw.splitId,
      minor: partMinor,
      kind: raw.kind,
    });
  }

  if (wholeCount > 0 && splitCount > 0) {
    throw new ConflictError(
      "Cannot mix whole-transaction and split asset cost allocations on the same transaction",
      {
        code: "ASSET_COST_DISJOINTNESS_CONFLICT",
        details: { transactionId: input.transactionId },
      },
    );
  }

  if (wholeCount > 1) {
    throw new ConflictError(
      "Whole-transaction asset cost allocation permits at most one entry without splits; split the transaction to allocate across multiple assets",
      {
        code: "ASSET_COST_WHOLE_TX_CONFLICT",
        details: { transactionId: input.transactionId, wholeCount },
      },
    );
  }

  if (txAmountMinor >= 0n) {
    throw new ConflictError(
      "Asset cost allocations require an expense (negative) transaction amount",
      {
        code: "ASSET_COST_SIGN_MISMATCH",
        details: {
          transactionId: input.transactionId,
          transactionAmountMinor: txAmountMinor.toString(10),
        },
      },
    );
  }

  const txCap = absBigInt(txAmountMinor);
  if (totalMinor > txCap) {
    throw new ConflictError(
      `Allocated asset cost parts (${totalMinor.toString(10)}) exceed transaction amount (${txCap.toString(10)})`,
      {
        code: "ASSET_COST_OVER_ALLOCATION",
        details: {
          transactionId: input.transactionId,
          sourceMinor: txCap.toString(10),
          allocatedMinor: totalMinor.toString(10),
        },
      },
    );
  }

  if (splitCount > 0) {
    for (const [splitId, splitAllocated] of allocatedBySplit.entries()) {
      const splitAmountMinor = input.splits.get(splitId);
      if (splitAmountMinor === undefined) {
        throw new ValidationError(
          `Split "${splitId}" does not belong to transaction "${input.transactionId}"`,
          {
            code: "SPLIT_TRANSACTION_MISMATCH",
            details: { transactionId: input.transactionId, splitId },
          },
        );
      }
      if (splitAmountMinor >= 0n) {
        throw new ConflictError(
          `Split "${splitId}" is not an expense (negative) amount and cannot carry asset cost allocations`,
          {
            code: "ASSET_COST_SIGN_MISMATCH",
            details: {
              transactionId: input.transactionId,
              splitId,
              splitAmountMinor: splitAmountMinor.toString(10),
            },
          },
        );
      }
      const splitCap = absBigInt(splitAmountMinor);
      if (splitAllocated > splitCap) {
        throw new ConflictError(
          `Allocated asset cost parts (${splitAllocated.toString(10)}) exceed split amount (${splitCap.toString(10)})`,
          {
            code: "ASSET_COST_OVER_ALLOCATION",
            details: {
              transactionId: input.transactionId,
              splitId,
              sourceMinor: splitCap.toString(10),
              allocatedMinor: splitAllocated.toString(10),
            },
          },
        );
      }
    }
  }

  return {
    parts: normalized,
    totalMinor,
    mode: wholeCount > 0 ? "whole" : "splits",
  };
}

/**
 * Exact `bigint` sum of asset cost parts (zero IEEE-754 floating-point math).
 */
export function sumAssetParts(
  parts: readonly Pick<AssetPart, "minor">[],
): bigint {
  let total = 0n;
  for (let i = 0; i < parts.length; i += 1) {
    const partMinor = assertPgBigInt(parts[i]!.minor, `assetParts[${i}].minor`);
    total = assertPgBigInt(total + partMinor, "sumAssetParts");
  }
  return total;
}

/**
 * Exact `bigint` breakdown of asset cost parts grouped by canonical `AssetCostKind`
 * (for same-currency sets).
 */
export function groupAssetPartsByKind(
  parts: readonly Pick<AssetPart, "kind" | "minor">[],
): ReadonlyMap<AssetCostKind, { readonly totalMinor: bigint; readonly count: number }> {
  const map = new Map<AssetCostKind, { totalMinor: bigint; count: number }>();
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const partMinor = assertPgBigInt(part.minor, `assetParts[${i}].minor`);
    const prev = map.get(part.kind);
    if (prev) {
      prev.totalMinor = assertPgBigInt(prev.totalMinor + partMinor, `groupAssetPartsByKind[${part.kind}]`);
      prev.count += 1;
    } else {
      map.set(part.kind, { totalMinor: partMinor, count: 1 });
    }
  }
  return map;
}

/**
 * Exact `bigint` totals of asset cost parts grouped by currency code so minor
 * units of different currencies / decimal scales are NEVER summed together.
 */
export function groupAssetPartsByCurrency(
  parts: readonly (Pick<AssetPart, "minor"> & { readonly currency: string })[],
): ReadonlyMap<string, { readonly totalMinor: bigint; readonly count: number }> {
  const map = new Map<string, { totalMinor: bigint; count: number }>();
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const partMinor = assertPgBigInt(part.minor, `assetParts[${i}].minor`);
    const prev = map.get(part.currency);
    if (prev) {
      prev.totalMinor = assertPgBigInt(
        prev.totalMinor + partMinor,
        `groupAssetPartsByCurrency[${part.currency}]`,
      );
      prev.count += 1;
    } else {
      map.set(part.currency, { totalMinor: partMinor, count: 1 });
    }
  }
  return map;
}

/**
 * Exact `bigint` breakdown of asset cost parts grouped by `(currency, kind)`.
 */
export function groupAssetPartsByCurrencyAndKind(
  parts: readonly (Pick<AssetPart, "kind" | "minor"> & {
    readonly currency: string;
  })[],
): readonly {
  readonly currency: string;
  readonly kind: AssetCostKind;
  readonly totalMinor: bigint;
  readonly count: number;
}[] {
  const map = new Map<
    string,
    {
      readonly currency: string;
      readonly kind: AssetCostKind;
      totalMinor: bigint;
      count: number;
    }
  >();
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const partMinor = assertPgBigInt(part.minor, `assetParts[${i}].minor`);
    const key = `${part.currency}\u0000${part.kind}`;
    const prev = map.get(key);
    if (prev) {
      prev.totalMinor = assertPgBigInt(
        prev.totalMinor + partMinor,
        `groupAssetPartsByCurrencyAndKind[${part.currency}:${part.kind}]`,
      );
      prev.count += 1;
    } else {
      map.set(key, {
        currency: part.currency,
        kind: part.kind,
        totalMinor: partMinor,
        count: 1,
      });
    }
  }
  return [...map.values()];
}

// =============================================================================
// M3v2-30: Real Estate Usage Periods, Ownership Shares & Property Costs
// =============================================================================

export const PROPERTY_USAGES = ["own", "rent", "vacant"] as const;
export type Usage = (typeof PROPERTY_USAGES)[number];

const PROPERTY_USAGE_SET: ReadonlySet<string> = new Set(PROPERTY_USAGES);

export function isPropertyUsage(value: unknown): value is Usage {
  return typeof value === "string" && PROPERTY_USAGE_SET.has(value);
}

export const PROPERTY_COSTS_CALC_VERSION = "property.costs.v1" as const;

export const PROPERTY_COST_CATEGORIES = [
  "utilities",
  "admin_hoa",
  "insurance",
  "property_tax",
  "maintenance",
  "other",
  "renovation",
  "capex",
  "financing_fee",
  "loan_installments",
] as const;

export type PropertyCostCategory = (typeof PROPERTY_COST_CATEGORIES)[number];

export const CANONICAL_PROPERTY_COST_CATEGORIES: readonly PropertyCostCategory[] =
  Object.freeze([
    "utilities",
    "admin_hoa",
    "insurance",
    "property_tax",
    "maintenance",
    "renovation",
    "capex",
    "financing_fee",
    "loan_installments",
  ]);

const PROPERTY_CAPEX_KIND_SET: ReadonlySet<string> = new Set([
  "renovation",
  "capex",
]);

const MAX_NUMERIC_78 = 10n ** 78n;

/**
 * Brief domain interface:
 * `PropertyCosts = { operating: bigint, capex: bigint, perM2: Ratio | null, debtService: bigint, outstanding: bigint }`
 */
export interface PropertyCosts {
  readonly operating: bigint;
  readonly capex: bigint;
  readonly perM2: Ratio | null;
  readonly debtService: bigint;
  readonly outstanding: bigint;
}

export interface NullablePropertyCosts {
  readonly operating: bigint | null;
  readonly capex: bigint | null;
  readonly perM2: Ratio | null;
  readonly debtService: bigint | null;
  readonly outstanding: bigint | null;
}

export interface PropertyUsagePeriodInput {
  readonly id?: Id;
  readonly fromDay: Day;
  readonly toDay: Day | null;
  readonly kind: Usage;
  readonly revision?: string;
}

export interface PropertyOwnershipPeriodInput {
  readonly id?: Id;
  readonly fromDay: Day;
  readonly toDay: Day | null;
  readonly shareN: bigint;
  readonly shareD: bigint;
  readonly revision?: string;
}

export interface PropertyCostPartInput {
  readonly id: Id;
  readonly transactionId: Id;
  readonly splitId: Id | null;
  readonly day: Day;
  /** Converted minor amount in property currency, or `null` when FX is missing. */
  readonly minor: bigint | null;
  readonly sourceMinor: bigint;
  readonly sourceCurrency: SupportedCurrency;
  readonly kind: AssetCostKind;
  readonly fxMissing: boolean;
  readonly revision?: string;
}

export interface PropertyLoanInstallmentInput {
  readonly id: Id;
  readonly loanId: Id;
  readonly paidOn: Day;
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

export interface PropertyLoanOutstandingInput {
  readonly loanId: Id;
  readonly currentBalanceMinor: bigint | null;
  readonly sourceCurrency: SupportedCurrency;
  readonly fxMissing: boolean;
  readonly revision?: string;
}

export interface PropertyCostCategoryBreakdown {
  readonly category: PropertyCostCategory;
  readonly group: "operating" | "capex" | "financing";
  readonly totalMinor: bigint | null;
  readonly count: number;
  readonly fxMissing: boolean;
}

export interface PropertyCostMonthlyBucket {
  readonly month: string;
  readonly operatingMinor: bigint | null;
  readonly capexMinor: bigint | null;
  readonly debtServiceMinor: bigint | null;
  readonly totalCashMinor: bigint | null;
  readonly fxMissing: boolean;
}

export interface PropertyCostAnnualBucket {
  readonly year: string;
  readonly operatingMinor: bigint | null;
  readonly capexMinor: bigint | null;
  readonly debtServiceMinor: bigint | null;
  readonly totalCashMinor: bigint | null;
  readonly fxMissing: boolean;
}

export interface PropertyUsageCostTotals {
  readonly own: bigint | null;
  readonly rent: bigint | null;
  readonly vacant: bigint | null;
  readonly unassigned: bigint | null;
}

export interface PropertyUsageSummary {
  readonly ownDays: number;
  readonly rentDays: number;
  readonly vacantDays: number;
  readonly gapDays: number;
  readonly operatingByUsage: PropertyUsageCostTotals;
  readonly capexByUsage: PropertyUsageCostTotals;
}

export interface ComputePropertyCostsInput {
  readonly period: Period;
  readonly asOf: Day;
  readonly currency: SupportedCurrency;
  readonly acquiredOn: Day;
  readonly disposedOn: Day | null;
  readonly areaMilliM2: bigint | null;
  readonly profileId?: Id | null;
  readonly profileRevision?: string | null;
  readonly usagePeriods: readonly PropertyUsagePeriodInput[];
  readonly ownershipPeriods: readonly PropertyOwnershipPeriodInput[];
  readonly parts: readonly PropertyCostPartInput[];
  readonly installments: readonly PropertyLoanInstallmentInput[];
  readonly outstandingLoans: readonly PropertyLoanOutstandingInput[];
  readonly allPropertyInstallmentLinkedTxIds?: ReadonlySet<Id>;
  readonly conflictingInstallmentLinkedTxIds?: ReadonlySet<Id>;
  readonly mismatchedInstallmentLinkedTxIds?: ReadonlySet<Id>;
}

export interface ComputePropertyCostsResult {
  readonly requestedPeriod: Period;
  readonly clippedPeriod: Period | null;
  readonly asOf: Day;
  readonly currency: SupportedCurrency;
  readonly costs: PropertyCosts | null;
  readonly nullableCosts: NullablePropertyCosts;
  readonly usageGaps: readonly Period[];
  readonly ownershipGaps: readonly Period[];
  readonly usageSummary: PropertyUsageSummary;
  readonly byCategory: readonly PropertyCostCategoryBreakdown[];
  readonly monthly: readonly PropertyCostMonthlyBucket[];
  readonly annual: readonly PropertyCostAnnualBucket[];
  readonly installmentsTotalMinor: bigint | null;
  readonly loanPrincipalMinor: bigint | null;
  readonly loanInterestMinor: bigint | null;
  readonly loanExtraMinor: bigint | null;
  readonly financingFeesMinor: bigint | null;
  readonly deduplicatedInstallmentTransactions: number;
  readonly complete: boolean;
  readonly missing: readonly string[];
  readonly assumptions: readonly string[];
  readonly sources: readonly CalculationReportSource[];
}

function isoDayToEpochDays(day: Day): number {
  const [y, m, d] = day.split("-").map(Number);
  return Math.floor(Date.UTC(y!, m! - 1, d!) / 86_400_000);
}

function diffCalendarDays(from: Day, to: Day): number {
  return isoDayToEpochDays(to) - isoDayToEpochDays(from);
}

function reduceSignedRatioExact(n: bigint, d: bigint): Ratio {
  if (d <= 0n) {
    throw new ValidationError("Ratio denominator must be strictly positive", {
      code: "INVALID_RATIO",
    });
  }
  if (n === 0n) {
    return { n: 0n, d: 1n };
  }
  const absN = n < 0n ? -n : n;
  const g = gcdBigInt(absN, d);
  return { n: n / g, d: d / g };
}

function addUniqueMissingReason(list: string[], reason: string): void {
  if (!list.includes(reason)) {
    list.push(reason);
  }
}

function validateHalfOpenPeriodsInternal<
  T extends { readonly fromDay: Day; readonly toDay: Day | null },
>(
  periods: readonly T[],
  bounds: { readonly acquiredOn: Day; readonly disposedOn: Day | null },
  label: "usagePeriods" | "ownershipPeriods",
): T[] {
  const acquiredOn = assertIsoDay(bounds.acquiredOn);
  const disposedOn = bounds.disposedOn ? assertIsoDay(bounds.disposedOn) : null;
  const disposedExclusiveEnd =
    disposedOn !== null ? addCalendarDays(disposedOn, 1) : null;

  const seenIds = new Set<string>();
  const normalized: T[] = [];
  for (let i = 0; i < periods.length; i += 1) {
    const raw = periods[i]!;
    const rawId = (raw as { readonly id?: Id }).id;
    if (rawId !== undefined) {
      if (!isUuid(rawId)) {
        throw new ValidationError(`${label}[${i}].id must be a valid UUID`, {
          code: "VALIDATION_ERROR",
        });
      }
      const lowerId = rawId.toLowerCase();
      if (seenIds.has(lowerId)) {
        throw new ValidationError(
          `${label}[${i}].id duplicates another entry in the same request`,
          { code: "DUPLICATE_PERIOD_ID" },
        );
      }
      seenIds.add(lowerId);
    }
    const fromDay = assertIsoDay(raw.fromDay);
    const toDay = raw.toDay !== null ? assertIsoDay(raw.toDay) : null;

    if (toDay !== null && toDay <= fromDay) {
      throw new ValidationError(
        `${label}[${i}] half-open period requires toDay strictly after fromDay`,
        { code: "INVALID_DATE_RANGE" },
      );
    }
    if (fromDay < acquiredOn) {
      throw new ValidationError(
        `${label}[${i}].fromDay (${fromDay}) cannot precede property acquiredOn (${acquiredOn})`,
        { code: "OUTSIDE_OWNERSHIP_WINDOW" },
      );
    }
    if (
      disposedOn !== null &&
      disposedExclusiveEnd !== null &&
      (fromDay > disposedOn || toDay === null || toDay > disposedExclusiveEnd)
    ) {
      throw new ConflictError(
        `${label}[${i}] extends past property disposal date (${disposedOn})`,
        { code: "POST_DISPOSAL_PERIOD" },
      );
    }

    normalized.push({
      ...raw,
      fromDay,
      toDay,
    });
  }

  normalized.sort((a, b) =>
    a.fromDay < b.fromDay ? -1 : a.fromDay > b.fromDay ? 1 : 0,
  );

  for (let i = 1; i < normalized.length; i += 1) {
    const prev = normalized[i - 1]!;
    const curr = normalized[i]!;
    if (prev.toDay === null || curr.fromDay < prev.toDay) {
      throw new ConflictError(
        `${label} contain overlapping periods: [${prev.fromDay}, ${prev.toDay ?? "open"}) and [${curr.fromDay}, ${curr.toDay ?? "open"})`,
        { code: "PERIOD_OVERLAP" },
      );
    }
  }

  return normalized;
}

export function validatePropertyUsagePeriods(
  periods: readonly PropertyUsagePeriodInput[],
  bounds: { readonly acquiredOn: Day; readonly disposedOn: Day | null },
): PropertyUsagePeriodInput[] {
  for (let i = 0; i < periods.length; i += 1) {
    if (!isPropertyUsage(periods[i]?.kind)) {
      throw new ValidationError(
        `usagePeriods[${i}].kind "${String(periods[i]?.kind)}" is invalid`,
        { code: "INVALID_PROPERTY_USAGE" },
      );
    }
  }
  return validateHalfOpenPeriodsInternal(periods, bounds, "usagePeriods");
}

export function validatePropertyOwnershipPeriods(
  periods: readonly PropertyOwnershipPeriodInput[],
  bounds: { readonly acquiredOn: Day; readonly disposedOn: Day | null },
): PropertyOwnershipPeriodInput[] {
  for (let i = 0; i < periods.length; i += 1) {
    const p = periods[i]!;
    if (
      typeof p.shareN !== "bigint" ||
      typeof p.shareD !== "bigint" ||
      p.shareN <= 0n ||
      p.shareD <= 0n ||
      p.shareN > p.shareD ||
      p.shareN >= MAX_NUMERIC_78 ||
      p.shareD >= MAX_NUMERIC_78
    ) {
      throw new ValidationError(
        `ownershipPeriods[${i}] share must satisfy 0 < shareN <= shareD < 10^78`,
        { code: "INVALID_OWNERSHIP_SHARE" },
      );
    }
  }
  return validateHalfOpenPeriodsInternal(periods, bounds, "ownershipPeriods");
}

/**
 * Computes half-open `[from, to)` coverage gaps for a non-overlapping set of
 * half-open periods over `window`.
 */
export function findPeriodCoverageGaps(
  window: Period,
  periods: readonly { readonly fromDay: Day; readonly toDay: Day | null }[],
): Period[] {
  const from = assertIsoDay(window.from);
  const to = assertIsoDay(window.to);
  if (from >= to) {
    return [];
  }

  const sorted = [...periods]
    .map((p) => ({
      fromDay: assertIsoDay(p.fromDay),
      toDay: p.toDay !== null ? assertIsoDay(p.toDay) : null,
    }))
    .sort((a, b) =>
      a.fromDay < b.fromDay ? -1 : a.fromDay > b.fromDay ? 1 : 0,
    );

  const gaps: Period[] = [];
  let cursor: Day = from;

  for (const p of sorted) {
    const pEnd: Day = p.toDay === null || p.toDay > to ? to : p.toDay;
    if (pEnd <= cursor) continue;
    const pStart: Day = p.fromDay < cursor ? cursor : p.fromDay;
    if (pStart > cursor) {
      gaps.push({ from: cursor, to: pStart });
    }
    if (pEnd > cursor) {
      cursor = pEnd;
    }
    if (cursor >= to) break;
  }

  if (cursor < to) {
    gaps.push({ from: cursor, to });
  }
  return gaps;
}

function classifyUsageForDay(
  day: Day,
  sortedUsage: readonly PropertyUsagePeriodInput[],
): Usage | "unassigned" {
  for (const period of sortedUsage) {
    if (day < period.fromDay) {
      return "unassigned";
    }
    if (period.toDay === null || day < period.toDay) {
      return period.kind;
    }
  }
  return "unassigned";
}

function mapPartKindToPropertyCategory(kind: AssetCostKind): PropertyCostCategory {
  switch (kind) {
    case "utilities":
    case "admin_hoa":
    case "insurance":
    case "property_tax":
    case "maintenance":
    case "renovation":
    case "capex":
    case "financing_fee":
    case "other":
      return kind;
    default:
      return "other";
  }
}

interface PropertyPeriodBucketAcc {
  operating: bigint;
  operatingFxMissing: boolean;
  capex: bigint;
  capexFxMissing: boolean;
  debtService: bigint;
  debtServiceFxMissing: boolean;
}

function createEmptyPropertyBucket(): PropertyPeriodBucketAcc {
  return {
    operating: 0n,
    operatingFxMissing: false,
    capex: 0n,
    capexFxMissing: false,
    debtService: 0n,
    debtServiceFxMissing: false,
  };
}

/**
 * Pure exact-bigint calculation of real-estate property costs (§8.3):
 * - `operating`: utilities, admin/HOA, insurance, property tax, maintenance, other
 *   (strictly preserving costs incurred during `vacant` periods; never multiplied by ownership share).
 * - `capex`: renovation & capital expenditure (remains in property history even when
 *   associated renovation projects have `exclude_typical = true`).
 * - `perM2`: `operating` ONLY divided by area in m² (`operating * 1000n / areaMilliM2`),
 *   or `null` when area is missing.
 * - `debtService`: linked loan installments (`totalMinor`) + standalone `financing_fee` parts
 *   (deduplicating any transaction linked both to an installment and `asset_cost_parts`).
 * - `outstanding`: sum of active linked loans' `currentBalanceMinor`.
 * - Any uncovered usage or ownership gap marks `complete = false` with explicit reason.
 */
export function computePropertyCosts(
  input: ComputePropertyCostsInput,
): ComputePropertyCostsResult {
  const currency = normalizeCurrency(input.currency);
  const asOf = assertIsoDay(input.asOf);
  const acquiredOn = assertIsoDay(input.acquiredOn);
  const disposedOn = input.disposedOn ? assertIsoDay(input.disposedOn) : null;

  const reqFrom = assertIsoDay(input.period.from);
  const reqTo = assertIsoDay(input.period.to);
  if (reqFrom >= reqTo) {
    throw new ValidationError("Half-open period requires from strictly before to", {
      code: "INVALID_DATE_RANGE",
    });
  }
  const requestedPeriod: Period = { from: reqFrom, to: reqTo };
  const clippedPeriod = clipOwnershipPeriod(requestedPeriod, acquiredOn, disposedOn);

  const areaMilliM2 =
    input.areaMilliM2 !== null
      ? assertPgBigInt(input.areaMilliM2, "areaMilliM2")
      : null;
  if (areaMilliM2 !== null && areaMilliM2 <= 0n) {
    throw new ValidationError("areaMilliM2 must be strictly positive", {
      code: "INVALID_AREA",
    });
  }

  const missing: string[] = [];
  const sources: CalculationReportSource[] = [];
  const assumptions: string[] = [
    "ownership_clip",
    "operating_only_per_m2",
    "vacant_costs_preserved",
    "ownership_share_not_remultiplied",
    "renovation_preserved_in_capex",
    "deduplication",
    "exact_math",
  ];

  if (input.profileId) {
    sources.push({
      id: `property_profile:${input.profileId}`,
      day: asOf,
      version: input.profileRevision ?? "1",
    });
  }

  const sortedUsage = [...input.usagePeriods]
    .map((p) => ({
      ...p,
      fromDay: assertIsoDay(p.fromDay),
      toDay: p.toDay !== null ? assertIsoDay(p.toDay) : null,
    }))
    .sort((a, b) =>
      a.fromDay < b.fromDay ? -1 : a.fromDay > b.fromDay ? 1 : 0,
    );

  const sortedOwnership = [...input.ownershipPeriods]
    .map((p) => ({
      ...p,
      fromDay: assertIsoDay(p.fromDay),
      toDay: p.toDay !== null ? assertIsoDay(p.toDay) : null,
    }))
    .sort((a, b) =>
      a.fromDay < b.fromDay ? -1 : a.fromDay > b.fromDay ? 1 : 0,
    );

  for (const u of sortedUsage) {
    if (u.id) {
      sources.push({
        id: `property_usage:${u.id}`,
        day: u.fromDay,
        version: u.revision ?? "1",
      });
    }
  }
  for (const o of sortedOwnership) {
    if (o.id) {
      sources.push({
        id: `property_ownership:${o.id}`,
        day: o.fromDay,
        version: o.revision ?? "1",
      });
    }
  }

  if (areaMilliM2 === null) {
    addUniqueMissingReason(missing, "missing_area");
  }

  // Evaluate outstanding debt across active linked loans regardless of period clipping
  let outstandingSum = 0n;
  let outstandingFxMissing = false;
  for (const loan of input.outstandingLoans) {
    sources.push({
      id: `loan:${loan.loanId}`,
      day: asOf,
      version: loan.revision ?? "1",
    });
    if (loan.fxMissing || loan.currentBalanceMinor === null) {
      const srcCcy = normalizeCurrency(loan.sourceCurrency);
      addUniqueMissingReason(missing, `missing_fx_rate:${srcCcy}->${currency}`);
      outstandingFxMissing = true;
    } else {
      outstandingSum = assertPgBigInt(
        outstandingSum +
          assertPgBigInt(loan.currentBalanceMinor, "loan.currentBalanceMinor"),
        "outstandingSum",
      );
    }
  }
  const outstandingMinor: bigint | null = outstandingFxMissing
    ? null
    : outstandingSum;

  if (clippedPeriod === null) {
    addUniqueMissingReason(missing, "period_outside_ownership");
    const zeroPerM2 =
      areaMilliM2 !== null ? reduceSignedRatioExact(0n, areaMilliM2) : null;
    const emptyCategories: PropertyCostCategoryBreakdown[] =
      CANONICAL_PROPERTY_COST_CATEGORIES.map((cat) => ({
        category: cat,
        group:
          cat === "renovation" || cat === "capex"
            ? "capex"
            : cat === "financing_fee" || cat === "loan_installments"
              ? "financing"
              : "operating",
        totalMinor: 0n,
        count: 0,
        fxMissing: false,
      }));
    const nullableCosts: NullablePropertyCosts = {
      operating: 0n,
      capex: 0n,
      perM2: zeroPerM2,
      debtService: 0n,
      outstanding: outstandingMinor,
    };
    const costs: PropertyCosts | null =
      outstandingMinor !== null
        ? {
            operating: 0n,
            capex: 0n,
            perM2: zeroPerM2,
            debtService: 0n,
            outstanding: outstandingMinor,
          }
        : null;
    return {
      requestedPeriod,
      clippedPeriod: null,
      asOf,
      currency,
      costs,
      nullableCosts,
      usageGaps: [],
      ownershipGaps: [],
      usageSummary: {
        ownDays: 0,
        rentDays: 0,
        vacantDays: 0,
        gapDays: 0,
        operatingByUsage: { own: 0n, rent: 0n, vacant: 0n, unassigned: 0n },
        capexByUsage: { own: 0n, rent: 0n, vacant: 0n, unassigned: 0n },
      },
      byCategory: emptyCategories,
      monthly: [],
      annual: [],
      installmentsTotalMinor: 0n,
      loanPrincipalMinor: 0n,
      loanInterestMinor: 0n,
      loanExtraMinor: 0n,
      financingFeesMinor: 0n,
      deduplicatedInstallmentTransactions: 0,
      complete: false,
      missing,
      assumptions,
      sources,
    };
  }

  const { from: clippedFrom, to: clippedTo } = clippedPeriod;

  // Coverage gaps for usage & ownership over clipped period
  const usageGaps = findPeriodCoverageGaps(clippedPeriod, sortedUsage);
  const ownershipGaps = findPeriodCoverageGaps(clippedPeriod, sortedOwnership);
  if (usageGaps.length > 0) {
    addUniqueMissingReason(missing, "usage_gap");
  }
  if (ownershipGaps.length > 0) {
    addUniqueMissingReason(missing, "ownership_gap");
  }

  // Day counts by usage kind inside clipped period
  let ownDays = 0;
  let rentDays = 0;
  let vacantDays = 0;
  let gapDays = 0;
  for (const g of usageGaps) {
    gapDays += diffCalendarDays(g.from, g.to);
  }
  for (const u of sortedUsage) {
    const start = u.fromDay > clippedFrom ? u.fromDay : clippedFrom;
    const end =
      u.toDay === null || u.toDay > clippedTo ? clippedTo : u.toDay;
    if (end <= start) continue;
    const days = diffCalendarDays(start, end);
    if (u.kind === "own") ownDays += days;
    else if (u.kind === "rent") rentDays += days;
    else vacantDays += days;
  }

  // Deduplicate loan installment transactions
  const installmentLinkedTxIds = new Set<Id>(
    input.allPropertyInstallmentLinkedTxIds ?? [],
  );
  const mismatchedInstallmentLinkedTxIds = new Set<Id>(
    input.mismatchedInstallmentLinkedTxIds ?? [],
  );
  const periodInstallments: PropertyLoanInstallmentInput[] = [];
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
        addUniqueMissingReason(
          missing,
          `installment_amount_mismatch:${inst.linkedTransactionId}`,
        );
      }
    }
  }

  const periodParts: PropertyCostPartInput[] = [];
  const deduplicatedTxIds = new Set<Id>();
  const conflictingInstallmentLinkedTxIds =
    input.conflictingInstallmentLinkedTxIds ?? new Set<Id>();

  for (const part of input.parts) {
    const day = assertIsoDay(part.day);
    if (day < clippedFrom || day >= clippedTo) continue;
    if (installmentLinkedTxIds.has(part.transactionId)) {
      deduplicatedTxIds.add(part.transactionId);
      if (mismatchedInstallmentLinkedTxIds.has(part.transactionId)) {
        addUniqueMissingReason(
          missing,
          `installment_amount_mismatch:${part.transactionId}`,
        );
      }
      continue;
    }
    if (conflictingInstallmentLinkedTxIds.has(part.transactionId)) {
      addUniqueMissingReason(
        missing,
        `conflicting_installment_link:${part.transactionId}`,
      );
      continue;
    }
    periodParts.push(part);
  }

  const categoryAcc = new Map<
    PropertyCostCategory,
    { total: bigint; count: number; fxMissing: boolean }
  >();
  for (const cat of CANONICAL_PROPERTY_COST_CATEGORIES) {
    categoryAcc.set(cat, { total: 0n, count: 0, fxMissing: false });
  }

  const monthlyMap = new Map<string, PropertyPeriodBucketAcc>();
  const annualMap = new Map<string, PropertyPeriodBucketAcc>();
  const getMonthly = (day: Day): PropertyPeriodBucketAcc => {
    const key = day.slice(0, 7);
    let bucket = monthlyMap.get(key);
    if (!bucket) {
      bucket = createEmptyPropertyBucket();
      monthlyMap.set(key, bucket);
    }
    return bucket;
  };
  const getAnnual = (day: Day): PropertyPeriodBucketAcc => {
    const key = day.slice(0, 4);
    let bucket = annualMap.get(key);
    if (!bucket) {
      bucket = createEmptyPropertyBucket();
      annualMap.set(key, bucket);
    }
    return bucket;
  };

  let operatingSum = 0n;
  let operatingFxMissing = false;
  let capexSum = 0n;
  let capexFxMissing = false;
  let financingFeesSum = 0n;
  let financingFeesFxMissing = false;

  const opByUsage: Record<Usage | "unassigned", { sum: bigint; fxMissing: boolean }> = {
    own: { sum: 0n, fxMissing: false },
    rent: { sum: 0n, fxMissing: false },
    vacant: { sum: 0n, fxMissing: false },
    unassigned: { sum: 0n, fxMissing: false },
  };
  const capexByUsage: Record<Usage | "unassigned", { sum: bigint; fxMissing: boolean }> = {
    own: { sum: 0n, fxMissing: false },
    rent: { sum: 0n, fxMissing: false },
    vacant: { sum: 0n, fxMissing: false },
    unassigned: { sum: 0n, fxMissing: false },
  };

  for (const part of periodParts) {
    const cat = mapPartKindToPropertyCategory(part.kind);
    let catEntry = categoryAcc.get(cat);
    if (!catEntry) {
      catEntry = { total: 0n, count: 0, fxMissing: false };
      categoryAcc.set(cat, catEntry);
    }
    catEntry.count += 1;

    const mBucket = getMonthly(part.day);
    const yBucket = getAnnual(part.day);
    const usageSlot = classifyUsageForDay(part.day, sortedUsage);

    sources.push({
      id: `asset_cost_part:${part.id}`,
      day: part.day,
      version: part.revision ?? "1",
    });

    if (part.fxMissing || part.minor === null) {
      const srcCcy = normalizeCurrency(part.sourceCurrency);
      addUniqueMissingReason(missing, `missing_fx_rate:${srcCcy}->${currency}`);
      catEntry.fxMissing = true;
      if (cat === "financing_fee") {
        financingFeesFxMissing = true;
        mBucket.debtServiceFxMissing = true;
        yBucket.debtServiceFxMissing = true;
      } else if (PROPERTY_CAPEX_KIND_SET.has(cat)) {
        capexFxMissing = true;
        capexByUsage[usageSlot].fxMissing = true;
        mBucket.capexFxMissing = true;
        yBucket.capexFxMissing = true;
      } else {
        operatingFxMissing = true;
        opByUsage[usageSlot].fxMissing = true;
        mBucket.operatingFxMissing = true;
        yBucket.operatingFxMissing = true;
      }
      continue;
    }

    const partMinor = assertPgBigInt(part.minor, "part.minor");
    catEntry.total = assertPgBigInt(catEntry.total + partMinor, "category total");

    if (cat === "financing_fee") {
      financingFeesSum = assertPgBigInt(
        financingFeesSum + partMinor,
        "financingFeesSum",
      );
      mBucket.debtService = assertPgBigInt(
        mBucket.debtService + partMinor,
        "monthly debtService",
      );
      yBucket.debtService = assertPgBigInt(
        yBucket.debtService + partMinor,
        "annual debtService",
      );
    } else if (PROPERTY_CAPEX_KIND_SET.has(cat)) {
      capexSum = assertPgBigInt(capexSum + partMinor, "capexSum");
      capexByUsage[usageSlot].sum = assertPgBigInt(
        capexByUsage[usageSlot].sum + partMinor,
        "capexByUsage",
      );
      mBucket.capex = assertPgBigInt(mBucket.capex + partMinor, "monthly capex");
      yBucket.capex = assertPgBigInt(yBucket.capex + partMinor, "annual capex");
    } else {
      operatingSum = assertPgBigInt(operatingSum + partMinor, "operatingSum");
      opByUsage[usageSlot].sum = assertPgBigInt(
        opByUsage[usageSlot].sum + partMinor,
        "opByUsage",
      );
      mBucket.operating = assertPgBigInt(
        mBucket.operating + partMinor,
        "monthly operating",
      );
      yBucket.operating = assertPgBigInt(
        yBucket.operating + partMinor,
        "annual operating",
      );
    }
  }

  let installmentsTotalSum = 0n;
  let loanPrincipalSum = 0n;
  let loanInterestSum = 0n;
  let loanExtraSum = 0n;
  let installmentsFxMissing = false;

  const instCat = categoryAcc.get("loan_installments")!;
  for (const inst of periodInstallments) {
    instCat.count += 1;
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
      inst.principalMinor === null ||
      inst.interestMinor === null ||
      inst.extraMinor === null
    ) {
      const srcCcy = normalizeCurrency(inst.sourceCurrency);
      addUniqueMissingReason(missing, `missing_fx_rate:${srcCcy}->${currency}`);
      instCat.fxMissing = true;
      installmentsFxMissing = true;
      mBucket.debtServiceFxMissing = true;
      yBucket.debtServiceFxMissing = true;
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

    instCat.total = assertPgBigInt(instCat.total + total, "loan_installments total");
    installmentsTotalSum = assertPgBigInt(
      installmentsTotalSum + total,
      "installmentsTotalSum",
    );
    loanPrincipalSum = assertPgBigInt(loanPrincipalSum + principal, "loanPrincipalSum");
    loanInterestSum = assertPgBigInt(loanInterestSum + interest, "loanInterestSum");
    loanExtraSum = assertPgBigInt(loanExtraSum + extra, "loanExtraSum");

    mBucket.debtService = assertPgBigInt(
      mBucket.debtService + total,
      "monthly debtService",
    );
    yBucket.debtService = assertPgBigInt(
      yBucket.debtService + total,
      "annual debtService",
    );
  }

  const operatingMinor: bigint | null = operatingFxMissing ? null : operatingSum;
  const capexMinor: bigint | null = capexFxMissing ? null : capexSum;
  const installmentsTotalMinor: bigint | null = installmentsFxMissing
    ? null
    : installmentsTotalSum;
  const loanPrincipalMinor: bigint | null = installmentsFxMissing
    ? null
    : loanPrincipalSum;
  const loanInterestMinor: bigint | null = installmentsFxMissing
    ? null
    : loanInterestSum;
  const loanExtraMinor: bigint | null = installmentsFxMissing ? null : loanExtraSum;
  const financingFeesMinor: bigint | null = financingFeesFxMissing
    ? null
    : financingFeesSum;

  const debtServiceMinor: bigint | null =
    installmentsTotalMinor !== null && financingFeesMinor !== null
      ? assertPgBigInt(
          installmentsTotalMinor + financingFeesMinor,
          "debtServiceMinor",
        )
      : null;

  // perM2 = operating ONLY divided by area in m² (areaMilliM2 / 1000)
  const perM2: Ratio | null =
    operatingMinor !== null && areaMilliM2 !== null
      ? reduceSignedRatioExact(operatingMinor * 1000n, areaMilliM2)
      : null;

  const byCategory: PropertyCostCategoryBreakdown[] = [];
  for (const cat of PROPERTY_COST_CATEGORIES) {
    const entry = categoryAcc.get(cat);
    if (!entry) continue;
    if (cat === "other" && entry.count === 0) continue;
    byCategory.push({
      category: cat,
      group:
        cat === "renovation" || cat === "capex"
          ? "capex"
          : cat === "financing_fee" || cat === "loan_installments"
            ? "financing"
            : "operating",
      totalMinor: entry.fxMissing ? null : entry.total,
      count: entry.count,
      fxMissing: entry.fxMissing,
    });
  }

  const mapBucket = (b: PropertyPeriodBucketAcc) => {
    const op = b.operatingFxMissing ? null : b.operating;
    const cx = b.capexFxMissing ? null : b.capex;
    const ds = b.debtServiceFxMissing ? null : b.debtService;
    const totalCash =
      op !== null && cx !== null && ds !== null
        ? assertPgBigInt(op + cx + ds, "bucket totalCash")
        : null;
    return {
      operatingMinor: op,
      capexMinor: cx,
      debtServiceMinor: ds,
      totalCashMinor: totalCash,
      fxMissing:
        b.operatingFxMissing || b.capexFxMissing || b.debtServiceFxMissing,
    };
  };

  const monthly: PropertyCostMonthlyBucket[] = [...monthlyMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([month, b]) => ({ month, ...mapBucket(b) }));

  const annual: PropertyCostAnnualBucket[] = [...annualMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([year, b]) => ({ year, ...mapBucket(b) }));

  const nullableCosts: NullablePropertyCosts = {
    operating: operatingMinor,
    capex: capexMinor,
    perM2,
    debtService: debtServiceMinor,
    outstanding: outstandingMinor,
  };

  const costs: PropertyCosts | null =
    operatingMinor !== null &&
    capexMinor !== null &&
    debtServiceMinor !== null &&
    outstandingMinor !== null
      ? {
          operating: operatingMinor,
          capex: capexMinor,
          perM2,
          debtService: debtServiceMinor,
          outstanding: outstandingMinor,
        }
      : null;

  const complete = missing.length === 0 && costs !== null && perM2 !== null;

  return {
    requestedPeriod,
    clippedPeriod,
    asOf,
    currency,
    costs,
    nullableCosts,
    usageGaps,
    ownershipGaps,
    usageSummary: {
      ownDays,
      rentDays,
      vacantDays,
      gapDays,
      operatingByUsage: {
        own: opByUsage.own.fxMissing ? null : opByUsage.own.sum,
        rent: opByUsage.rent.fxMissing ? null : opByUsage.rent.sum,
        vacant: opByUsage.vacant.fxMissing ? null : opByUsage.vacant.sum,
        unassigned: opByUsage.unassigned.fxMissing ? null : opByUsage.unassigned.sum,
      },
      capexByUsage: {
        own: capexByUsage.own.fxMissing ? null : capexByUsage.own.sum,
        rent: capexByUsage.rent.fxMissing ? null : capexByUsage.rent.sum,
        vacant: capexByUsage.vacant.fxMissing ? null : capexByUsage.vacant.sum,
        unassigned: capexByUsage.unassigned.fxMissing
          ? null
          : capexByUsage.unassigned.sum,
      },
    },
    byCategory,
    monthly,
    annual,
    installmentsTotalMinor,
    loanPrincipalMinor,
    loanInterestMinor,
    loanExtraMinor,
    financingFeesMinor,
    deduplicatedInstallmentTransactions: deduplicatedTxIds.size,
    complete,
    missing,
    assumptions,
    sources,
  };
}
