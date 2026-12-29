import { assertIsoDay, assertPgBigInt } from "../money.js";
import { type Day, type Ratio, ValidationError } from "../types.js";
import {
  assertAmortizingScheduledPayment,
  computeMonthInterest,
  normalizeMonthlyRate,
} from "./loans.js";

export const PAYOFF_STRATEGIES = ["avalanche", "snowball"] as const;
export type PayoffStrategy = (typeof PAYOFF_STRATEGIES)[number];

const MAX_SIMULATION_MONTHS = 12_000;
const STRATEGY_SET: ReadonlySet<string> = new Set(PAYOFF_STRATEGIES);

export interface Debt {
  readonly id: string;
  readonly name?: string;
  readonly balance: bigint;
  readonly rate: Ratio;
  readonly minPayment: bigint;
}

export interface DebtMonthStep {
  readonly month: number;
  readonly openingBalance: bigint;
  readonly interest: bigint;
  readonly scheduledPrincipal: bigint;
  readonly extraPrincipal: bigint;
  readonly principal: bigint;
  readonly payment: bigint;
  readonly outstanding: bigint;
  readonly rolledFromOtherDebts: bigint;
}

export interface DebtPayoffTimeline {
  readonly debtId: string;
  readonly name: string;
  readonly initialBalance: bigint;
  readonly rate: Ratio;
  readonly minPayment: bigint;
  readonly payoffMonth: number;
  readonly totalInterest: bigint;
  readonly totalPrincipal: bigint;
  readonly totalExtra: bigint;
  readonly totalPaid: bigint;
  readonly finalOutstanding: bigint;
  readonly steps: readonly DebtMonthStep[];
}

export interface PayoffMonthAllocation {
  readonly debtId: string;
  readonly name: string;
  readonly openingBalance: bigint;
  readonly interest: bigint;
  readonly scheduledPrincipal: bigint;
  readonly extraPrincipal: bigint;
  readonly payment: bigint;
  readonly outstanding: bigint;
}

export interface PayoffMonthSummary {
  readonly month: number;
  readonly totalPayment: bigint;
  readonly totalInterest: bigint;
  readonly totalPrincipal: bigint;
  readonly totalExtra: bigint;
  readonly rolloverPool: bigint;
  readonly totalOutstanding: bigint;
  readonly allocations: readonly PayoffMonthAllocation[];
}

export interface PayoffPlan {
  readonly strategy: PayoffStrategy;
  readonly extraMonthly: bigint;
  readonly months: number;
  readonly totalInterest: bigint;
  readonly totalPrincipal: bigint;
  readonly totalPaid: bigint;
  readonly interestSaved: bigint;
  readonly baselineMonths: number;
  readonly baselineTotalInterest: bigint;
  readonly monthsSaved: number;
  readonly timeline: readonly DebtPayoffTimeline[];
  readonly monthly: readonly PayoffMonthSummary[];
}

export interface DebtPayoffComparison {
  readonly extraMonthly: bigint;
  readonly baselineMonths: number;
  readonly baselineTotalInterest: bigint;
  readonly avalanche: PayoffPlan;
  readonly snowball: PayoffPlan;
  readonly interestDelta: bigint;
  readonly monthsDelta: number;
  readonly recommendedStrategy: PayoffStrategy;
}

interface NormalizedDebt {
  readonly id: string;
  readonly name: string;
  readonly initialBalance: bigint;
  readonly rate: Ratio;
  readonly minPayment: bigint;
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a <= b ? a : b;
}

function compareRatesDesc(a: Ratio, b: Ratio): number {
  const lhs = b.n * a.d;
  const rhs = a.n * b.d;
  if (lhs > rhs) return 1;
  if (lhs < rhs) return -1;
  return 0;
}

export function isPayoffStrategy(value: unknown): value is PayoffStrategy {
  return typeof value === "string" && STRATEGY_SET.has(value);
}

