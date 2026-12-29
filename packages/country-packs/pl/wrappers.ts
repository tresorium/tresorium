import {
  assertPgBigInt,
  type ContributionParty,
  type ContributionYear,
  type Currency,
  type Day,
  type EmploymentProfile,
  isContributionParty,
  isEmploymentProfile,
  isRetirementWrapperKind,
  type LimitBasis,
  type LimitResult,
  type LimitRuleKind,
  type LimitSourceMetadata,
  type Money,
  normalizeCurrency,
  type PaidBreakdown,
  type PayrollPeriodEntry,
  type PeriodLimitDetail,
  RETIREMENT_WRAPPER_KINDS,
  type RetirementWrapperKind,
  roundRatio,
  ValidationError,
  type Wrapper,
  type WrapperLimitOverride,
} from "@tresorium/core";
import rawLimitsConfig from "./limits.json" with { type: "json" };

export interface PpkRatesConfig {
  readonly employeeBasicBps: number;
  readonly employeeReducedFloorBps: number;
  readonly employeeMaxBps: number;
  readonly employerBasicBps: number;
  readonly employerMaxBps: number;
  readonly totalMaxBps: number;
}

export interface PlRetirementLimitRule {
  readonly year: number;
  readonly kind: RetirementWrapperKind;
  readonly employment: EmploymentProfile | "all";
  readonly ruleKind: LimitRuleKind;
  readonly basis: LimitBasis;
  readonly currency: Currency;
  readonly allowedMinor: bigint | null;
  readonly ppkRates?: PpkRatesConfig;
  readonly source: string;
  readonly sourceUrl: string;
  readonly effectiveFrom: Day;
  readonly version: string;
}

export interface PlLimitsConfig {
  readonly country: "PL";
  readonly currency: Currency;
  readonly policy: string;
  readonly rules: readonly PlRetirementLimitRule[];
}

interface RawLimitRuleJson {
  readonly year: number;
  readonly kind: RetirementWrapperKind;
  readonly employment: EmploymentProfile | "all";
  readonly ruleKind: LimitRuleKind;
  readonly basis: LimitBasis;
  readonly currency: string;
  readonly allowedMinor: string | null;
  readonly ppkRates?: PpkRatesConfig;
  readonly source: string;
  readonly sourceUrl: string;
  readonly effectiveFrom: string;
  readonly version: string;
}

export const PL_RETIREMENT_LIMITS_CONFIG: PlLimitsConfig = Object.freeze({
  country: "PL",
  currency: normalizeCurrency(rawLimitsConfig.currency),
  policy: rawLimitsConfig.policy,
  rules: Object.freeze(
    (rawLimitsConfig.rules as readonly RawLimitRuleJson[]).map((r) =>
      Object.freeze({
        year: r.year,
        kind: r.kind,
        employment: r.employment,
        ruleKind: r.ruleKind,
        basis: r.basis,
        currency: normalizeCurrency(r.currency),
        allowedMinor: r.allowedMinor !== null ? BigInt(r.allowedMinor) : null,
        ...(r.ppkRates ? { ppkRates: Object.freeze({ ...r.ppkRates }) } : {}),
        source: r.source,
        sourceUrl: r.sourceUrl,
        effectiveFrom: r.effectiveFrom,
        version: r.version,
      }),
    ),
  ),
});

export const AVAILABLE_PL_LIMIT_YEARS: readonly number[] = Object.freeze(
  [...new Set(PL_RETIREMENT_LIMITS_CONFIG.rules.map((r) => r.year))].sort(
    (a, b) => a - b,
  ),
);

function isPaidBreakdown(value: Money | PaidBreakdown): value is PaidBreakdown {
  return typeof value === "object" && value !== null && "total" in value;
}

function assertValidYear(year: number): number {
  if (!Number.isInteger(year) || year < 1999 || year > 2100) {
    throw new ValidationError(`Invalid retirement limit year: ${String(year)}`, {
      code: "INVALID_YEAR",
    });
  }
  return year;
}

function assertValidBps(bps: number, label: string): number {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10000) {
    throw new ValidationError(
      `Invalid ${label}: expected integer basis points between 0 and 10000`,
      { code: "INVALID_RATE_BPS" },
    );
  }
  return bps;
}

