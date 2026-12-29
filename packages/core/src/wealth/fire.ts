import {
  assertValidRatio,
  type Day,
  type Id,
  type Ratio,
  ValidationError,
} from "../types.js";
import type { PortfolioTaxWrapper } from "./trades.js";

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function assertIsoDay(day: string): Day {
  const m = ISO_DAY_RE.exec(day);
  if (!m) {
    throw new ValidationError(`Invalid ISO day: ${day}`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new ValidationError(`Invalid calendar date: ${day}`);
  }
  return day as Day;
}

export const FIRE_PRESETS = [
  "base",
  "cautious",
  "optimistic",
  "custom",
  "stress",
] as const;
export type FirePreset = (typeof FIRE_PRESETS)[number];

export interface FireMonth {
  readonly income: bigint;
  readonly expense: bigint;
  readonly debt: bigint;
  readonly contribution: bigint;
  readonly pension: bigint;
  readonly growth: Ratio;
  readonly inflation: Ratio;
  readonly tax: bigint;
  readonly fees: bigint;
}

export interface FireAccount {
  readonly id?: Id;
  readonly kind: PortfolioTaxWrapper;
  readonly value: bigint;
  readonly available: Day;
}

export interface FireInput {
  readonly preset: FirePreset;
  readonly start: Day;
  readonly annualGap: bigint;
  readonly withdrawal: Ratio;
  readonly accounts: readonly FireAccount[];
  readonly months: readonly FireMonth[];
  readonly stressMonth?: number;
  readonly stressDrop?: Ratio;
  readonly presetReturnDelta?: Ratio;
}

export interface FireResult {
  readonly target: bigint;
  readonly coverage: Ratio | null;
  readonly goalYear: number | null;
  readonly extraMonthly: bigint | null;
  readonly bridge: bigint;
  readonly depletion: Day | null;
  readonly nominal: readonly bigint[];
  readonly real: readonly bigint[];
  readonly debtFreeDay: Day | null;
  readonly assumptions: readonly string[];
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function simplifyRatio(n: bigint, d: bigint): Ratio {
  if (d <= 0n) {
    throw new ValidationError("Ratio denominator must be positive");
  }
  const g = gcdBigInt(n, d);
  return { n: n / g, d: d / g };
}

function roundHalfUpDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new ValidationError("Divisor must be positive");
  if (a >= 0n) return (a + b / 2n) / b;
  return -((-a + b / 2n) / b);
}

function addMonthsToDay(start: Day, offsetMonths: number): Day {
  const [yStr, mStr, dStr] = start.split("-");
  const year = Number(yStr);
  const month0 = Number(mStr) - 1;
  const day = Number(dStr);
  const totalMonths = year * 12 + month0 + offsetMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth0 = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth0 + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);
  const yyyy = String(targetYear).padStart(4, "0");
  const mm = String(targetMonth0 + 1).padStart(2, "0");
  const dd = String(clampedDay).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}` as Day;
}

function addRatios(a: Ratio, b: Ratio): Ratio {
  return simplifyRatio(a.n * b.d + b.n * a.d, a.d * b.d);
}

function mulRatios(a: Ratio, b: Ratio): Ratio {
  return simplifyRatio(a.n * b.n, a.d * b.d);
}

interface SimRun {
  readonly bridge: bigint;
  readonly depletion: Day | null;
  readonly nominal: readonly bigint[];
  readonly real: readonly bigint[];
  readonly goalYear: number | null;
  readonly debtFreeDay: Day | null;
}

function runSingleFirePass(
  input: FireInput,
  target: bigint,
  extraMonthly: bigint,
): SimRun {
  // Clone accounts and ensure a liquid taxable bucket exists BEFORE sorting by (available ASC, id ASC)
  const accounts = input.accounts.map((a, idx) => ({
    id: a.id ?? `acc-${String(idx).padStart(4, "0")}`,
    kind: a.kind,
    value: a.value,
    available: a.available,
  }));

  let surplusBucket = accounts.find(
    (a) => a.kind === "taxable" && a.available <= input.start,
  );
  if (!surplusBucket) {
    surplusBucket = {
      id: "__liquid_surplus__",
      kind: "taxable",
      value: 0n,
      available: input.start,
    };
    accounts.push(surplusBucket);
  }

  accounts.sort((a, b) => {
    if (a.available !== b.available) {
      return a.available < b.available ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  let cumInfNum = 1n;
  let cumInfDen = 1n;
  let bridge = 0n;
  let depletion: Day | null = null;
  let lastDebtMonthIdx = -1;

  const nominal: bigint[] = [];
  const real: bigint[] = [];

  for (let m = 0; m < input.months.length; m++) {
    const month = input.months[m]!;
    const monthDay = addMonthsToDay(input.start, m);

    if (month.debt > 0n) {
      lastDebtMonthIdx = m;
    }

    // Effective monthly growth (apply explicit preset delta for cautious/optimistic)
    let effGrowth = month.growth;
    if (
      (input.preset === "cautious" || input.preset === "optimistic") &&
      input.presetReturnDelta
    ) {
      effGrowth = addRatios(effGrowth, input.presetReturnDelta);
    }

    // 1. Apply growth on opening balances
    for (const acc of accounts) {
      if (acc.value > 0n && effGrowth.n !== 0n) {
        const gain = roundHalfUpDiv(acc.value * effGrowth.n, effGrowth.d);
        acc.value = acc.value + gain > 0n ? acc.value + gain : 0n;
      }
    }

    // 2. Apply explicit stress shock if this is the configured stressMonth
    if (
      input.preset === "stress" &&
      input.stressMonth === m &&
      input.stressDrop
    ) {
      for (const acc of accounts) {
        if (acc.value > 0n) {
          const drop = roundHalfUpDiv(
            acc.value * input.stressDrop.n,
            input.stressDrop.d,
          );
          acc.value = acc.value > drop ? acc.value - drop : 0n;
        }
      }
    }

    // 3. Net cashflow after fees, taxes, expenses, debt, income, pension, contributions + extraMonthly
    const netFlow =
      month.income +
      month.pension +
      month.contribution +
      extraMonthly -
      month.expense -
      month.debt -
      month.tax -
      month.fees;

    if (netFlow > 0n) {
      surplusBucket.value += netFlow;
    } else if (netFlow < 0n) {
      let need = -netFlow;
      for (const acc of accounts) {
        if (need <= 0n) break;
        if (acc.available > monthDay) continue;
        if (acc.value <= 0n) continue;
        const take = acc.value >= need ? need : acc.value;
        acc.value -= take;
        need -= take;
      }
      if (need > 0n) {
        bridge += need;
        if (depletion === null) {
          depletion = monthDay;
        }
      }
    }

    // 4. Accumulate inflation factor: factor *= (1 + inflation)
    const infFactor = {
      n: month.inflation.d + month.inflation.n,
      d: month.inflation.d,
    };
    const nextInf = mulRatios({ n: cumInfNum, d: cumInfDen }, infFactor);
    cumInfNum = nextInf.n;
    cumInfDen = nextInf.d;

    let totalNom = 0n;
    for (const acc of accounts) {
      totalNom += acc.value;
    }
    const totalReal =
      cumInfNum > 0n ? roundHalfUpDiv(totalNom * cumInfDen, cumInfNum) : totalNom;

    nominal.push(totalNom);
    real.push(totalReal);
  }

  // First year of durable coverage: first month index m where for ALL k >= m, real[k] >= target
  let goalYear: number | null = null;
  if (target > 0n && real.length > 0 && real[real.length - 1]! >= target) {
    let durableStart = real.length - 1;
    while (durableStart > 0 && real[durableStart - 1]! >= target) {
      durableStart--;
    }
    const goalDay = addMonthsToDay(input.start, durableStart);
    goalYear = Number(goalDay.slice(0, 4));
  } else if (target === 0n && real.length > 0) {
    goalYear = Number(input.start.slice(0, 4));
  }

  const debtFreeDay =
    lastDebtMonthIdx >= 0
      ? addMonthsToDay(input.start, lastDebtMonthIdx + 1)
      : null;

  return {
    bridge,
    depletion,
    nominal,
    real,
    goalYear,
    debtFreeDay,
  };
}

function validateFireInput(input: FireInput): void {
  if (!FIRE_PRESETS.includes(input.preset)) {
    throw new ValidationError(`Invalid FIRE preset: ${String(input.preset)}`);
  }
  assertIsoDay(input.start);
  if (typeof input.annualGap !== "bigint" || input.annualGap < 0n) {
    throw new ValidationError("annualGap must be a non-negative bigint");
  }
  assertValidRatio(input.withdrawal);
  if (input.withdrawal.n <= 0n) {
    throw new ValidationError("withdrawal rate must be strictly positive");
  }
  if (!Array.isArray(input.months) || input.months.length === 0) {
    throw new ValidationError("At least one projection month is required");
  }
  if (input.months.length > 600) {
    throw new ValidationError("Projection horizon cannot exceed 600 months");
  }

  // Preset-specific explicit assumption guards (never invent default returns/drops)
  if (input.preset === "stress") {
    if (
      input.stressMonth === undefined ||
      !Number.isInteger(input.stressMonth) ||
      input.stressMonth < 0 ||
      input.stressMonth >= input.months.length ||
      !input.stressDrop
    ) {
      throw new ValidationError(
        "Stress preset requires explicit stressMonth and stressDrop",
        { code: "MISSING_STRESS_PARAMETERS" },
      );
    }
    assertValidRatio(input.stressDrop);
    if (input.stressDrop.n <= 0n || input.stressDrop.n > input.stressDrop.d) {
      throw new ValidationError("stressDrop must be in (0, 1]");
    }
  }
  if (input.preset === "cautious" || input.preset === "optimistic") {
    if (!input.presetReturnDelta) {
      throw new ValidationError(
        `Preset '${input.preset}' requires explicit presetReturnDelta from user`,
        { code: "MISSING_PRESET_DELTA" },
      );
    }
    assertValidRatio(input.presetReturnDelta);
  }

  for (const acc of input.accounts) {
    assertIsoDay(acc.available);
    if (typeof acc.value !== "bigint" || acc.value < 0n) {
      throw new ValidationError("Account value must be >= 0n");
    }
  }

  for (const m of input.months) {
    assertValidRatio(m.growth);
    assertValidRatio(m.inflation);
    if (m.inflation.d + m.inflation.n <= 0n) {
      throw new ValidationError("Monthly inflation factor (1 + inflation) must be > 0");
    }
    if (
      m.income < 0n ||
      m.expense < 0n ||
      m.debt < 0n ||
      m.contribution < 0n ||
      m.pension < 0n ||
      m.tax < 0n ||
      m.fees < 0n
    ) {
      throw new ValidationError("Monthly cashflow fields must be >= 0n");
    }
  }
}

export function simulateFire(input: FireInput): FireResult {
  validateFireInput(input);

  // Target = annualGap / withdrawal (rounded half-up)
  const target =
    input.annualGap > 0n
      ? roundHalfUpDiv(input.annualGap * input.withdrawal.d, input.withdrawal.n)
      : 0n;

  let initialWealth = 0n;
  for (const acc of input.accounts) {
    initialWealth += acc.value;
  }

  const coverage: Ratio | null =
    target > 0n ? simplifyRatio(initialWealth, target) : null;

  const baseRun = runSingleFirePass(input, target, 0n);

  // Compute minimum extraMonthly via integer bisection (in groszy) to reach target at horizon with bridge === 0n
  let extraMonthly: bigint | null = null;
  const horizonGoalMet = (run: SimRun): boolean => {
    const finalReal = run.real[run.real.length - 1] ?? 0n;
    return run.bridge === 0n && finalReal >= target;
  };

  if (horizonGoalMet(baseRun)) {
    extraMonthly = 0n;
  } else {
    // Exponential search for upper bound, capped at 10^14 minor units/month
    const MAX_EXTRA = 100_000_000_000_000n;
    let lo = 0n;
    let hi = target > 0n ? target : 100_000n;
    if (hi > MAX_EXTRA) hi = MAX_EXTRA;

    while (hi < MAX_EXTRA && !horizonGoalMet(runSingleFirePass(input, target, hi))) {
      lo = hi;
      hi = hi * 2n;
      if (hi > MAX_EXTRA) hi = MAX_EXTRA;
    }

    if (horizonGoalMet(runSingleFirePass(input, target, hi))) {
      // Exact bisection over groszy
      while (lo + 1n < hi) {
        const mid = (lo + hi) / 2n;
        if (horizonGoalMet(runSingleFirePass(input, target, mid))) {
          hi = mid;
        } else {
          lo = mid;
        }
      }
      extraMonthly = hi;
    } else {
      extraMonthly = null;
    }
  }

  const assumptions: string[] = [
    `preset=${input.preset}`,
    `withdrawal=${input.withdrawal.n.toString()}/${input.withdrawal.d.toString()}`,
    `horizonMonths=${input.months.length}`,
    "Withdrawal rate and return assumptions are user-provided and not guaranteed.",
  ];
  if (input.preset === "stress" && input.stressMonth !== undefined && input.stressDrop) {
    assumptions.push(
      `stressMonth=${input.stressMonth},stressDrop=${input.stressDrop.n.toString()}/${input.stressDrop.d.toString()}`,
    );
  }

  return {
    target,
    coverage,
    goalYear: baseRun.goalYear,
    extraMonthly,
    bridge: baseRun.bridge,
    depletion: baseRun.depletion,
    nominal: baseRun.nominal,
    real: baseRun.real,
    debtFreeDay: baseRun.debtFreeDay,
    assumptions,
  };
}