function validateAndNormalizeDebts(
  debts: readonly Debt[],
  extraMonthly: bigint,
): { readonly debts: NormalizedDebt[]; readonly extraMonthly: bigint } {
  if (!Array.isArray(debts)) {
    throw new TypeError("debts must be an array");
  }
  if (typeof extraMonthly !== "bigint") {
    throw new TypeError("extraMonthly must be a bigint");
  }
  assertPgBigInt(extraMonthly, "extraMonthly");
  if (extraMonthly < 0n) {
    throw new ValidationError("extraMonthly cannot be negative", {
      code: "INVALID_EXTRA_PAYMENT",
    });
  }

  const seenIds = new Set<string>();
  const normalized: NormalizedDebt[] = [];

  for (let i = 0; i < debts.length; i += 1) {
    const d = debts[i];
    if (!d || typeof d.id !== "string" || d.id.trim().length === 0) {
      throw new ValidationError(`debts[${i}].id must be a non-empty string`, {
        code: "INVALID_DEBT",
      });
    }
    const id = d.id.trim();
    if (seenIds.has(id)) {
      throw new ValidationError(`Duplicate debt id "${id}"`, {
        code: "DUPLICATE_DEBT_ID",
      });
    }
    seenIds.add(id);

    if (typeof d.balance !== "bigint" || typeof d.minPayment !== "bigint") {
      throw new TypeError(`Debt "${id}" balance and minPayment must be bigint`);
    }
    assertPgBigInt(d.balance, `debt(${id}).balance`);
    assertPgBigInt(d.minPayment, `debt(${id}).minPayment`);
    if (d.balance < 0n) {
      throw new ValidationError(`Debt "${id}" balance cannot be negative`, {
        code: "INVALID_DEBT_BALANCE",
      });
    }
    if (d.minPayment < 0n) {
      throw new ValidationError(`Debt "${id}" minPayment cannot be negative`, {
        code: "INVALID_DEBT_MIN_PAYMENT",
      });
    }

    const rate = normalizeMonthlyRate(d.rate);
    assertAmortizingScheduledPayment(d.balance, rate, d.minPayment);

    normalized.push({
      id,
      name:
        typeof d.name === "string" && d.name.trim().length > 0
          ? d.name.trim()
          : id,
      initialBalance: d.balance,
      rate,
      minPayment: d.minPayment,
    });
  }

  return { debts: normalized, extraMonthly };
}

function computeBaselineMinimums(debts: readonly NormalizedDebt[]): {
  readonly baselineMonths: number;
  readonly baselineTotalInterest: bigint;
} {
  let maxMonths = 0;
  let totalInterest = 0n;

  for (const debt of debts) {
    if (debt.initialBalance === 0n) continue;
    let bal = debt.initialBalance;
    let months = 0;
    while (bal > 0n) {
      months += 1;
      if (months > MAX_SIMULATION_MONTHS) {
        throw new ValidationError(
          `Debt "${debt.id}" payoff exceeds maximum simulation horizon (${MAX_SIMULATION_MONTHS} months)`,
          { code: "DEBT_PAYOFF_HORIZON_EXCEEDED" },
        );
      }
      const interest = computeMonthInterest(bal, debt.rate);
      const payment = minBigInt(debt.minPayment, bal + interest);
      const principal = payment - interest;
      if (principal <= 0n) {
        throw new ValidationError(
          `Debt "${debt.id}" does not amortize under minimum payment`,
          { code: "DEBT_AMORTIZATION_STALLED" },
        );
      }
      totalInterest = assertPgBigInt(
        totalInterest + interest,
        "baseline totalInterest",
      );
      bal -= principal;
    }
    if (months > maxMonths) {
      maxMonths = months;
    }
  }

  return { baselineMonths: maxMonths, baselineTotalInterest: totalInterest };
}