function assertNonNegativeMinor(value: bigint, context: string): bigint {
  if (typeof value !== "bigint") {
    throw new TypeError(`${context} must be bigint`);
  }
  if (value < 0n) {
    throw new ValidationError(`${context} cannot be negative`, {
      code: "NEGATIVE_AMOUNT",
    });
  }
  return assertPgBigInt(value, context);
}

/**
 * Looks up an explicit statutory limit rule for the exact `(year, kind, employment)`.
 * NEVER falls back to or copies rates from earlier years.
 */
export function findPlLimitRule(
  year: number,
  kind: RetirementWrapperKind,
  employment: EmploymentProfile,
): PlRetirementLimitRule | null {
  assertValidYear(year);
  if (!isRetirementWrapperKind(kind)) {
    throw new ValidationError(`Unsupported wrapper kind: ${String(kind)}`, {
      code: "INVALID_WRAPPER_KIND",
    });
  }
  if (!isEmploymentProfile(employment)) {
    throw new ValidationError(
      `Unsupported employment profile: ${String(employment)}`,
      { code: "INVALID_EMPLOYMENT_PROFILE" },
    );
  }

  const exact = PL_RETIREMENT_LIMITS_CONFIG.rules.find(
    (r) => r.year === year && r.kind === kind && r.employment === employment,
  );
  if (exact) return exact;

  return (
    PL_RETIREMENT_LIMITS_CONFIG.rules.find(
      (r) => r.year === year && r.kind === kind && r.employment === "all",
    ) ?? null
  );
}

function resolveEffectiveRule(
  year: number,
  kind: RetirementWrapperKind,
  employment: EmploymentProfile,
  override?: WrapperLimitOverride | null,
): PlRetirementLimitRule | null {
  const base = findPlLimitRule(year, kind, employment);
  if (!override) return base;

  const hasExplicitLimit =
    override.allowedMinor !== undefined ||
    override.employeeRateBps !== undefined ||
    override.employerRateBps !== undefined;

  if (!base && !hasExplicitLimit) {
    return null;
  }

  const ruleKind: LimitRuleKind =
    override.ruleKind ??
    base?.ruleKind ??
    (kind === "ppk" ? "payroll_percent" : "fixed_amount");
  const basis: LimitBasis =
    override.basis ??
    base?.basis ??
    (ruleKind === "payroll_percent" ? "gross_payroll" : "projected_avg_wage");
  const currency = normalizeCurrency(
    override.currency ?? base?.currency ?? PL_RETIREMENT_LIMITS_CONFIG.currency,
  );

  const basePpk = base?.ppkRates ?? {
    employeeBasicBps: 200,
    employeeReducedFloorBps: 50,
    employeeMaxBps: 400,
    employerBasicBps: 150,
    employerMaxBps: 400,
    totalMaxBps: 800,
  };

  const employeeMaxBps =
    override.employeeRateBps !== undefined && override.employeeRateBps !== null
      ? assertValidBps(override.employeeRateBps, "employeeRateBps")
      : basePpk.employeeMaxBps;
  const employerMaxBps =
    override.employerRateBps !== undefined && override.employerRateBps !== null
      ? assertValidBps(override.employerRateBps, "employerRateBps")
      : basePpk.employerMaxBps;
  const totalMaxBps =
    override.maxTotalRateBps !== undefined && override.maxTotalRateBps !== null
      ? assertValidBps(override.maxTotalRateBps, "maxTotalRateBps")
      : employeeMaxBps + employerMaxBps;

  const allowedMinor =
    override.allowedMinor !== undefined
      ? override.allowedMinor === null
        ? null
        : assertNonNegativeMinor(override.allowedMinor, "limitsOverride.allowedMinor")
      : (base?.allowedMinor ?? null);

  return {
    year,
    kind,
    employment: base?.employment ?? (kind === "ikze" ? employment : "all"),
    ruleKind,
    basis,
    currency,
    allowedMinor,
    ...(ruleKind === "payroll_percent"
      ? {
          ppkRates: {
            ...basePpk,
            employeeMaxBps,
            employerMaxBps,
            totalMaxBps,
          },
        }
      : {}),
    source: override.source ?? base?.source ?? "Override",
    sourceUrl: override.sourceUrl ?? base?.sourceUrl ?? "",
    effectiveFrom: override.effectiveFrom ?? base?.effectiveFrom ?? `${year}-01-01`,
    version:
      override.version !== undefined
        ? String(override.version)
        : (base?.version ?? `${year}.override`),
  };
}

