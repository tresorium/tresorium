import {
  assertIsoDay,
  assertPgBigInt,
  normalizeCurrency,
  type SupportedCurrency,
} from "../money.js";
import type {
  CalculationReport,
  CalculationReportSource,
  Period,
} from "../reports.js";
import { addCalendarDays } from "../subscriptions.js";
import {
  type Day,
  type Id,
  type Ratio,
  ValidationError,
} from "../types.js";
import type { AppraisalMethod } from "./loans.js";
import {
  type CashFlow,
  evaluateXirr,
  type XirrEvaluation,
} from "./performance.js";
import { clipOwnershipPeriod, reduceSignedRatio } from "./vehicle.js";

export const RENTAL_PERFORMANCE_CALC_VERSION = "rental_performance.v1" as const;

/**
 * Brief domain interface:
 * `RentalResult = { noi: bigint, cf: bigint | null, roi: Ratio | null, cashOnCash: Ratio | null, xirr: Ratio | null, principal: bigint, valueChange: bigint | null }`
 */
export interface RentalResult {
  readonly noi: bigint;
  readonly cf: bigint | null;
  readonly roi: Ratio | null;
  readonly cashOnCash: Ratio | null;
  readonly xirr: Ratio | null;
  readonly principal: bigint;
  readonly valueChange: bigint | null;
}

export interface RentalPerformanceAppraisalInput {
  readonly id: Id;
  readonly valuedOn: Day;
  /** Converted valuation in property currency, or `null` when FX is missing. */
  readonly valueMinor: bigint | null;
  readonly sourceCurrency: SupportedCurrency;
  readonly method: AppraisalMethod;
  readonly fxMissing: boolean;
  readonly createdAt?: string;
  readonly revision?: string;
}

export interface RentalPerformanceValuationPoint {
  readonly source: "acquisition" | "appraisal" | "disposal";
  readonly day: Day;
  readonly valueMinor: bigint;
  readonly appraisalId: Id | null;
}

export interface RentalPerformanceDatedAmount {
  readonly day: Day;
  /** Non-negative magnitude in property currency minor units. */
  readonly minor: bigint;
}

export type RentalPerformanceCashFlowKind =
  | "initial_equity"
  | "rent_receipt"
  | "operating"
  | "capex"
  | "financing_fee"
  | "installment"
  | "tax"
  | "terminal_equity";

export interface RentalPerformanceScheduledFlow {
  readonly day: Day;
  readonly minor: bigint;
  readonly kind: RentalPerformanceCashFlowKind;
}

export interface RentalPerformanceComponents {
  readonly dueMinor: bigint;
  readonly receivedMinor: bigint | null;
  readonly operatingMinor: bigint | null;
  readonly installmentsMinor: bigint | null;
  readonly financingFeesMinor: bigint | null;
  readonly capexMinor: bigint | null;
  readonly cumulativeCapexMinor: bigint | null;
  readonly taxMinor: bigint | null;
  readonly principalMinor: bigint | null;
  readonly acquisitionCostMinor: bigint;
  readonly purchaseFeesMinor: bigint;
  readonly costBasisMinor: bigint | null;
  readonly investedEquityMinor: bigint | null;
  readonly startDebtMinor: bigint | null;
  readonly endDebtMinor: bigint | null;
}