function sortActiveDebtIndices(
  states: ReadonlyArray<{
    readonly debt: NormalizedDebt;
    readonly opening: bigint;
  }>,
  activeIndices: number[],
  strategy: PayoffStrategy,
): number[] {
  return [...activeIndices].sort((ia, ib) => {
    const a = states[ia]!;
    const b = states[ib]!;
    if (strategy === "avalanche") {
      const rateCmp = compareRatesDesc(a.debt.rate, b.debt.rate);
      if (rateCmp !== 0) return rateCmp;
      if (a.opening < b.opening) return -1;
      if (a.opening > b.opening) return 1;
      return a.debt.id.localeCompare(b.debt.id);
    }

    // snowball: lowest remaining balance first, tie-break highest rate then id
    if (a.opening < b.opening) return -1;
    if (a.opening > b.opening) return 1;
    const rateCmp = compareRatesDesc(a.debt.rate, b.debt.rate);
    if (rateCmp !== 0) return rateCmp;
    return a.debt.id.localeCompare(b.debt.id);
  });
}

/**
 * Simulates multi-debt payoff using `"avalanche"` (highest monthly interest rate
 * first) or `"snowball"` (smallest remaining balance first), automatically
 * rolling freed minimum installments of paid-off debts into the extra pool
 * attacking the next priority debt while conserving principal to the exact minor unit.
 */