function toSourceMetadata(rule: PlRetirementLimitRule): LimitSourceMetadata {
  return {
    citation: rule.source,
    url: rule.sourceUrl,
    effectiveFrom: rule.effectiveFrom,
    version: rule.version,
    ruleKind: rule.ruleKind,
    basis: rule.basis,
    year: rule.year,
    kind: rule.kind,
    employment: rule.employment,
  };
}

function extractPaidComponents(
  paid: Money | PaidBreakdown,
  expectedCurrency: Currency,
  payrollEntries: readonly PayrollPeriodEntry[] | null,
): {
  readonly totalPaid: bigint;
  readonly employeePaid: bigint;
  readonly employerPaid: bigint;
} {
  if (isPaidBreakdown(paid)) {
    const totalCurrency = normalizeCurrency(paid.total.currency);
    if (totalCurrency !== expectedCurrency) {
      throw new ValidationError(
        `Paid currency (${totalCurrency}) does not match rule currency (${expectedCurrency})`,
        { code: "CURRENCY_MISMATCH" },
      );
    }
    const totalPaid = assertNonNegativeMinor(paid.total.minor, "paid.total");
    let employeePaid = 0n;
    let employerPaid = 0n;

    if (paid.employee) {
      const empCurrency = normalizeCurrency(paid.employee.currency);
      if (empCurrency !== expectedCurrency) {
        throw new ValidationError(
          `Employee paid currency (${empCurrency}) does not match rule currency (${expectedCurrency})`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      employeePaid = assertNonNegativeMinor(paid.employee.minor, "paid.employee");
    }
    if (paid.employer) {
      const erCurrency = normalizeCurrency(paid.employer.currency);
      if (erCurrency !== expectedCurrency) {
        throw new ValidationError(
          `Employer paid currency (${erCurrency}) does not match rule currency (${expectedCurrency})`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      employerPaid = assertNonNegativeMinor(paid.employer.minor, "paid.employer");
    }
    if (!paid.employee && !paid.employer) {
      if (payrollEntries && payrollEntries.length > 0) {
        for (const e of payrollEntries) {
          employeePaid += assertNonNegativeMinor(
            e.employeePaidMinor,
            "payrollEntry.employeePaidMinor",
          );
          employerPaid += assertNonNegativeMinor(
            e.employerPaidMinor,
            "payrollEntry.employerPaidMinor",
          );
        }
      } else {
        employeePaid = totalPaid;
      }
    }
    return { totalPaid, employeePaid, employerPaid };
  }

  const paidCurrency = normalizeCurrency(paid.currency);
  if (paidCurrency !== expectedCurrency) {
    throw new ValidationError(
      `Paid currency (${paidCurrency}) does not match rule currency (${expectedCurrency})`,
      { code: "CURRENCY_MISMATCH" },
    );
  }
  const totalPaid = assertNonNegativeMinor(paid.minor, "paid");

  if (payrollEntries && payrollEntries.length > 0) {
    let empSum = 0n;
    let erSum = 0n;
    for (const e of payrollEntries) {
      empSum += assertNonNegativeMinor(
        e.employeePaidMinor,
        "payrollEntry.employeePaidMinor",
      );
      erSum += assertNonNegativeMinor(
        e.employerPaidMinor,
        "payrollEntry.employerPaidMinor",
      );
    }
    if (empSum + erSum > 0n) {
      return {
        totalPaid: empSum + erSum,
        employeePaid: empSum,
        employerPaid: erSum,
      };
    }
  }

  return {
    totalPaid,
    employeePaid: totalPaid,
    employerPaid: 0n,
  };
}

/**
 * Evaluates a Polish retirement wrapper contribution limit (`ike`, `ikze`, `oipe`,
 * `ppe`, or `ppk`) for a given `ContributionYear` using exact `bigint` math.
 */
export function evaluatePlWrapperLimit(input: ContributionYear): LimitResult {
  const year = assertValidYear(input.year);
  if (!isRetirementWrapperKind(input.kind)) {
    throw new ValidationError(`Unsupported wrapper kind: ${String(input.kind)}`, {
      code: "INVALID_WRAPPER_KIND",
    });
  }
  if (!isEmploymentProfile(input.employment)) {
    throw new ValidationError(
      `Unsupported employment profile: ${String(input.employment)}`,
      { code: "INVALID_EMPLOYMENT_PROFILE" },
    );
  }

  const payrollEntries: readonly PayrollPeriodEntry[] | null = Array.isArray(
    input.payroll,
  )
    ? input.payroll
    : null;

  const rule = resolveEffectiveRule(
    year,
    input.kind,
    input.employment,
    input.limitsOverride,
  );

  const fallbackCurrency = rule?.currency ?? PL_RETIREMENT_LIMITS_CONFIG.currency;
  const paidComponents = extractPaidComponents(
    input.paid,
    fallbackCurrency,
    payrollEntries,
  );

  if (!rule) {
    return {
      status: "missing_limit",
      code: "MISSING_LIMIT",
      year,
      kind: input.kind,
      employment: input.employment,
      currency: fallbackCurrency,
      allowed: null,
      paid: paidComponents.totalPaid,
      remaining: null,
      excess: null,
      source: null,
      employeeAllowed: null,
      employerAllowed: null,
      employeePaid: paidComponents.employeePaid,
      employerPaid: paidComponents.employerPaid,
      employeeRemaining: null,
      employerRemaining: null,
      employeeExcess: null,
      employerExcess: null,
      periodLimitsSum: null,
      missingPayrollPeriods: [],
      periods: [],
      incompleteCoverage: true,
    };
  }

  const source = toSourceMetadata(rule);

  if (rule.ruleKind === "fixed_amount") {
    if (rule.allowedMinor === null) {
      return {
        status: "missing_limit",
        code: "MISSING_LIMIT",
        year,
        kind: input.kind,
        employment: input.employment,
        currency: rule.currency,
        allowed: null,
        paid: paidComponents.totalPaid,
        remaining: null,
        excess: null,
        source: null,
        employeeAllowed: null,
        employerAllowed: null,
        employeePaid: paidComponents.employeePaid,
        employerPaid: paidComponents.employerPaid,
        employeeRemaining: null,
        employerRemaining: null,
        employeeExcess: null,
        employerExcess: null,
        periodLimitsSum: null,
        missingPayrollPeriods: [],
        periods: [],
        incompleteCoverage: true,
      };
    }

    // For PPE, the statutory 4.5x cap governs employee/participant additional
    // contributions ("składka dodatkowa"), separate from employer basic contributions.
    // When PaidBreakdown is provided without `employee`, treat employee additional paid as 0n.
    const countedPaid =
      input.kind === "ppe" && isPaidBreakdown(input.paid)
        ? paidComponents.employeePaid
        : paidComponents.totalPaid;
    const allowed = rule.allowedMinor;
    const remaining = allowed > countedPaid ? allowed - countedPaid : 0n;
    const excess = countedPaid > allowed ? countedPaid - allowed : 0n;

    return {
      status: "ok",
      code: null,
      year,
      kind: input.kind,
      employment: input.employment,
      currency: rule.currency,
      allowed,
      paid: countedPaid,
      remaining,
      excess,
      source,
      employeeAllowed: allowed,
      employerAllowed: null,
      employeePaid:
        input.kind === "ppe" ? countedPaid : paidComponents.employeePaid,
      employerPaid: paidComponents.employerPaid,
      employeeRemaining: remaining,
      employerRemaining: null,
      employeeExcess: excess,
      employerExcess: null,
      periodLimitsSum: null,
      missingPayrollPeriods: [],
      periods: [],
      incompleteCoverage: false,
    };
  }

  // Payroll-percent wrapper (PPK): evaluate per period strictly from gross payroll
  const ppkRates = rule.ppkRates ?? {
    employeeBasicBps: 200,
    employeeReducedFloorBps: 50,
    employeeMaxBps: 400,
    employerBasicBps: 150,
    employerMaxBps: 400,
    totalMaxBps: 800,
  };

  let normalizedPeriods: readonly PayrollPeriodEntry[];
  if (input.payroll === undefined || input.payroll === null) {
    normalizedPeriods = [];
  } else if (Array.isArray(input.payroll)) {
    normalizedPeriods = input.payroll;
  } else {
    const singlePayroll = input.payroll as Money;
    const payrollCurrency = normalizeCurrency(singlePayroll.currency);
    if (payrollCurrency !== rule.currency) {
      throw new ValidationError(
        `Payroll currency (${payrollCurrency}) does not match rule currency (${rule.currency})`,
        { code: "CURRENCY_MISMATCH" },
      );
    }
    const payrollMinor = assertNonNegativeMinor(
      singlePayroll.minor,
      "payroll.minor",
    );
    normalizedPeriods = [
      {
        period: String(year),
        payrollMinor,
        employeePaidMinor: paidComponents.employeePaid,
        employerPaidMinor: paidComponents.employerPaid,
      },
    ];
  }

  if (normalizedPeriods.length === 0) {
    return {
      status: "missing_payroll",
      code: "MISSING_PAYROLL",
      year,
      kind: input.kind,
      employment: input.employment,
      currency: rule.currency,
      allowed: null,
      paid: paidComponents.totalPaid,
      remaining: null,
      excess: null,
      source,
      employeeAllowed: null,
      employerAllowed: null,
      employeePaid: paidComponents.employeePaid,
      employerPaid: paidComponents.employerPaid,
      employeeRemaining: null,
      employerRemaining: null,
      employeeExcess: null,
      employerExcess: null,
      periodLimitsSum: null,
      missingPayrollPeriods: [],
      periods: [],
      incompleteCoverage: true,
    };
  }

  const periodDetails: PeriodLimitDetail[] = [];
  const missingPayrollPeriods: string[] = [];
  let knownEmployeeAllowed = 0n;
  let knownEmployerAllowed = 0n;
  let knownPeriodCount = 0;

  for (const entry of normalizedPeriods) {
    const empPaid = assertNonNegativeMinor(
      entry.employeePaidMinor,
      "payrollEntry.employeePaidMinor",
    );
    const erPaid = assertNonNegativeMinor(
      entry.employerPaidMinor,
      "payrollEntry.employerPaidMinor",
    );
    const totPaid = empPaid + erPaid;

    if (entry.payrollMinor === null) {
      missingPayrollPeriods.push(entry.period);
      periodDetails.push({
        period: entry.period,
        payrollMinor: null,
        employeeAllowed: null,
        employerAllowed: null,
        totalAllowed: null,
        employeePaid: empPaid,
        employerPaid: erPaid,
        totalPaid: totPaid,
        missingPayroll: true,
      });
      continue;
    }

    const gross = assertNonNegativeMinor(
      entry.payrollMinor,
      "payrollEntry.payrollMinor",
    );
    const empRateBps =
      entry.employeeRateBps !== undefined
        ? assertValidBps(entry.employeeRateBps, "payrollEntry.employeeRateBps")
        : ppkRates.employeeMaxBps;
    const erRateBps =
      entry.employerRateBps !== undefined
        ? assertValidBps(entry.employerRateBps, "payrollEntry.employerRateBps")
        : ppkRates.employerMaxBps;

    const empAllowed = roundRatio(gross * BigInt(empRateBps), 10000n);
    const erAllowed = roundRatio(gross * BigInt(erRateBps), 10000n);
    const totAllowed = assertPgBigInt(
      empAllowed + erAllowed,
      "ppkPeriodTotalAllowed",
    );

    knownEmployeeAllowed = assertPgBigInt(
      knownEmployeeAllowed + empAllowed,
      "ppkEmployeeAllowedSum",
    );
    knownEmployerAllowed = assertPgBigInt(
      knownEmployerAllowed + erAllowed,
      "ppkEmployerAllowedSum",
    );
    knownPeriodCount += 1;

    periodDetails.push({
      period: entry.period,
      payrollMinor: gross,
      employeeAllowed: empAllowed,
      employerAllowed: erAllowed,
      totalAllowed: totAllowed,
      employeePaid: empPaid,
      employerPaid: erPaid,
      totalPaid: totPaid,
      missingPayroll: false,
    });
  }

  if (knownPeriodCount === 0) {
    return {
      status: "missing_payroll",
      code: "MISSING_PAYROLL",
      year,
      kind: input.kind,
      employment: input.employment,
      currency: rule.currency,
      allowed: null,
      paid: paidComponents.totalPaid,
      remaining: null,
      excess: null,
      source,
      employeeAllowed: null,
      employerAllowed: null,
      employeePaid: paidComponents.employeePaid,
      employerPaid: paidComponents.employerPaid,
      employeeRemaining: null,
      employerRemaining: null,
      employeeExcess: null,
      employerExcess: null,
      periodLimitsSum: null,
      missingPayrollPeriods,
      periods: periodDetails,
      incompleteCoverage: true,
    };
  }

  const periodLimitsSum = assertPgBigInt(
    knownEmployeeAllowed + knownEmployerAllowed,
    "periodLimitsSum",
  );

  if (missingPayrollPeriods.length > 0) {
    return {
      status: "missing_payroll",
      code: "MISSING_PAYROLL",
      year,
      kind: input.kind,
      employment: input.employment,
      currency: rule.currency,
      allowed: periodLimitsSum,
      paid: paidComponents.totalPaid,
      remaining: null,
      excess: null,
      source,
      employeeAllowed: knownEmployeeAllowed,
      employerAllowed: knownEmployerAllowed,
      employeePaid: paidComponents.employeePaid,
      employerPaid: paidComponents.employerPaid,
      employeeRemaining: null,
      employerRemaining: null,
      employeeExcess: null,
      employerExcess: null,
      periodLimitsSum,
      missingPayrollPeriods,
      periods: periodDetails,
      incompleteCoverage: true,
    };
  }

  const employeeRemaining =
    knownEmployeeAllowed > paidComponents.employeePaid
      ? knownEmployeeAllowed - paidComponents.employeePaid
      : 0n;
  const employerRemaining =
    knownEmployerAllowed > paidComponents.employerPaid
      ? knownEmployerAllowed - paidComponents.employerPaid
      : 0n;
  const employeeExcess =
    paidComponents.employeePaid > knownEmployeeAllowed
      ? paidComponents.employeePaid - knownEmployeeAllowed
      : 0n;
  const employerExcess =
    paidComponents.employerPaid > knownEmployerAllowed
      ? paidComponents.employerPaid - knownEmployerAllowed
      : 0n;

  return {
    status: "ok",
    code: null,
    year,
    kind: input.kind,
    employment: input.employment,
    currency: rule.currency,
    allowed: periodLimitsSum,
    paid: paidComponents.totalPaid,
    remaining: employeeRemaining + employerRemaining,
    excess: employeeExcess + employerExcess,
    source,
    employeeAllowed: knownEmployeeAllowed,
    employerAllowed: knownEmployerAllowed,
    employeePaid: paidComponents.employeePaid,
    employerPaid: paidComponents.employerPaid,
    employeeRemaining,
    employerRemaining,
    employeeExcess,
    employerExcess,
    periodLimitsSum,
    missingPayrollPeriods: [],
    periods: periodDetails,
    incompleteCoverage: false,
  };
}

function createPlWrapper(
  id: string,
  expectedKind: RetirementWrapperKind,
): Wrapper {
  return {
    id,
    version: "2026.1.0",
    run(input: ContributionYear): LimitResult {
      if (input.kind !== expectedKind) {
        throw new ValidationError(
          `Wrapper '${id}' expects kind '${expectedKind}', received '${String(input.kind)}'`,
          { code: "WRAPPER_KIND_MISMATCH" },
        );
      }
      return evaluatePlWrapperLimit(input);
    },
  };
}

export const plIkeWrapper: Wrapper = createPlWrapper("pl-ike", "ike");
export const plIkzeWrapper: Wrapper = createPlWrapper("pl-ikze", "ikze");
export const plOipeWrapper: Wrapper = createPlWrapper("pl-oipe", "oipe");
export const plPpeWrapper: Wrapper = createPlWrapper("pl-ppe", "ppe");
export const plPpkWrapper: Wrapper = createPlWrapper("pl-ppk", "ppk");

export const PL_TAX_WRAPPERS: readonly Wrapper[] = Object.freeze([
  plIkeWrapper,
  plIkzeWrapper,
  plOipeWrapper,
  plPpeWrapper,
  plPpkWrapper,
]);

export interface PersonContributionEntry {
  readonly personId: string;
  readonly kind: RetirementWrapperKind;
  readonly employment: EmploymentProfile | string;
  readonly party: ContributionParty;
  readonly paidMinor: bigint;
  readonly payrollMinor: bigint | null;
  readonly currency: Currency;
  readonly occurredOn: Day;
  readonly source: string;
  readonly isTransfer?: boolean;
}

export interface PersonWrapperEvaluation {
  readonly personId: string;
  readonly employmentProfile: EmploymentProfile;
  readonly wrappers: readonly LimitResult[];
  readonly incompleteCoverage: boolean;
  readonly incompleteCoverageReasons: readonly string[];
}

export interface GroupedPersonContributionsResult {
  readonly year: number;
  readonly excludedTransfersCount: number;
  readonly excludedTransfersMinor: bigint;
  readonly persons: readonly PersonWrapperEvaluation[];
}

const TRANSFER_SOURCE_NAMES: ReadonlySet<string> = new Set([
  "transfer",
  "internal_transfer",
  "transfer_in",
  "transfer_out",
]);

export function isTransferContributionSource(source: string): boolean {
  return TRANSFER_SOURCE_NAMES.has(source.trim().toLowerCase());
}

function resolveWrapperForKind(kind: RetirementWrapperKind): Wrapper {
  switch (kind) {
    case "ike":
      return plIkeWrapper;
    case "ikze":
      return plIkzeWrapper;
    case "oipe":
      return plOipeWrapper;
    case "ppe":
      return plPpeWrapper;
    case "ppk":
      return plPpkWrapper;
  }
}

/**
 * Groups visible contributions strictly by `personId`, excludes internal
 * transfers, aggregates PPK periods per month without double-counting monthly
 * payroll across employee/employer deductions, and evaluates all 5 PL wrappers.
 */
export function groupContributionsByPerson(params: {
  readonly year: number;
  readonly defaultEmployment?: EmploymentProfile;
  readonly personIds?: readonly string[];
  readonly entries: readonly PersonContributionEntry[];
  readonly overridesByKind?: Readonly<
    Partial<Record<RetirementWrapperKind, WrapperLimitOverride>>
  >;
}): GroupedPersonContributionsResult {
  const year = assertValidYear(params.year);
  const defaultEmployment: EmploymentProfile =
    params.defaultEmployment ?? "employee";
  if (!isEmploymentProfile(defaultEmployment)) {
    throw new ValidationError(
      `Invalid defaultEmployment: ${String(defaultEmployment)}`,
      { code: "INVALID_EMPLOYMENT_PROFILE" },
    );
  }

  let excludedTransfersCount = 0;
  let excludedTransfersMinor = 0n;

  const entriesByPerson = new Map<string, PersonContributionEntry[]>();
  for (const pid of params.personIds ?? []) {
    if (!entriesByPerson.has(pid)) {
      entriesByPerson.set(pid, []);
    }
  }

  for (const entry of params.entries) {
    const paid = assertNonNegativeMinor(entry.paidMinor, "entry.paidMinor");
    if (entry.isTransfer || isTransferContributionSource(entry.source)) {
      excludedTransfersCount += 1;
      excludedTransfersMinor = assertPgBigInt(
        excludedTransfersMinor + paid,
        "excludedTransfersMinor",
      );
      continue;
    }
    const list = entriesByPerson.get(entry.personId);
    if (list) {
      list.push(entry);
    } else {
      entriesByPerson.set(entry.personId, [entry]);
    }
  }

  const persons: PersonWrapperEvaluation[] = [];

  for (const [personId, personEntries] of entriesByPerson.entries()) {
    const resolvedEmployment: EmploymentProfile =
      params.defaultEmployment !== undefined
        ? params.defaultEmployment
        : personEntries.some((e) => e.employment === "self_employed")
          ? "self_employed"
          : "employee";

    const byKind = new Map<RetirementWrapperKind, PersonContributionEntry[]>();
    for (const k of RETIREMENT_WRAPPER_KINDS) {
      byKind.set(k, []);
    }
    for (const e of personEntries) {
      if (!isRetirementWrapperKind(e.kind)) continue;
      if (!isContributionParty(e.party)) continue;
      byKind.get(e.kind)!.push(e);
    }

    const wrappers: LimitResult[] = [];
    const reasonSet = new Set<string>();

    for (const kind of RETIREMENT_WRAPPER_KINDS) {
      const kindEntries = byKind.get(kind)!;
      const override = params.overridesByKind?.[kind] ?? null;
      const wrapper = resolveWrapperForKind(kind);

      if (kind !== "ppk") {
        let empMinor = 0n;
        let erMinor = 0n;
        let totalMinor = 0n;
        for (const e of kindEntries) {
          if (normalizeCurrency(e.currency) !== PL_RETIREMENT_LIMITS_CONFIG.currency) {
            reasonSet.add("non_pln_contribution_excluded");
            continue;
          }
          totalMinor += e.paidMinor;
          if (e.party === "employer") {
            erMinor += e.paidMinor;
          } else {
            empMinor += e.paidMinor;
          }
        }
        const paidPayload: PaidBreakdown = {
          total: {
            minor: totalMinor,
            currency: PL_RETIREMENT_LIMITS_CONFIG.currency,
          },
          employee: {
            minor: empMinor,
            currency: PL_RETIREMENT_LIMITS_CONFIG.currency,
          },
          employer: {
            minor: erMinor,
            currency: PL_RETIREMENT_LIMITS_CONFIG.currency,
          },
        };
        const res = wrapper.run({
          year,
          kind,
          employment: resolvedEmployment,
          paid: paidPayload,
          limitsOverride: override,
        });
        if (res.code === "MISSING_LIMIT") {
          reasonSet.add("missing_statutory_limit");
        }
        wrappers.push(res);
        continue;
      }

      // PPK: group entries by calendar month "YYYY-MM"
      const periodBuckets = new Map<
        string,
        {
          empPaid: bigint;
          erPaid: bigint;
          empPayrollSum: bigint;
          erPayrollSum: bigint;
          hasEmpPayroll: boolean;
          hasErPayroll: boolean;
        }
      >();
      let ppkEmpTotal = 0n;
      let ppkErTotal = 0n;

      for (const e of kindEntries) {
        if (normalizeCurrency(e.currency) !== PL_RETIREMENT_LIMITS_CONFIG.currency) {
          reasonSet.add("non_pln_contribution_excluded");
          continue;
        }
        const period = e.occurredOn.slice(0, 7);
        let bucket = periodBuckets.get(period);
        if (!bucket) {
          bucket = {
            empPaid: 0n,
            erPaid: 0n,
            empPayrollSum: 0n,
            erPayrollSum: 0n,
            hasEmpPayroll: false,
            hasErPayroll: false,
          };
          periodBuckets.set(period, bucket);
        }
        if (e.party === "employer") {
          bucket.erPaid += e.paidMinor;
          ppkErTotal += e.paidMinor;
          if (e.payrollMinor !== null) {
            bucket.erPayrollSum += e.payrollMinor;
            bucket.hasErPayroll = true;
          }
        } else {
          bucket.empPaid += e.paidMinor;
          ppkEmpTotal += e.paidMinor;
          if (e.payrollMinor !== null) {
            bucket.empPayrollSum += e.payrollMinor;
            bucket.hasEmpPayroll = true;
          }
        }
      }

      const periodEntries: PayrollPeriodEntry[] = [...periodBuckets.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([period, b]) => {
          const payrollMinor =
            !b.hasEmpPayroll && !b.hasErPayroll
              ? null
              : b.empPayrollSum >= b.erPayrollSum
                ? b.empPayrollSum
                : b.erPayrollSum;
          return {
            period,
            payrollMinor,
            employeePaidMinor: b.empPaid,
            employerPaidMinor: b.erPaid,
          };
        });

      const res = wrapper.run({
        year,
        kind: "ppk",
        employment: resolvedEmployment,
        paid: {
          total: {
            minor: ppkEmpTotal + ppkErTotal,
            currency: PL_RETIREMENT_LIMITS_CONFIG.currency,
          },
          employee: {
            minor: ppkEmpTotal,
            currency: PL_RETIREMENT_LIMITS_CONFIG.currency,
          },
          employer: {
            minor: ppkErTotal,
            currency: PL_RETIREMENT_LIMITS_CONFIG.currency,
          },
        },
        payroll: periodEntries.length > 0 ? periodEntries : null,
        limitsOverride: override,
      });
      if (res.code === "MISSING_LIMIT") {
        reasonSet.add("missing_statutory_limit");
      }
      if (res.missingPayrollPeriods.length > 0) {
        reasonSet.add("missing_payroll_periods");
      }
      wrappers.push(res);
    }

    persons.push({
      personId,
      employmentProfile: resolvedEmployment,
      wrappers,
      incompleteCoverage: reasonSet.size > 0,
      incompleteCoverageReasons: [...reasonSet],
    });
  }

  return {
    year,
    excludedTransfersCount,
    excludedTransfersMinor,
    persons,
  };
}