export interface ComputeRentalPerformanceInput {
  readonly period: Period;
  readonly asOf: Day;
  readonly currency: SupportedCurrency;
  readonly acquiredOn: Day;
  readonly acquisitionCostMinor: bigint;
  readonly purchaseFeesMinor?: bigint;
  readonly investedEquityMinor: bigint | null;
  readonly disposedOn: Day | null;
  readonly disposalProceedsMinor: bigint | null;
  /** Accrual rent due in clipped period (excludes deposits & pass-through). */
  readonly dueMinor: bigint;
  /** Cash rent received in clipped period (excludes deposits & pass-through), or `null` on missing FX. */
  readonly receivedMinor: bigint | null;
  /** Recurring operating expenses in clipped period, or `null` on missing FX. */
  readonly operatingMinor: bigint | null;
  /** Full loan installments (principal + interest + extra) in clipped period, or `null` on missing FX. */
  readonly installmentsMinor: bigint | null;
  /** Optional standalone financing fees in clipped period (default `0n`), or `null` on missing FX. */
  readonly financingFeesMinor?: bigint | null;
  /** Loan principal + extra repaid in clipped period (separate wealth driver), or `null` on missing FX. */
  readonly principalMinor: bigint | null;
  /** Renovation / CAPEX in clipped period, or `null` on missing FX. */
  readonly capexMinor: bigint | null;
  /** Cumulative renovation / CAPEX strictly prior to clipped period (default `0n`), or `null` on missing FX. */
  readonly priorCapexMinor?: bigint | null;
  /** Allocated private rental tax in property currency, or `null` when hidden/unavailable. */
  readonly taxMinor: bigint | null;
  /** Set `true` in shared (`view=ours`) mode so private tax is strictly withheld. */
  readonly taxHiddenInSharedView?: boolean;
  /** Total linked loan debt at start of clipped period, or `null` on missing FX/debt. */
  readonly startDebtMinor: bigint | null;
  /** Total linked loan debt at end of clipped period (or disposal), or `null` on missing FX/debt. */
  readonly endDebtMinor: bigint | null;
  readonly appraisals: readonly RentalPerformanceAppraisalInput[];
  /** Optional dated cash flows for XIRR (magnitudes; sign is applied by flow kind). */
  readonly datedReceipts?: readonly RentalPerformanceDatedAmount[];
  readonly datedOperating?: readonly RentalPerformanceDatedAmount[];
  readonly datedInstallments?: readonly RentalPerformanceDatedAmount[];
  readonly datedFinancingFees?: readonly RentalPerformanceDatedAmount[];
  readonly datedCapex?: readonly RentalPerformanceDatedAmount[];
  readonly datedTaxFlows?: readonly RentalPerformanceDatedAmount[];
  readonly extraMissing?: readonly string[];
  readonly extraSources?: readonly CalculationReportSource[];
}

export interface RentalPerformanceAnalysis {
  readonly requestedPeriod: Period;
  readonly clippedPeriod: Period | null;
  readonly isFullYear: boolean;
  readonly fullYearsCount: number;
  readonly taxHiddenInSharedView: boolean;
  readonly report: CalculationReport<RentalResult>;
  readonly components: RentalPerformanceComponents;
  readonly startValuation: RentalPerformanceValuationPoint | null;
  readonly endValuation: RentalPerformanceValuationPoint | null;
  readonly xirrSchedule: readonly RentalPerformanceScheduledFlow[];
  readonly xirrEvaluation: XirrEvaluation | null;
}