export function planDebtPayoff(
  debts: readonly Debt[],
  extraMonthly: bigint,
  strategy: PayoffStrategy,
): PayoffPlan {
  if (!isPayoffStrategy(strategy)) {
    throw new ValidationError(
      `Invalid payoff strategy "${String(strategy)}"; expected "avalanche" or "snowball"`,
      { code: "INVALID_PAYOFF_STRATEGY" },
    );
  }

  const normalized = validateAndNormalizeDebts(debts, extraMonthly);
  const baseline = computeBaselineMinimums(normalized.debts);

  const states = normalized.debts.map((debt) => ({
    debt,
    opening: debt.initialBalance,
    payoffMonth: 0,
    totalInterest: 0n,
    totalPrincipal: 0n,
    totalExtra: 0n,
    totalPaid: 0n,
    steps: [] as DebtMonthStep[],
  }));

  const activeStartMinBudget = states.reduce(
    (sum, s) =>
      s.debt.initialBalance > 0n
        ? assertPgBigInt(sum + s.debt.minPayment, "min payment sum")
        : sum,
    0n,
  );
  const totalMonthlyBudget = assertPgBigInt(
    activeStartMinBudget + normalized.extraMonthly,
    "totalMonthlyBudget",
  );

  const monthly: PayoffMonthSummary[] = [];
  let month = 0;
  let totalInterest = 0n;
  let totalPrincipal = 0n;
  let totalPaid = 0n;

  while (states.some((s) => s.opening > 0n)) {
    month += 1;
    if (month > MAX_SIMULATION_MONTHS) {
      throw new ValidationError(
        `Debt payoff plan exceeds maximum horizon (${MAX_SIMULATION_MONTHS} months)`,
        { code: "DEBT_PAYOFF_HORIZON_EXCEEDED" },
      );
    }

    const activeIndices: number[] = [];
    let freedBeforeMonth = 0n;

    for (let idx = 0; idx < states.length; idx += 1) {
      const st = states[idx]!;
      if (st.opening > 0n) {
        activeIndices.push(idx);
      } else if (st.debt.initialBalance > 0n) {
        freedBeforeMonth = assertPgBigInt(
          freedBeforeMonth + st.debt.minPayment,
          "freedBeforeMonth",
        );
      }
    }

    // Step A: Charge interest from opening balance and apply scheduled minimum on every active debt
    const interests = new Map<number, bigint>();
    const schedPrincipals = new Map<number, bigint>();
    const afterScheds = new Map<number, bigint>();
    let sumSchedPayments = 0n;
    let freedSameMonth = 0n;

    for (const idx of activeIndices) {
      const st = states[idx]!;
      const interest = computeMonthInterest(st.opening, st.debt.rate);
      const due = assertPgBigInt(st.opening + interest, "debt due");
      const schedTotal = minBigInt(st.debt.minPayment, due);
      const schedPrincipal = schedTotal - interest;
      const afterSched = st.opening - schedPrincipal;

      interests.set(idx, interest);
      schedPrincipals.set(idx, schedPrincipal);
      afterScheds.set(idx, afterSched);
      sumSchedPayments = assertPgBigInt(
        sumSchedPayments + schedTotal,
        "sumSchedPayments",
      );
      if (schedTotal < st.debt.minPayment) {
        freedSameMonth = assertPgBigInt(
          freedSameMonth + (st.debt.minPayment - schedTotal),
          "freedSameMonth",
        );
      }
    }

    // Step B: Attack priority debts with extraMonthly + freed minimum rollover pool
    const totalRolledPool = assertPgBigInt(
      freedBeforeMonth + freedSameMonth,
      "totalRolledPool",
    );
    let poolRemaining = assertPgBigInt(
      totalMonthlyBudget - sumSchedPayments,
      "poolRemaining",
    );
    let rolledRemaining = totalRolledPool;

    const ordered = sortActiveDebtIndices(states, activeIndices, strategy);
    const extras = new Map<number, bigint>();
    const rolledUsed = new Map<number, bigint>();

    for (const idx of ordered) {
      if (poolRemaining <= 0n) break;
      const remainingPrincipal = afterScheds.get(idx) ?? 0n;
      if (remainingPrincipal <= 0n) continue;

      const extraApplied = minBigInt(poolRemaining, remainingPrincipal);
      poolRemaining -= extraApplied;
      const rolledPortion = minBigInt(extraApplied, rolledRemaining);
      rolledRemaining -= rolledPortion;

      extras.set(idx, extraApplied);
      rolledUsed.set(idx, rolledPortion);
    }

    // Step C: Finalize balances and record monthly step & summary
    let monthTotalPayment = 0n;
    let monthTotalInterest = 0n;
    let monthTotalPrincipal = 0n;
    let monthTotalExtra = 0n;
    let monthTotalOutstanding = 0n;
    const allocations: PayoffMonthAllocation[] = [];

    for (const idx of activeIndices) {
      const st = states[idx]!;
      const openingBalance = st.opening;
      const interest = interests.get(idx)!;
      const scheduledPrincipal = schedPrincipals.get(idx)!;
      const extraPrincipal = extras.get(idx) ?? 0n;
      const principal = assertPgBigInt(
        scheduledPrincipal + extraPrincipal,
        "debt month principal",
      );
      const payment = assertPgBigInt(
        interest + principal,
        "debt month payment",
      );
      const outstanding = openingBalance - principal;
      const rolledFromOtherDebts = rolledUsed.get(idx) ?? 0n;

      st.steps.push({
        month,
        openingBalance,
        interest,
        scheduledPrincipal,
        extraPrincipal,
        principal,
        payment,
        outstanding,
        rolledFromOtherDebts,
      });

      st.totalInterest = assertPgBigInt(
        st.totalInterest + interest,
        "debt totalInterest",
      );
      st.totalPrincipal = assertPgBigInt(
        st.totalPrincipal + principal,
        "debt totalPrincipal",
      );
      st.totalExtra = assertPgBigInt(
        st.totalExtra + extraPrincipal,
        "debt totalExtra",
      );
      st.totalPaid = assertPgBigInt(st.totalPaid + payment, "debt totalPaid");
      st.opening = outstanding;
      if (outstanding === 0n) {
        st.payoffMonth = month;
      }

      monthTotalPayment = assertPgBigInt(
        monthTotalPayment + payment,
        "monthTotalPayment",
      );
      monthTotalInterest = assertPgBigInt(
        monthTotalInterest + interest,
        "monthTotalInterest",
      );
      monthTotalPrincipal = assertPgBigInt(
        monthTotalPrincipal + principal,
        "monthTotalPrincipal",
      );
      monthTotalExtra = assertPgBigInt(
        monthTotalExtra + extraPrincipal,
        "monthTotalExtra",
      );
      monthTotalOutstanding = assertPgBigInt(
        monthTotalOutstanding + outstanding,
        "monthTotalOutstanding",
      );

      allocations.push({
        debtId: st.debt.id,
        name: st.debt.name,
        openingBalance,
        interest,
        scheduledPrincipal,
        extraPrincipal,
        payment,
        outstanding,
      });
    }

    totalInterest = assertPgBigInt(
      totalInterest + monthTotalInterest,
      "plan totalInterest",
    );
    totalPrincipal = assertPgBigInt(
      totalPrincipal + monthTotalPrincipal,
      "plan totalPrincipal",
    );
    totalPaid = assertPgBigInt(totalPaid + monthTotalPayment, "plan totalPaid");

    monthly.push({
      month,
      totalPayment: monthTotalPayment,
      totalInterest: monthTotalInterest,
      totalPrincipal: monthTotalPrincipal,
      totalExtra: monthTotalExtra,
      rolloverPool: totalRolledPool,
      totalOutstanding: monthTotalOutstanding,
      allocations,
    });
  }

  const timeline: DebtPayoffTimeline[] = states.map((st) => ({
    debtId: st.debt.id,
    name: st.debt.name,
    initialBalance: st.debt.initialBalance,
    rate: st.debt.rate,
    minPayment: st.debt.minPayment,
    payoffMonth: st.payoffMonth,
    totalInterest: st.totalInterest,
    totalPrincipal: st.totalPrincipal,
    totalExtra: st.totalExtra,
    totalPaid: st.totalPaid,
    finalOutstanding: st.opening,
    steps: st.steps,
  }));

  const interestSaved = assertPgBigInt(
    baseline.baselineTotalInterest - totalInterest,
    "interestSaved",
  );
  const monthsSaved = baseline.baselineMonths - month;

  return {
    strategy,
    extraMonthly: normalized.extraMonthly,
    months: month,
    totalInterest,
    totalPrincipal,
    totalPaid,
    interestSaved,
    baselineMonths: baseline.baselineMonths,
    baselineTotalInterest: baseline.baselineTotalInterest,
    monthsSaved,
    timeline,
    monthly,
  };
}

