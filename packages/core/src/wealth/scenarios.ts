import {
  assertValidRatio,
  type Day,
  type Id,
  type Ratio,
  ValidationError,
} from "../types.js";
import { schedule } from "./loans.js";

export const SCENARIO_STRATEGIES = [
  "shorten",
  "reduce",
  "EDO",
  "COI",
  "TOS",
  "taxable_etf",
  "ike_etf",
  "ikze_etf",
  "oki_etf",
] as const;

export type Strategy = (typeof SCENARIO_STRATEGIES)[number];

export interface BudgetPath {
  readonly initial: bigint;
  readonly monthly: readonly bigint[];
  readonly release: "cash" | "reinvest";
  readonly coupons: boolean;
  readonly benefits: boolean;
}

export interface ScenarioTaxFlow {
  readonly day: Day;
  readonly kind: string;
  readonly amount: bigint;
}

export interface Scenario {
  readonly kind: Strategy;
  readonly paid: bigint;
  readonly net: bigint;
  readonly real: bigint;
  readonly savedInterest: bigint;
  readonly taxes: readonly ScenarioTaxFlow[];
  readonly liquidOn: Day | null;
  readonly breakEvenBps: bigint | null;
  readonly status?: "complete" | "partial";
  readonly gaps?: readonly string[];
}

export interface EvaluateScenarioOptions {
  readonly kind: Strategy;
  readonly path: BudgetPath;
  readonly start: Day;
  readonly rate: Ratio;
  readonly inflation: Ratio;
  readonly feeBps: bigint;
  readonly loanPrincipal?: bigint;
  readonly loanRate?: Ratio;
  readonly loanTermMonths?: number;
  readonly releaseOn?: Day | null;
  readonly okiQualified?: boolean | null;
  readonly applyTaxes?: boolean;
}

