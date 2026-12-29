import {
  allocateLargestRemainder,
  assertIsoDay,
  assertPgBigInt,
  type CalculationReport,
  type CalculationReportSource,
  type Day,
  type RentalRevenue,
  type RentalTax,
  type RentalTaxCalculatorPlugin,
  type RentalTaxOptions,
  roundRatio,
  ValidationError,
} from "@tresorium/core";

export interface PlRentalTaxLegalSource {
  readonly title: string;
  readonly url: string;
  readonly updatedOn: Day;
}

export interface PlRentalTaxRule {
  readonly version: string;
  readonly verified: boolean;
  readonly effectiveFromYear: number;
  readonly effectiveToYear: number | null;
  readonly standardThresholdMinor: bigint;
  readonly jointThresholdMinor: bigint;
  readonly baseRateBps: bigint;
  readonly excessRateBps: bigint;
  readonly relatedExcessRateBps: bigint;
  readonly relatedExcessApplies: boolean;
  readonly legalSources: readonly PlRentalTaxLegalSource[];
}

export const PL_RENTAL_TAX_ALLOCATION_METHOD =
  "proportional_to_qualified_revenue_largest_remainder" as const;

export const PL_RENTAL_TAX_LEGAL_SOURCES: readonly PlRentalTaxLegalSource[] =
  Object.freeze([
    {
      title: "Ministerstwo Finansów — Dochody z najmu (ryczałt ewidencjonowany)",
      url: "https://www.podatki.gov.pl/podatki-osobiste/pit/informacje-podstawowe/co-jest-opodatkowane/dochody-z-najmu/",
      updatedOn: "2026-12-04",
    },
    {
      title:
        "Ustawa z dnia 5 listopada 2026 r. o zmianie ustawy o zryczałtowanym podatku dochodowym (Dz.U. 2026 poz. 1585)",
      url: "https://eli.gov.pl/api/acts/DU/2026/1585",
      updatedOn: "2026-11-30",
    },
  ]);

const PL_RENTAL_TAX_RULE_2023_2026: PlRentalTaxRule = Object.freeze({
  version: "pl-rental-ryczalt-2026.1",
  verified: true,
  effectiveFromYear: 2023,
  effectiveToYear: 2026,
  standardThresholdMinor: 10_000_000n,
  jointThresholdMinor: 20_000_000n,
  baseRateBps: 850n,
  excessRateBps: 1250n,
  relatedExcessRateBps: 1250n,
  relatedExcessApplies: false,
  legalSources: Object.freeze([PL_RENTAL_TAX_LEGAL_SOURCES[0]!]),
});

const PL_RENTAL_TAX_RULE_2027: PlRentalTaxRule = Object.freeze({
  version: "pl-rental-ryczalt-2027.1",
  verified: true,
  effectiveFromYear: 2027,
  effectiveToYear: 2027,
  standardThresholdMinor: 10_000_000n,
  jointThresholdMinor: 20_000_000n,
  baseRateBps: 850n,
  excessRateBps: 1250n,
  relatedExcessRateBps: 1500n,
  relatedExcessApplies: true,
  legalSources: PL_RENTAL_TAX_LEGAL_SOURCES,
});

export function assertValidRentalTaxYear(year: number): number {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new ValidationError(
      `Invalid Polish rental tax year: ${String(year)} (expected integer 2000..2100)`,
      { code: "INVALID_TAX_YEAR", details: { year } },
    );
  }
  return year;
}

/**
 * Resolves the versioned Polish ryczałt najmu rule definition for `year`.
 * - 2023..2026: 8.5% up to 100k PLN (200k under confirmed spousal election), 12.5% above.
 * - 2027: 8.5% up to 100k/200k PLN, 12.5% unrelated excess, 15% related-party excess (Dz.U. 2026 poz. 1585).
 * - Other years: marked `verified: false` so callers never silently treat unverified years as statutory.
 */
export function getPlRentalTaxRule(year: number): PlRentalTaxRule {
  assertValidRentalTaxYear(year);
  if (year >= 2023 && year <= 2026) {
    return PL_RENTAL_TAX_RULE_2023_2026;
  }
  if (year === 2027) {
    return PL_RENTAL_TAX_RULE_2027;
  }
  return Object.freeze({
    version: `pl-rental-ryczalt-unverified.${year}`,
    verified: false,
    effectiveFromYear: year,
    effectiveToYear: year,
    standardThresholdMinor: 10_000_000n,
    jointThresholdMinor: 20_000_000n,
    baseRateBps: 850n,
    excessRateBps: 1250n,
    relatedExcessRateBps: year >= 2027 ? 1500n : 1250n,
    relatedExcessApplies: year >= 2027,
    legalSources: PL_RENTAL_TAX_LEGAL_SOURCES,
  });
}