/**
 * Computes both `"avalanche"` and `"snowball"` payoff plans against the exact
 * same debt set and extra monthly budget, returning comparative savings.
 */
export function compareDebtPayoff(
  debts: readonly Debt[],
  extraMonthly: bigint,
): DebtPayoffComparison {
  const avalanche = planDebtPayoff(debts, extraMonthly, "avalanche");
  const snowball = planDebtPayoff(debts, extraMonthly, "snowball");

  const interestDelta = assertPgBigInt(
    snowball.totalInterest - avalanche.totalInterest,
    "interestDelta",
  );
  const monthsDelta = snowball.months - avalanche.months;
  const recommendedStrategy: PayoffStrategy =
    avalanche.totalInterest <= snowball.totalInterest ? "avalanche" : "snowball";

  return {
    extraMonthly,
    baselineMonths: avalanche.baselineMonths,
    baselineTotalInterest: avalanche.baselineTotalInterest,
    avalanche,
    snowball,
    interestDelta,
    monthsDelta,
    recommendedStrategy,
  };
}

/**
 * Adds `months` non-negative calendar months to an ISO `YYYY-MM-DD` date,
 * clamping the day-of-month to the target month's length (e.g. Jan 31 + 1m -> Feb 28/29).
 */
export function addMonthsToIsoDay(day: Day, months: number): Day {
  const normalized = assertIsoDay(day);
  if (!Number.isInteger(months) || months < 0 || months > MAX_SIMULATION_MONTHS) {
    throw new ValidationError(
      `months must be an integer between 0 and ${MAX_SIMULATION_MONTHS}`,
      { code: "INVALID_MONTH_OFFSET" },
    );
  }
  if (months === 0) {
    return normalized;
  }
  const [yStr, mStr, dStr] = normalized.split("-") as [string, string, string];
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const totalMonths = y * 12 + (m - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const clampedDay = Math.min(d, maxDay);
  const yyyy = String(targetYear).padStart(4, "0");
  const mm = String(targetMonth).padStart(2, "0");
  const dd = String(clampedDay).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}` as Day;
}