const BPS_DENOM = 10_000n;
const BREAK_EVEN_MIN_BPS = -9_999n;
const BREAK_EVEN_MAX_BPS = 100_000n;
const BREAK_EVEN_COARSE_STEP = 50n;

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
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth0 + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}` as Day;
}

function signOf(x: bigint): -1 | 0 | 1 {
  return x > 0n ? 1 : x < 0n ? -1 : 0;
}

/**
 * Deterministic break-even rate solver on grid [-9999n, 100000n] bp.
 * Returns exact bp where delta(bps) crosses 0 for a monotonic / single-crossing curve,
 * or null if no crossing exists or the crossing is ambiguous (multiple sign changes).
 */
export function breakEven(delta: (bps: bigint) => bigint): bigint | null {
  const samples: Array<{ bps: bigint; val: bigint }> = [];
  for (
    let bps = BREAK_EVEN_MIN_BPS;
    bps <= BREAK_EVEN_MAX_BPS;
    bps += BREAK_EVEN_COARSE_STEP
  ) {
    samples.push({ bps, val: delta(bps) });
  }
  if (samples[samples.length - 1]!.bps !== BREAK_EVEN_MAX_BPS) {
    samples.push({
      bps: BREAK_EVEN_MAX_BPS,
      val: delta(BREAK_EVEN_MAX_BPS),
    });
  }

  // Verify monotonicity across sampled grid & reject flat zero plateaus or multiple crossings
  let trend: -1 | 0 | 1 = 0;
  let allZero = true;
  let signChanges = 0;
  let bracketLo: bigint | null = null;
  let bracketHi: bigint | null = null;
  let exactZeroCount = 0;
  let exactZeroBps: bigint | null = null;
  let prevNonZeroSign: -1 | 1 | null = null;
  let prevNonZeroBps: bigint | null = null;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    if (i > 0) {
      const diff = s.val - samples[i - 1]!.val;
      const stepTrend = signOf(diff);
      if (stepTrend !== 0) {
        if (trend === 0) {
          trend = stepTrend;
        } else if (trend !== stepTrend) {
          // Non-monotonic curve -> ambiguous -> null
          return null;
        }
      }
    }

    const sg = signOf(s.val);
    if (sg !== 0) {
      allZero = false;
      if (prevNonZeroSign !== null && sg !== prevNonZeroSign) {
        signChanges++;
        if (bracketLo === null) {
          bracketLo = prevNonZeroBps!;
          bracketHi = s.bps;
        }
      }
      prevNonZeroSign = sg;
      prevNonZeroBps = s.bps;
    } else {
      exactZeroCount++;
      if (exactZeroBps === null) {
        exactZeroBps = s.bps;
      }
    }
  }

  // Reject flat zero plateau or multiple distinct zeros or multiple sign changes
  if (allZero || signChanges > 1 || exactZeroCount > 1) {
    return null;
  }
  if (signChanges === 0) {
    // Only accept a unique exact zero if the curve actually crosses or touches uniquely with non-zero trend
    return exactZeroCount === 1 && trend !== 0 ? exactZeroBps : null;
  }

  // Single monotonic crossing in [bracketLo, bracketHi] -> integer bisection
  let lo = bracketLo!;
  let hi = bracketHi!;
  let fLo = delta(lo);
  const fHi = delta(hi);
  if (fLo === 0n) return lo;
  if (fHi === 0n) return hi;

  const sLo = signOf(fLo);
  while (lo + 1n < hi) {
    const mid = (lo + hi) / 2n;
    const fMid = delta(mid);
    if (fMid === 0n) return mid;
    if (signOf(fMid) === sLo) {
      lo = mid;
      fLo = fMid;
    } else {
      hi = mid;
    }
  }

  const absLo = fLo < 0n ? -fLo : fLo;
  const fHiEnd = delta(hi);
  const absHi = fHiEnd < 0n ? -fHiEnd : fHiEnd;
  return absLo <= absHi ? lo : hi;
}

function deflateReal(
  nominal: bigint,
  annualInflation: Ratio,
  months: number,
): bigint {
  if (annualInflation.n === 0n || months === 0) return nominal;
  // Compound monthly inflation factor = (1 + annualInflation / 12)^months
  const mDen = annualInflation.d * 12n;
  const mNum = mDen + annualInflation.n;
  if (mNum <= 0n) return nominal;
  let factorNum = 1n;
  let factorDen = 1n;
  // Keep precision bounded by simplifying every 12 months
  for (let i = 0; i < months; i++) {
    factorNum *= mNum;
    factorDen *= mDen;
    if ((i + 1) % 12 === 0 && factorDen > 1_000_000_000_000n) {
      const scale = 1_000_000_000n;
      factorNum = roundHalfUpDiv(factorNum * scale, factorDen);
      factorDen = scale;
    }
  }
  return roundHalfUpDiv(nominal * factorDen, factorNum);
}

export function evaluateDefaultScenario(
  opts: EvaluateScenarioOptions,
): Scenario {
  const { kind, path, start, rate, inflation, feeBps } = opts;
  assertValidRatio(rate);
  assertValidRatio(inflation);
  if (path.initial < 0n) {
    throw new ValidationError("BudgetPath.initial must be >= 0n");
  }
  for (const m of path.monthly) {
    if (m < 0n) {
      throw new ValidationError("BudgetPath.monthly entries must be >= 0n");
    }
  }
  if (feeBps < 0n || feeBps >= BPS_DENOM) {
    throw new ValidationError("feeBps must be between 0n and 9999n");
  }

  const horizonMonths = path.monthly.length;
  const endDay = addMonthsToDay(start, horizonMonths);
  let paid = path.initial;
  for (const m of path.monthly) paid += m;

  const applyTaxes = opts.applyTaxes ?? true;
  const taxes: ScenarioTaxFlow[] = [];
  const gaps: string[] = [];
  let status: "complete" | "partial" = "complete";

  // 1. Loan overpayment strategies: 'shorten' | 'reduce'
  // Evaluated strictly at the SAME comparison end-date (`horizonMonths`) against the baseline schedule!
  if (kind === "shorten" || kind === "reduce") {
    const principal = opts.loanPrincipal ?? 0n;
    const loanRate = opts.loanRate ?? { n: 0n, d: BPS_DENOM };
    const termMonths = Math.max(opts.loanTermMonths ?? horizonMonths, horizonMonths);

    let savedInterest = 0n;
    let net = paid;

    if (principal > 0n && termMonths > 0) {
      const rates = Array.from({ length: termMonths }, () => loanRate);
      const zeroExtras = Array.from({ length: termMonths }, () => 0n);
      const baseSched = schedule(principal, rates, zeroExtras, kind);

      const extras = Array.from({ length: termMonths }, (_, idx) => {
        if (idx === 0) return path.initial + (path.monthly[0] ?? 0n);
        if (idx < horizonMonths) return path.monthly[idx] ?? 0n;
        return 0n;
      });
      const overSched = schedule(principal, rates, extras, kind);

      // Strictly evaluate WITHIN the comparison horizon [0..horizonMonths)
      const hBase = baseSched.slice(0, horizonMonths);
      const hOver = overSched.slice(0, horizonMonths);

      let baseIntHorizon = 0n;
      let overIntHorizon = 0n;
      let releasedCashBalance = 0n;
      let excessBudgetBalance = 0n;
      const reinvestAnnualBps =
        path.release === "reinvest"
          ? roundHalfUpDiv(rate.n * BPS_DENOM, rate.d) - feeBps
          : 0n;

      for (let m = 0; m < horizonMonths; m++) {
        if (path.release === "reinvest" && reinvestAnnualBps !== 0n) {
          if (releasedCashBalance > 0n) {
            releasedCashBalance += roundHalfUpDiv(
              releasedCashBalance * reinvestAnnualBps,
              BPS_DENOM * 12n,
            );
          }
          if (excessBudgetBalance > 0n) {
            excessBudgetBalance += roundHalfUpDiv(
              excessBudgetBalance * reinvestAnnualBps,
              BPS_DENOM * 12n,
            );
          }
        }
        const bRow = hBase[m];
        const oRow = hOver[m];
        if (bRow) baseIntHorizon += bRow.interest;
        if (oRow) overIntHorizon += oRow.interest;

        // Freed installment delta within horizon (when reduce lowers payment or shorten finishes early)
        const baseScheduledPay = bRow ? bRow.principal + bRow.interest : 0n;
        const overScheduledPay = oRow ? oRow.principal + oRow.interest : 0n;
        if (baseScheduledPay > overScheduledPay) {
          releasedCashBalance += baseScheduledPay - overScheduledPay;
        }
        // Any budget exceeding remaining loan principal is kept in cash/reinvested
        const plannedExtra = extras[m] ?? 0n;
        const actualExtra = oRow ? oRow.extra : 0n;
        if (plannedExtra > actualExtra) {
          excessBudgetBalance += plannedExtra - actualExtra;
        }
      }

      savedInterest =
        baseIntHorizon > overIntHorizon ? baseIntHorizon - overIntHorizon : 0n;

      const baseRemAtEnd =
        hBase.length > 0 ? hBase[hBase.length - 1]!.outstanding : 0n;
      const overRemAtEnd =
        hOver.length > 0 ? hOver[hOver.length - 1]!.outstanding : 0n;
      const debtReductionAtEnd =
        baseRemAtEnd > overRemAtEnd ? baseRemAtEnd - overRemAtEnd : 0n;

      // Net value at horizon end = debt reduction achieved by end-date + freed/excess cash held or reinvested
      net = debtReductionAtEnd + releasedCashBalance + excessBudgetBalance;
    }

    const real = deflateReal(net, inflation, horizonMonths);
    return {
      kind,
      paid,
      net,
      real,
      savedInterest,
      taxes,
      liquidOn: endDay,
      breakEvenBps: null,
      status,
      gaps,
    };
  }

  // 2. Polish Treasury Bonds ('EDO' | 'COI' | 'TOS') and ETFs ('taxable_etf' | 'ike_etf' | 'ikze_etf' | 'oki_etf')
  if (kind === "oki_etf" && (opts.okiQualified === null || opts.okiQualified === undefined)) {
    status = "partial";
    gaps.push("OKI_QUALIFICATION_UNKNOWN");
  }

  const effectiveAnnualBps =
    roundHalfUpDiv(rate.n * BPS_DENOM, rate.d) - feeBps;
  let balance = path.initial;
  for (let m = 0; m < horizonMonths; m++) {
    // Monthly growth on opening balance
    if (balance > 0n && effectiveAnnualBps !== 0n) {
      const monthlyGain = roundHalfUpDiv(
        balance * effectiveAnnualBps,
        BPS_DENOM * 12n,
      );
      balance = balance + monthlyGain > 0n ? balance + monthlyGain : 0n;
    }
    balance += path.monthly[m]!;
  }

  // Early redemption fee for Polish retail bonds when horizon < maturity
  if (applyTaxes && (kind === "EDO" || kind === "COI" || kind === "TOS")) {
    const maturityMonths = kind === "EDO" ? 120 : kind === "COI" ? 48 : 36;
    if (horizonMonths < maturityMonths && balance > paid) {
      // Standard PL retail bond early redemption fee (capped at accrued interest):
      // EDO: 2 PLN per 100 PLN bond (200 bp of principal), COI/TOS: 0.70 PLN per 100 PLN (70 bp)
      const feeRateBps = kind === "EDO" ? 200n : 70n;
      const rawRedemptionFee = roundHalfUpDiv(paid * feeRateBps, BPS_DENOM);
      const gain = balance - paid;
      const cappedFee = rawRedemptionFee > gain ? gain : rawRedemptionFee;
      balance -= cappedFee;
    }
  }

  // Tax calculation
  const grossGain = balance > paid ? balance - paid : 0n;
  let taxAmount = 0n;
  if (applyTaxes && grossGain > 0n) {
    if (
      kind === "EDO" ||
      kind === "COI" ||
      kind === "TOS" ||
      kind === "taxable_etf" ||
      (kind === "oki_etf" && opts.okiQualified !== true)
    ) {
      // 19% Belka tax (applied conservatively when OKI qualification is false OR unknown!)
      taxAmount = roundHalfUpDiv(grossGain * 19n, 100n);
      if (taxAmount > 0n) {
        taxes.push({
          day: endDay,
          kind:
            kind === "oki_etf" && opts.okiQualified !== false
              ? "belka_19_provisional_unverified_oki"
              : "belka_19",
          amount: taxAmount,
        });
      }
    } else if (kind === "ike_etf" && opts.releaseOn && endDay < opts.releaseOn) {
      // Early withdrawal from IKE before statutory age -> 19% Belka tax
      taxAmount = roundHalfUpDiv(grossGain * 19n, 100n);
      if (taxAmount > 0n) {
        taxes.push({ day: endDay, kind: "ike_early_belka_19", amount: taxAmount });
      }
    } else if (kind === "ikze_etf") {
      // 10% lump-sum tax on IKZE withdrawal at retirement (or 12%/32% PIT on early exit)
      const ratePct = opts.releaseOn && endDay < opts.releaseOn ? 12n : 10n;
      taxAmount = roundHalfUpDiv(balance * ratePct, 100n);
      if (taxAmount > 0n) {
        taxes.push({
          day: endDay,
          kind: ratePct === 10n ? "ikze_lump_10" : "ikze_early_pit_12",
          amount: taxAmount,
        });
      }
    }
    // ike_etf (at/after releaseOn) and verified oki_etf (okiQualified === true): 0% capital gains tax
  }

  const net = balance > taxAmount ? balance - taxAmount : 0n;
  const real = deflateReal(net, inflation, horizonMonths);
  const liquidOn = opts.releaseOn ?? endDay;

  return {
    kind,
    paid,
    net,
    real,
    savedInterest: 0n,
    taxes,
    liquidOn,
    breakEvenBps: null,
    status,
    gaps,
  };
}

export function compareScenarios(
  path: BudgetPath,
  evaluate: (kind: Strategy, path: BudgetPath, rate: Ratio) => Scenario,
  rate: Ratio,
): Scenario[] {
  assertValidRatio(rate);
  let expectedPaid = path.initial;
  for (const m of path.monthly) expectedPaid += m;

  const results = SCENARIO_STRATEGIES.map((kind) => evaluate(kind, path, rate));
  for (const s of results) {
    if (s.paid !== expectedPaid) {
      throw new ValidationError(
        `Scenario ${s.kind} violated equal-budget invariant: paid=${s.paid.toString()} !== expected=${expectedPaid.toString()}`,
      );
    }
  }
  return results;
}