const RESERVED_PROPERTY_REF_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function compareStableRef(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Pure Polish private rental flat-rate tax (ryczałt od przychodów ewidencjonowanych)
 * calculator for a single taxpayer and calendar year.
 *
 * Statutory invariants:
 * - Single annual threshold per taxpayer across all qualifying properties (100,000 PLN,
 *   or 200,000 PLN ONLY when `jointElection === true` after statutory spousal confirmation).
 * - Cash basis: includes only rows with `day` inside `[YYYY-01-01, YYYY-12-31]`.
 * - Rates: 850 bp (8.5%) up to threshold; 1250 bp (12.5%) on excess; from 2027 (Dz.U. 2026 poz. 1585),
 *   1500 bp (15%) on related-party excess.
 * - Mixed related + unrelated profile exceeding threshold in 2027+ requires an explicitly verified
 *   excess split (`verifiedRelatedExcessMinor` or unambiguous chronological `verifiedMixedExcessSplit`).
 * - Deterministic per-property allocation using `allocateLargestRemainder` ordered by stable `propertyRef`.
 */
export function rentalTax(
  year: number,
  rows: readonly RentalRevenue[],
  jointElection: boolean,
  options: RentalTaxOptions = {},
): CalculationReport<RentalTax> {
  const validYear = assertValidRentalTaxYear(year);
  const rule = getPlRentalTaxRule(validYear);
  const fromDay = `${String(validYear).padStart(4, "0")}-01-01` as Day;
  const endInclusive = `${String(validYear).padStart(4, "0")}-12-31` as Day;
  const toDay = `${String(validYear + 1).padStart(4, "0")}-01-01` as Day;
  const asOf = options.asOf ? assertIsoDay(options.asOf) : endInclusive;

  const missingSet = new Set<string>(options.extraMissing ?? []);
  const sources: CalculationReportSource[] = [
    {
      id: `pl_rental_tax_rule:${rule.version}`,
      day: rule.legalSources[0]?.updatedOn ?? fromDay,
      version: rule.version,
    },
    ...(options.extraSources ?? []),
  ];

  const assumptions: string[] = [
    "taxpayer_year_single_threshold",
    "cash_basis_received_revenue_only",
    "excludes_deposits_and_confirmed_pass_through",
    "renovation_and_loan_unchanged_tax_base",
    "allocation_proportional_to_qualified_revenue_largest_remainder",
    jointElection
      ? "confirmed_spousal_joint_election_200k"
      : "standard_individual_threshold_100k",
  ];
  if (rule.relatedExcessApplies) {
    assumptions.push("related_party_excess_rate_15pct_from_2027");
  }

  // Validate and filter rows strictly to target calendar year [YYYY-01-01, YYYY-12-31]
  const qualifyingRows: Array<{
    readonly propertyRef: string;
    readonly day: Day;
    readonly minor: bigint;
    readonly related: boolean;
  }> = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const ref = typeof row.propertyRef === "string" ? row.propertyRef.trim() : "";
    if (
      ref.length === 0 ||
      ref.length > 120 ||
      RESERVED_PROPERTY_REF_KEYS.has(ref)
    ) {
      throw new ValidationError(
        `RentalRevenue[${i}].propertyRef must be a valid non-empty string up to 120 characters and cannot be a reserved object key`,
        { code: "INVALID_PROPERTY_REF" },
      );
    }
    const day = assertIsoDay(row.day);
    const amount = assertPgBigInt(row.minor, `RentalRevenue[${i}].minor`);
    if (amount < 0n) {
      throw new ValidationError(
        `RentalRevenue[${i}].minor must be non-negative`,
        { code: "INVALID_AMOUNT" },
      );
    }
    if (day < fromDay || day > endInclusive) {
      continue;
    }
    qualifyingRows.push({
      propertyRef: ref,
      day,
      minor: amount,
      related: Boolean(row.related),
    });
  }

  if (!rule.verified) {
    missingSet.add(`unverified_tax_year_rules:${validYear}`);
    const missing = [...missingSet].sort();
    return {
      value: null,
      period: { from: fromDay, to: toDay },
      currency: "PLN",
      complete: false,
      missing,
      sources,
      asOf,
      version: rule.version,
      assumptions,
    };
  }

  let totalRevenue = 0n;
  let relatedRevenue = 0n;
  let unrelatedRevenue = 0n;
  const revenueByProperty = new Map<string, bigint>();

  for (const row of qualifyingRows) {
    totalRevenue = assertPgBigInt(totalRevenue + row.minor, "totalRevenue");
    if (row.related) {
      relatedRevenue = assertPgBigInt(
        relatedRevenue + row.minor,
        "relatedRevenue",
      );
    } else {
      unrelatedRevenue = assertPgBigInt(
        unrelatedRevenue + row.minor,
        "unrelatedRevenue",
      );
    }
    revenueByProperty.set(
      row.propertyRef,
      assertPgBigInt(
        (revenueByProperty.get(row.propertyRef) ?? 0n) + row.minor,
        "propertyRevenue",
      ),
    );
  }

  const threshold = jointElection
    ? rule.jointThresholdMinor
    : rule.standardThresholdMinor;
  const basePart = totalRevenue > threshold ? threshold : totalRevenue;
  const excess = totalRevenue > threshold ? totalRevenue - threshold : 0n;

  let relatedExcess = 0n;
  let unrelatedExcess = 0n;

  if (excess > 0n) {
    if (!rule.relatedExcessApplies) {
      unrelatedExcess = excess;
    } else if (relatedRevenue === 0n) {
      unrelatedExcess = excess;
    } else if (unrelatedRevenue === 0n) {
      relatedExcess = excess;
    } else {
      // Mixed related + unrelated profile exceeding threshold in 2027+
      if (options.verifiedRelatedExcessMinor !== undefined) {
        const verifiedRel = assertPgBigInt(
          options.verifiedRelatedExcessMinor,
          "verifiedRelatedExcessMinor",
        );
        if (
          verifiedRel < 0n ||
          verifiedRel > excess ||
          verifiedRel > relatedRevenue ||
          excess - verifiedRel > unrelatedRevenue
        ) {
          throw new ValidationError(
            "verifiedRelatedExcessMinor must lie within feasible [0, excess] bounds for related and unrelated revenue",
            {
              code: "INVALID_MIXED_EXCESS_SPLIT",
              details: {
                verifiedRelatedExcessMinor: verifiedRel.toString(10),
                excess: excess.toString(10),
                relatedRevenue: relatedRevenue.toString(10),
                unrelatedRevenue: unrelatedRevenue.toString(10),
              },
            },
          );
        }
        relatedExcess = verifiedRel;
        unrelatedExcess = excess - verifiedRel;
      } else if (options.verifiedMixedExcessSplit === true) {
        // Group strictly by calendar day so same-day mixed straddles are detected as ambiguous
        const byDay = new Map<
          Day,
          { related: bigint; unrelated: bigint }
        >();
        for (const row of qualifyingRows) {
          if (row.minor === 0n) continue;
          const bucket = byDay.get(row.day) ?? { related: 0n, unrelated: 0n };
          if (row.related) bucket.related += row.minor;
          else bucket.unrelated += row.minor;
          byDay.set(row.day, bucket);
        }

        let running = 0n;
        let ambiguousStraddle = false;
        for (const day of [...byDay.keys()].sort(compareStableRef)) {
          const bucket = byDay.get(day)!;
          const dayTotal = bucket.related + bucket.unrelated;
          const nextRunning = running + dayTotal;
          if (nextRunning <= threshold) {
            running = nextRunning;
            continue;
          }
          if (running >= threshold) {
            relatedExcess += bucket.related;
            unrelatedExcess += bucket.unrelated;
            running = nextRunning;
            continue;
          }
          // This day straddles the threshold
          if (bucket.related > 0n && bucket.unrelated > 0n) {
            ambiguousStraddle = true;
            break;
          }
          const dayExcess = nextRunning - threshold;
          if (bucket.related > 0n) {
            relatedExcess += dayExcess;
          } else {
            unrelatedExcess += dayExcess;
          }
          running = nextRunning;
        }

        if (ambiguousStraddle) {
          missingSet.add("unverified_mixed_related_excess_split");
          const missing = [...missingSet].sort();
          return {
            value: null,
            period: { from: fromDay, to: toDay },
            currency: "PLN",
            complete: false,
            missing,
            sources,
            asOf,
            version: rule.version,
            assumptions,
          };
        }
      } else {
        missingSet.add("unverified_mixed_related_excess_split");
        const missing = [...missingSet].sort();
        return {
          value: null,
          period: { from: fromDay, to: toDay },
          currency: "PLN",
          complete: false,
          missing,
          sources,
          asOf,
          version: rule.version,
          assumptions,
        };
      }
    }
  }

  const taxNumerator =
    basePart * rule.baseRateBps +
    unrelatedExcess * rule.excessRateBps +
    relatedExcess * rule.relatedExcessRateBps;
  const tax = assertPgBigInt(roundRatio(taxNumerator, 10_000n), "rentalTax");

  const sortedRefs = [...revenueByProperty.keys()].sort(compareStableRef);
  const byProperty: Record<string, bigint> = {};
  if (sortedRefs.length > 0) {
    if (tax === 0n || totalRevenue === 0n) {
      for (const ref of sortedRefs) {
        Object.defineProperty(byProperty, ref, {
          value: 0n,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    } else {
      const revenues = sortedRefs.map((ref) => revenueByProperty.get(ref)!);
      const allocated = allocateLargestRemainder(tax, revenues);
      for (let i = 0; i < sortedRefs.length; i += 1) {
        Object.defineProperty(byProperty, sortedRefs[i]!, {
          value: allocated[i]!,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }

  const missing = [...missingSet].sort();
  return {
    value: {
      tax,
      byProperty,
    },
    period: { from: fromDay, to: toDay },
    currency: "PLN",
    complete: missing.length === 0,
    missing,
    sources,
    asOf,
    version: rule.version,
    assumptions,
  };
}

export const plRentalTaxCalculator: RentalTaxCalculatorPlugin = Object.freeze({
  id: "pl-rental-tax-ryczalt",
  version: PL_RENTAL_TAX_RULE_2027.version,
  calculate: rentalTax,
});