function addUniqueReason(list: string[], reason: string): void {
  if (!list.includes(reason)) {
    list.push(reason);
  }
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function addCalendarYears(day: Day, years: number): Day {
  const valid = assertIsoDay(day);
  const y = Number.parseInt(valid.slice(0, 4), 10) + years;
  const m = Number.parseInt(valid.slice(5, 7), 10);
  const d = Math.min(Number.parseInt(valid.slice(8, 10), 10), daysInMonth(y, m));
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` as Day;
}

function exactFullYearsSpan(from: Day, to: Day): number {
  const startYear = Number.parseInt(from.slice(0, 4), 10);
  const endYear = Number.parseInt(to.slice(0, 4), 10);
  const diff = endYear - startYear;
  if (diff < 1) return 0;
  return addCalendarYears(from, diff) === to ? diff : 0;
}

function sortAppraisalsNewestFirst(
  appraisals: readonly RentalPerformanceAppraisalInput[],
): RentalPerformanceAppraisalInput[] {
  return [...appraisals].sort((a, b) => {
    if (a.valuedOn !== b.valuedOn) return a.valuedOn > b.valuedOn ? -1 : 1;
    const ca = a.createdAt ?? "";
    const cb = b.createdAt ?? "";
    if (ca !== cb) return ca > cb ? -1 : 1;
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
  });
}

function mapXirrWarningToMissingReason(
  warning: XirrEvaluation["warning"],
): string {
  switch (warning) {
    case "MULTIPLE_SIGN_CHANGES":
      return "xirr_ambiguous_root";
    case "NO_SIGN_CHANGE":
      return "xirr_no_sign_change";
    case "INSUFFICIENT_FLOWS":
      return "xirr_insufficient_flows";
    case "UNRESOLVED_BRACKET":
      return "xirr_unresolved_bracket";
    case "UNRESOLVED_CONVERGENCE":
      return "xirr_unresolved_convergence";
    default:
      return "xirr_unavailable";
  }
}

function validateNonNegative(
  value: bigint | null | undefined,
  label: string,
): bigint | null {
  if (value === null || value === undefined) return null;
  const valid = assertPgBigInt(value, label);
  if (valid < 0n) {
    throw new ValidationError(`${label} must be non-negative`, {
      code: "INVALID_AMOUNT",
    });
  }
  return valid;
}

/**
 * Pure exact-bigint rental property economic performance analyzer (§8.4, §3.3):
 * - `NOI = due - operating` (accrual, excludes financing/tax/CAPEX/deposits/pass-through).
 * - `CF = received - operating - installments - financingFees - tax - capex` (cash basis; `null` when tax/costs unavailable or hidden in shared view).
 * - `ROI = annual NOI / (acquisitionCost + purchaseFees + cumulativeCapex)` (strictly NO extrapolation of incomplete years; `null` on zero basis).
 * - `CashOnCash = annual CF / investedEquity` (strictly NO extrapolation of incomplete years; `null` when `cf === null` or equity missing/zero).
 * - `principal = principal + extra repaid` (separate wealth driver).
 * - `valueChange = endValue - startValue` (positive = appreciation, negative = depreciation; same-day appraisals collapsed to latest; acquisition-day/purchase appraisals excluded as closing valuation).
 * - `xirr`: exact fixed-point `evaluateXirr` over dated initial equity, receipts, operating, CAPEX (counted ONCE), debt service, tax, and terminal net equity (`disposalProceeds - endDebt` or `endValue - endDebt`).
 */
export function analyzeRentalPerformance(
  input: ComputeRentalPerformanceInput,
): RentalPerformanceAnalysis {
  const currency = normalizeCurrency(input.currency);
  const asOf = assertIsoDay(input.asOf);
  const acquiredOn = assertIsoDay(input.acquiredOn);
  const disposedOn =
    input.disposedOn !== null ? assertIsoDay(input.disposedOn) : null;

  const acquisitionCostMinor = validateNonNegative(
    input.acquisitionCostMinor,
    "acquisitionCostMinor",
  )!;
  const purchaseFeesMinor = validateNonNegative(
    input.purchaseFeesMinor ?? 0n,
    "purchaseFeesMinor",
  )!;
  const investedEquityMinor =
    input.investedEquityMinor !== null
      ? assertPgBigInt(input.investedEquityMinor, "investedEquityMinor")
      : null;
  const disposalProceedsMinor =
    input.disposalProceedsMinor !== null
      ? validateNonNegative(input.disposalProceedsMinor, "disposalProceedsMinor")
      : null;

  const dueMinor = validateNonNegative(input.dueMinor, "dueMinor")!;
  const receivedMinor = validateNonNegative(input.receivedMinor, "receivedMinor");
  const operatingMinor = validateNonNegative(input.operatingMinor, "operatingMinor");
  const installmentsMinor = validateNonNegative(
    input.installmentsMinor,
    "installmentsMinor",
  );
  const financingFeesMinor = validateNonNegative(
    input.financingFeesMinor === undefined ? 0n : input.financingFeesMinor,
    "financingFeesMinor",
  );
  const principalMinor = validateNonNegative(input.principalMinor, "principalMinor");
  const capexMinor = validateNonNegative(input.capexMinor, "capexMinor");
  const priorCapexMinor = validateNonNegative(
    input.priorCapexMinor === undefined ? 0n : input.priorCapexMinor,
    "priorCapexMinor",
  );
  const taxHiddenInSharedView = Boolean(input.taxHiddenInSharedView);
  const taxMinor = taxHiddenInSharedView
    ? null
    : validateNonNegative(input.taxMinor, "taxMinor");
  const startDebtMinor = validateNonNegative(input.startDebtMinor, "startDebtMinor");
  const endDebtMinor = validateNonNegative(input.endDebtMinor, "endDebtMinor");

  const requestedPeriod: Period = {
    from: assertIsoDay(input.period.from),
    to: assertIsoDay(input.period.to),
  };
  const clippedPeriod = clipOwnershipPeriod(
    requestedPeriod,
    acquiredOn,
    disposedOn,
  );

  const missing: string[] = [];
  for (const m of input.extraMissing ?? []) {
    addUniqueReason(missing, m);
  }
  const sources: CalculationReportSource[] = [...(input.extraSources ?? [])];
  const assumptions: string[] = [
    "noi_accrual_excludes_financing_tax_capex_deposits_pass_through",
    "cf_cash_basis_after_operating_installments_tax_capex",
    "no_incomplete_year_extrapolation",
    "capex_counted_once_in_xirr",
    "principal_and_value_change_separate_wealth_drivers",
    "exact_bigint_rational_math",
  ];
  if (taxHiddenInSharedView) {
    assumptions.push("shared_view_excludes_private_taxpayer_tax");
  }

  const cumulativeCapexMinor: bigint | null =
    capexMinor !== null && priorCapexMinor !== null
      ? assertPgBigInt(priorCapexMinor + capexMinor, "cumulativeCapexMinor")
      : null;

  const costBasisMinor: bigint | null =
    cumulativeCapexMinor !== null
      ? assertPgBigInt(
          acquisitionCostMinor + purchaseFeesMinor + cumulativeCapexMinor,
          "costBasisMinor",
        )
      : null;

  const components: RentalPerformanceComponents = {
    dueMinor,
    receivedMinor,
    operatingMinor,
    installmentsMinor,
    financingFeesMinor,
    capexMinor,
    cumulativeCapexMinor,
    taxMinor,
    principalMinor,
    acquisitionCostMinor,
    purchaseFeesMinor,
    costBasisMinor,
    investedEquityMinor,
    startDebtMinor,
    endDebtMinor,
  };

  if (clippedPeriod === null) {
    addUniqueReason(missing, "period_outside_ownership");
    return {
      requestedPeriod,
      clippedPeriod: null,
      isFullYear: false,
      fullYearsCount: 0,
      taxHiddenInSharedView,
      report: {
        value: null,
        period: requestedPeriod,
        currency,
        complete: false,
        missing,
        sources,
        asOf,
        version: RENTAL_PERFORMANCE_CALC_VERSION,
        assumptions,
      },
      components,
      startValuation: null,
      endValuation: null,
      xirrSchedule: [],
      xirrEvaluation: null,
    };
  }

  const { from: clippedFrom, to: clippedTo } = clippedPeriod;
  const clippedEndInclusive = addCalendarDays(clippedTo, -1);
  const effectiveEndInclusive =
    clippedEndInclusive <= asOf ? clippedEndInclusive : asOf;
  const spannedFullYears = exactFullYearsSpan(clippedFrom, clippedTo);
  const isElapsedFullPeriod = clippedEndInclusive <= asOf;
  const isFullYear = spannedFullYears >= 1 && isElapsedFullPeriod;
  const fullYearsCount = isFullYear ? spannedFullYears : 0;
  if (fullYearsCount > 1) {
    assumptions.push("multi_year_annualized_by_exact_integer_years");
  }

  // 1. Tax privacy / availability reason
  if (taxHiddenInSharedView) {
    addUniqueReason(missing, "private_tax_hidden_in_shared_view");
  } else if (taxMinor === null) {
    addUniqueReason(missing, "missing_rental_tax_allocation");
  }

  // 2. NOI (accrual) & CF (cash basis)
  const noi: bigint | null =
    operatingMinor !== null
      ? assertPgBigInt(dueMinor - operatingMinor, "noi")
      : null;

  const totalDebtServiceMinor: bigint | null =
    installmentsMinor !== null && financingFeesMinor !== null
      ? assertPgBigInt(
          installmentsMinor + financingFeesMinor,
          "totalDebtServiceMinor",
        )
      : null;

  const cf: bigint | null =
    receivedMinor !== null &&
    operatingMinor !== null &&
    totalDebtServiceMinor !== null &&
    capexMinor !== null &&
    taxMinor !== null
      ? assertPgBigInt(
          receivedMinor -
            operatingMinor -
            totalDebtServiceMinor -
            taxMinor -
            capexMinor,
          "cf",
        )
      : null;

  // 3. ROI & Cash-on-Cash (strictly NO extrapolation of incomplete years!)
  let roi: Ratio | null = null;
  let cashOnCash: Ratio | null = null;

  if (!isFullYear) {
    addUniqueReason(missing, "incomplete_year_no_extrapolation");
  } else {
    const yearsBig = BigInt(fullYearsCount);
    if (costBasisMinor === null) {
      // Missing CAPEX FX already recorded in extraMissing
    } else if (costBasisMinor <= 0n) {
      addUniqueReason(missing, "zero_cost_basis");
    } else if (noi !== null) {
      roi = reduceSignedRatio(noi, costBasisMinor * yearsBig);
    }

    if (investedEquityMinor === null) {
      addUniqueReason(missing, "missing_equity");
    } else if (investedEquityMinor <= 0n) {
      addUniqueReason(missing, "zero_equity");
    } else if (cf !== null) {
      cashOnCash = reduceSignedRatio(cf, investedEquityMinor * yearsBig);
    }
  }

  // 4. Resolve Start & End Valuations (collapsing same-day appraisals to latest)
  const sortedAppraisals = sortAppraisalsNewestFirst(input.appraisals);
  const dailyAppraisals: RentalPerformanceAppraisalInput[] = [];
  const seenValuedOn = new Set<Day>();
  for (const appraisal of sortedAppraisals) {
    const day = assertIsoDay(appraisal.valuedOn);
    if (!seenValuedOn.has(day)) {
      seenValuedOn.add(day);
      dailyAppraisals.push({ ...appraisal, valuedOn: day });
    }
  }

  let startValuation: RentalPerformanceValuationPoint | null = null;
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
        addUniqueReason(missing, `missing_fx_rate:${srcCcy}->${currency}`);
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
      addUniqueReason(missing, "missing_start_valuation");
    }
  }

  let endValuation: RentalPerformanceValuationPoint | null = null;
  if (
    disposedOn !== null &&
    disposedOn <= effectiveEndInclusive &&
    disposalProceedsMinor !== null
  ) {
    endValuation = {
      source: "disposal",
      day: disposedOn,
      valueMinor: disposalProceedsMinor,
      appraisalId: null,
    };
  } else {
    const isSingleDayWindow = clippedFrom === effectiveEndInclusive;
    const endAppraisal =
      dailyAppraisals.find(
        (a) =>
          a.valuedOn <= effectiveEndInclusive &&
          a.valuedOn >= clippedFrom &&
          (startAppraisalId === null || a.id !== startAppraisalId) &&
          (startValuation === null ||
            a.valuedOn > startValuation.day ||
            (isSingleDayWindow && a.valuedOn >= startValuation.day)) &&
          (startValuation?.source !== "acquisition" ||
            (a.method !== "purchase" &&
              (a.valuedOn > acquiredOn ||
                effectiveEndInclusive === acquiredOn))),
      ) ?? null;

    if (endAppraisal) {
      if (endAppraisal.fxMissing || endAppraisal.valueMinor === null) {
        const srcCcy = normalizeCurrency(endAppraisal.sourceCurrency);
        addUniqueReason(missing, `missing_fx_rate:${srcCcy}->${currency}`);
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
      addUniqueReason(missing, "missing_end_valuation");
    }
  }

  // valueChange = endValue - startValue (positive = appreciation, negative = depreciation)
  const valueChange: bigint | null =
    !valuationFxMissing && startValuation !== null && endValuation !== null
      ? assertPgBigInt(
          endValuation.valueMinor - startValuation.valueMinor,
          "valueChange",
        )
      : null;

  // 5. XIRR (strictly gated on non-null tax, complete cash flows, initial & terminal equity)
  const xirrSchedule: RentalPerformanceScheduledFlow[] = [];
  let xirrEvaluation: XirrEvaluation | null = null;
  let xirrRatio: Ratio | null = null;

  if (
    !taxHiddenInSharedView &&
    receivedMinor !== null &&
    taxMinor !== null &&
    operatingMinor !== null &&
    installmentsMinor !== null &&
    financingFeesMinor !== null &&
    capexMinor !== null &&
    !valuationFxMissing &&
    endValuation !== null &&
    endDebtMinor !== null
  ) {
    let initialEquityOutlay: bigint | null = null;
    if (clippedFrom === acquiredOn) {
      if (investedEquityMinor !== null) {
        if (investedEquityMinor > 0n) {
          initialEquityOutlay = investedEquityMinor;
        } else {
          addUniqueReason(missing, "zero_equity");
        }
      } else if (startDebtMinor !== null) {
        const derived = assertPgBigInt(
          acquisitionCostMinor + purchaseFeesMinor - startDebtMinor,
          "initialEquityOutlay",
        );
        if (derived > 0n) {
          initialEquityOutlay = derived;
        } else {
          addUniqueReason(missing, "non_positive_initial_equity");
        }
      } else {
        addUniqueReason(missing, "missing_equity");
      }
    } else if (startValuation !== null && startDebtMinor !== null) {
      const openingNetEquity = assertPgBigInt(
        startValuation.valueMinor - startDebtMinor,
        "openingNetEquity",
      );
      if (openingNetEquity > 0n) {
        initialEquityOutlay = openingNetEquity;
      } else {
        addUniqueReason(missing, "non_positive_initial_equity");
      }
    } else if (startDebtMinor === null) {
      addUniqueReason(missing, "missing_debt_balance");
    }

    if (initialEquityOutlay !== null) {
      xirrSchedule.push({
        day: clippedFrom,
        minor: -initialEquityOutlay,
        kind: "initial_equity",
      });

      const receiptsList =
        input.datedReceipts !== undefined
          ? input.datedReceipts
          : receivedMinor > 0n
            ? [{ day: effectiveEndInclusive, minor: receivedMinor }]
            : [];
      for (const r of receiptsList) {
        const d = assertIsoDay(r.day);
        if (d < clippedFrom || d > effectiveEndInclusive) continue;
        const m = validateNonNegative(r.minor, "datedReceipts.minor")!;
        if (m > 0n) {
          xirrSchedule.push({ day: d, minor: m, kind: "rent_receipt" });
        }
      }

      const operatingList =
        input.datedOperating !== undefined
          ? input.datedOperating
          : operatingMinor > 0n
            ? [{ day: effectiveEndInclusive, minor: operatingMinor }]
            : [];
      for (const op of operatingList) {
        const d = assertIsoDay(op.day);
        if (d < clippedFrom || d > effectiveEndInclusive) continue;
        const m = validateNonNegative(op.minor, "datedOperating.minor")!;
        if (m > 0n) {
          xirrSchedule.push({ day: d, minor: -m, kind: "operating" });
        }
      }

      // CAPEX counted EXACTLY ONCE
      const capexList =
        input.datedCapex !== undefined
          ? input.datedCapex
          : capexMinor > 0n
            ? [{ day: effectiveEndInclusive, minor: capexMinor }]
            : [];
      for (const cx of capexList) {
        const d = assertIsoDay(cx.day);
        if (d < clippedFrom || d > effectiveEndInclusive) continue;
        const m = validateNonNegative(cx.minor, "datedCapex.minor")!;
        if (m > 0n) {
          xirrSchedule.push({ day: d, minor: -m, kind: "capex" });
        }
      }

      const finFeesList =
        input.datedFinancingFees !== undefined
          ? input.datedFinancingFees
          : financingFeesMinor > 0n
            ? [{ day: effectiveEndInclusive, minor: financingFeesMinor }]
            : [];
      for (const ff of finFeesList) {
        const d = assertIsoDay(ff.day);
        if (d < clippedFrom || d > effectiveEndInclusive) continue;
        const m = validateNonNegative(ff.minor, "datedFinancingFees.minor")!;
        if (m > 0n) {
          xirrSchedule.push({ day: d, minor: -m, kind: "financing_fee" });
        }
      }

      const installmentsList =
        input.datedInstallments !== undefined
          ? input.datedInstallments
          : installmentsMinor > 0n
            ? [{ day: effectiveEndInclusive, minor: installmentsMinor }]
            : [];
      for (const ins of installmentsList) {
        const d = assertIsoDay(ins.day);
        if (d < clippedFrom || d > effectiveEndInclusive) continue;
        const m = validateNonNegative(ins.minor, "datedInstallments.minor")!;
        if (m > 0n) {
          xirrSchedule.push({ day: d, minor: -m, kind: "installment" });
        }
      }

      const taxList =
        input.datedTaxFlows !== undefined
          ? input.datedTaxFlows
          : taxMinor > 0n
            ? [{ day: effectiveEndInclusive, minor: taxMinor }]
            : [];
      for (const txFlow of taxList) {
        const d = assertIsoDay(txFlow.day);
        if (d < clippedFrom || d > effectiveEndInclusive) continue;
        const m = validateNonNegative(txFlow.minor, "datedTaxFlows.minor")!;
        if (m > 0n) {
          xirrSchedule.push({ day: d, minor: -m, kind: "tax" });
        }
      }

      const terminalNetEquity = assertPgBigInt(
        endValuation.valueMinor - endDebtMinor,
        "terminalNetEquity",
      );
      xirrSchedule.push({
        day: effectiveEndInclusive,
        minor: terminalNetEquity,
        kind: "terminal_equity",
      });

      const rawFlows: CashFlow[] = xirrSchedule.map((f) => ({
        day: f.day,
        minor: f.minor,
      }));
      xirrEvaluation = evaluateXirr(rawFlows);
      if (xirrEvaluation.ratio !== null) {
        xirrRatio = xirrEvaluation.ratio;
      } else {
        addUniqueReason(
          missing,
          mapXirrWarningToMissingReason(xirrEvaluation.warning),
        );
      }
    }
  } else if (endDebtMinor === null) {
    addUniqueReason(missing, "missing_debt_balance");
  }

  const value: RentalResult | null =
    noi !== null && principalMinor !== null
      ? {
          noi,
          cf,
          roi,
          cashOnCash,
          xirr: xirrRatio,
          principal: principalMinor,
          valueChange,
        }
      : null;

  const complete =
    missing.length === 0 &&
    value !== null &&
    value.cf !== null &&
    value.roi !== null &&
    value.cashOnCash !== null &&
    value.valueChange !== null &&
    value.xirr !== null;

  return {
    requestedPeriod,
    clippedPeriod,
    isFullYear,
    fullYearsCount,
    taxHiddenInSharedView,
    report: {
      value,
      period: clippedPeriod,
      currency,
      complete,
      missing,
      sources,
      asOf,
      version: RENTAL_PERFORMANCE_CALC_VERSION,
      assumptions,
    },
    components,
    startValuation,
    endValuation,
    xirrSchedule,
    xirrEvaluation,
  };
}

/**
 * Brief pure domain contract: computes `CalculationReport<RentalResult>` with
 * exact `bigint` & reduced `Ratio` arithmetic (zero floating-point math).
 */
export function computeRentalPerformance(
  input: ComputeRentalPerformanceInput,
): CalculationReport<RentalResult> {
  return analyzeRentalPerformance(input).report;
}
