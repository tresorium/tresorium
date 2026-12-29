import { type Id, ValidationError } from "../types.js";

export const REBALANCE_OBJECTIVES = ["squared", "proportional"] as const;
export type RebalanceObjective = (typeof REBALANCE_OBJECTIVES)[number];

export const PORTFOLIO_PLAN_AXES = [
  "asset_class",
  "instrument",
  "currency",
  "region",
] as const;
export type PortfolioPlanAxis = (typeof PORTFOLIO_PLAN_AXES)[number];

export const REBALANCE_BPS_TOTAL = 10_000n;
export const REBALANCE_MAX_BNB_STATES = 100_000;

export interface Target {
  readonly id: Id;
  readonly current: bigint;
  readonly bps: bigint;
  readonly lotCost: bigint;
  readonly fee: bigint;
  readonly feeBps: bigint;
}

export interface RebalanceInput {
  readonly targets: readonly Target[];
  readonly cash: bigint;
  readonly objective: RebalanceObjective;
}

export interface Allocation {
  readonly buys: readonly bigint[];
  readonly fees: bigint;
  readonly unused: bigint;
  readonly drift: readonly bigint[];
  readonly extra: bigint | null;
  readonly approximate: boolean;
  readonly statesExplored: number;
  readonly extraUnconstrained: bigint | null;
  readonly extraExplanation: string | null;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) {
    throw new ValidationError("Divisor must be positive");
  }
  if (a <= 0n) return 0n;
  return (a + b - 1n) / b;
}

function roundHalfUpDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) {
    throw new ValidationError("Divisor must be positive");
  }
  if (a >= 0n) {
    return (a + b / 2n) / b;
  }
  return -((-a + b / 2n) / b);
}

export function computeBuyFee(target: Target, buy: bigint): bigint {
  if (buy <= 0n) return 0n;
  const pctFee =
    target.feeBps > 0n
      ? ceilDiv(buy * target.feeBps, REBALANCE_BPS_TOTAL)
      : 0n;
  return target.fee + pctFee;
}

function maxAffordableLots(target: Target, remCash: bigint): bigint {
  if (remCash <= 0n) return 0n;
  if (target.lotCost + computeBuyFee(target, target.lotCost) > remCash) {
    return 0n;
  }
  // Upper bound ignoring percentage fee
  let hi = (remCash - target.fee) / target.lotCost;
  if (hi <= 0n) return 0n;
  if (hi * target.lotCost + computeBuyFee(target, hi * target.lotCost) <= remCash) {
    return hi;
  }
  // Binary search for exact maximum k
  let lo = 1n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    const buy = mid * target.lotCost;
    if (buy + computeBuyFee(target, buy) <= remCash) {
      lo = mid;
    } else {
      hi = mid - 1n;
    }
  }
  return lo;
}

function validateRebalanceInput(input: RebalanceInput): void {
  if (!input || !Array.isArray(input.targets) || input.targets.length === 0) {
    throw new ValidationError("At least one target is required");
  }
  if (typeof input.cash !== "bigint" || input.cash < 0n) {
    throw new ValidationError("cash must be a non-negative bigint");
  }
  if (input.objective !== "squared" && input.objective !== "proportional") {
    throw new ValidationError(
      `Unsupported objective: ${String(input.objective)}`,
    );
  }
  const seenIds = new Set<string>();
  let bpsSum = 0n;
  for (const t of input.targets) {
    if (!t.id || typeof t.id !== "string" || t.id.trim().length === 0) {
      throw new ValidationError("Target id must be a non-empty string");
    }
    if (seenIds.has(t.id)) {
      throw new ValidationError(`Duplicate target id: ${t.id}`);
    }
    seenIds.add(t.id);
    if (typeof t.current !== "bigint" || t.current < 0n) {
      throw new ValidationError(`Target ${t.id}: current must be >= 0n`);
    }
    if (
      typeof t.bps !== "bigint" ||
      t.bps < 0n ||
      t.bps > REBALANCE_BPS_TOTAL
    ) {
      throw new ValidationError(
        `Target ${t.id}: bps must be between 0n and 10000n`,
      );
    }
    if (typeof t.lotCost !== "bigint" || t.lotCost < 1n) {
      throw new ValidationError(`Target ${t.id}: lotCost must be >= 1n`);
    }
    if (typeof t.fee !== "bigint" || t.fee < 0n) {
      throw new ValidationError(`Target ${t.id}: fee must be >= 0n`);
    }
    if (
      typeof t.feeBps !== "bigint" ||
      t.feeBps < 0n ||
      t.feeBps >= REBALANCE_BPS_TOTAL
    ) {
      throw new ValidationError(
        `Target ${t.id}: feeBps must be between 0n and 9999n`,
      );
    }
    bpsSum += t.bps;
  }
  if (bpsSum !== REBALANCE_BPS_TOTAL) {
    throw new ValidationError(
      `Target bps must sum to ${REBALANCE_BPS_TOTAL.toString()}, got ${bpsSum.toString()}`,
    );
  }
}

/**
 * Exact continuous water-filling for `squared` objective on active indices
 * assuming lotCost = 1n, fee = 0n, feeBps = 0n.
 * Minimizes sum_i ((current_i + buy_i) * 10000 - T * bps_i)^2
 * subject to buy_i >= 0, sum(buy_i) <= budget.
 */
function solveContinuousSquared(
  targets: readonly Target[],
  activeIndices: readonly number[],
  shortfallScaled: readonly bigint[],
  budget: bigint,
): bigint[] {
  const buys = new Array<bigint>(targets.length).fill(0n);
  if (budget <= 0n || activeIndices.length === 0) return buys;

  // Sort active indices by shortfallScaled DESC, tie-break by id ASC
  const sorted = [...activeIndices].sort((a, b) => {
    const diff = shortfallScaled[b]! - shortfallScaled[a]!;
    if (diff !== 0n) return diff > 0n ? 1 : -1;
    return targets[a]!.id < targets[b]!.id
      ? -1
      : targets[a]!.id > targets[b]!.id
        ? 1
        : 0;
  });

  const budgetScaled = budget * REBALANCE_BPS_TOTAL;
  let prefixCount = sorted.length;
  let prefixSum = 0n;

  for (let k = 0; k < sorted.length; k++) {
    prefixSum += shortfallScaled[sorted[k]!]!;
    const nextLevel =
      k + 1 < sorted.length ? shortfallScaled[sorted[k + 1]!]! : 0n;
    const neededToReachNext = prefixSum - nextLevel * BigInt(k + 1);
    if (neededToReachNext >= budgetScaled) {
      prefixCount = k + 1;
      break;
    }
  }

  const activePrefix = sorted.slice(0, prefixCount);
  const pCountBig = BigInt(prefixCount);
  let sumShort = 0n;
  for (const idx of activePrefix) {
    sumShort += shortfallScaled[idx]!;
  }

  // Water level L = (sumShort - budgetScaled) / pCountBig (may be <= 0 if budget >= sumShort)
  const levelNum = sumShort - budgetScaled;
  const denom = REBALANCE_BPS_TOTAL * pCountBig;

  let allocated = 0n;
  const remainders: Array<{ idx: number; rem: bigint; id: string }> = [];

  for (const idx of activePrefix) {
    const rawNum = shortfallScaled[idx]! * pCountBig - levelNum;
    if (rawNum <= 0n) {
      buys[idx] = 0n;
      remainders.push({ idx, rem: 0n, id: targets[idx]!.id });
      continue;
    }
    const floorBuy = rawNum / denom;
    const rem = rawNum % denom;
    buys[idx] = floorBuy;
    allocated += floorBuy;
    remainders.push({ idx, rem, id: targets[idx]!.id });
  }

  let leftover = budget - allocated;
  if (leftover > 0n) {
    // Give 1 minor unit to largest fractional remainder (minimizes squared error),
    // breaking ties by ascending target.id
    remainders.sort((a, b) => {
      if (a.rem !== b.rem) return a.rem > b.rem ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    for (let i = 0; i < remainders.length && leftover > 0n; i++) {
      buys[remainders[i]!.idx]! += 1n;
      leftover -= 1n;
    }
  }

  return buys;
}

/**
 * Exact continuous proportional allocation on active underweight indices
 * assuming lotCost = 1n, fee = 0n, feeBps = 0n.
 * Allocates budget proportionally to shortfallScaled_i using largest remainder,
 * breaking ties by ascending target.id.
 */
function solveContinuousProportional(
  targets: readonly Target[],
  activeIndices: readonly number[],
  shortfallScaled: readonly bigint[],
  budget: bigint,
): bigint[] {
  const buys = new Array<bigint>(targets.length).fill(0n);
  if (budget <= 0n || activeIndices.length === 0) return buys;

  let totalShortfall = 0n;
  for (const idx of activeIndices) {
    totalShortfall += shortfallScaled[idx]!;
  }
  if (totalShortfall <= 0n) return buys;

  let allocated = 0n;
  const remainders: Array<{ idx: number; rem: bigint; id: string }> = [];

  for (const idx of activeIndices) {
    const num = budget * shortfallScaled[idx]!;
    const floorBuy = num / totalShortfall;
    const rem = num % totalShortfall;
    buys[idx] = floorBuy;
    allocated += floorBuy;
    remainders.push({ idx, rem, id: targets[idx]!.id });
  }

  let leftover = budget - allocated;
  if (leftover > 0n) {
    remainders.sort((a, b) => {
      if (a.rem !== b.rem) return a.rem > b.rem ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    for (let i = 0; i < remainders.length && leftover > 0n; i++) {
      buys[remainders[i]!.idx]! += 1n;
      leftover -= 1n;
    }
  }

  return buys;
}

function evaluateObjective(
  targets: readonly Target[],
  buys: readonly bigint[],
  objective: RebalanceObjective,
  totalAfterCash: bigint,
  cash: bigint,
  activeIndices: readonly number[],
  shortfallScaled: readonly bigint[],
  totalShortfallScaled: bigint,
): bigint {
  if (objective === "squared") {
    let sum = 0n;
    for (let i = 0; i < targets.length; i++) {
      const err =
        (targets[i]!.current + buys[i]!) * REBALANCE_BPS_TOTAL -
        totalAfterCash * targets[i]!.bps;
      sum += err * err;
    }
    return sum;
  }
  // proportional: minimize sum_{i in U} (buy_i * D - cash * shortfallScaled_i)^2
  let sum = 0n;
  for (const idx of activeIndices) {
    const err =
      buys[idx]! * totalShortfallScaled - cash * shortfallScaled[idx]!;
    sum += err * err;
  }
  return sum;
}

/**
 * Deterministic tie-breaker: compare buys in ascending target.id order;
 * higher buy for the lexicographically earliest id wins.
 */
function isDeterministicallyBetter(
  candidateBuys: readonly bigint[],
  bestBuys: readonly bigint[],
  idSortedIndices: readonly number[],
): boolean {
  for (const idx of idSortedIndices) {
    if (candidateBuys[idx]! !== bestBuys[idx]!) {
      return candidateBuys[idx]! > bestBuys[idx]!;
    }
  }
  return false;
}

/**
 * Compute continuous lower bound for remaining active targets `remActive`
 * given `remCash`, assuming lotCost = 1n, fee = 0n, feeBps = 0n.
 */
function continuousLowerBound(
  targets: readonly Target[],
  remActive: readonly number[],
  objective: RebalanceObjective,
  totalAfterCash: bigint,
  cash: bigint,
  shortfallScaled: readonly bigint[],
  totalShortfallScaled: bigint,
  remCash: bigint,
): bigint {
  if (remActive.length === 0) return 0n;
  if (objective === "squared") {
    // Relaxed water-filling on remActive with budget remCash (ignoring integrality)
    const sorted = [...remActive].sort((a, b) => {
      const d = shortfallScaled[b]! - shortfallScaled[a]!;
      return d > 0n ? 1 : d < 0n ? -1 : 0;
    });
    const budgetScaled = remCash * REBALANCE_BPS_TOTAL;
    let prefixSum = 0n;
    let prefixCount = sorted.length;
    for (let k = 0; k < sorted.length; k++) {
      prefixSum += shortfallScaled[sorted[k]!]!;
      const nextLevel =
        k + 1 < sorted.length ? shortfallScaled[sorted[k + 1]!]! : 0n;
      if (prefixSum - nextLevel * BigInt(k + 1) >= budgetScaled) {
        prefixCount = k + 1;
        break;
      }
    }
    const pCountBig = BigInt(prefixCount);
    const levelNum = prefixSum - budgetScaled;
    let lb = 0n;
    if (levelNum > 0n) {
      // Lower bound on sum_{k < prefixCount} (levelNum / pCountBig)^2
      const q = levelNum / pCountBig;
      lb += q * q * pCountBig;
    }
    for (let k = prefixCount; k < sorted.length; k++) {
      const s = shortfallScaled[sorted[k]!]!;
      lb += s * s;
    }
    return lb;
  }

  // proportional lower bound:
  // Each j in remActive has desired = cash * shortfallScaled[j] / D.
  // Total desired across remActive is sumDes = cash * sum(shortfallScaled[j]) / D.
  // If remCash >= ceil(sumDes), each can achieve ~0 error -> lb = 0n.
  // Otherwise shortfall in cash is gap = sumDes - remCash, and by Cauchy-Schwarz:
  // sum_{j in remActive} (desired_j - buy_j)^2 >= (sum(desired_j) - remCash)^2 / |remActive|.
  let sumShortRem = 0n;
  for (const idx of remActive) {
    sumShortRem += shortfallScaled[idx]!;
  }
  const desiredScaled = cash * sumShortRem; // numerator over D
  const remCashScaled = remCash * totalShortfallScaled;
  if (remCashScaled >= desiredScaled) {
    return 0n;
  }
  const gap = desiredScaled - remCashScaled;
  return (gap * gap) / BigInt(remActive.length);
}

function computeExtraContribution(
  targets: readonly Target[],
  cash: bigint,
): {
  extra: bigint | null;
  extraUnconstrained: bigint | null;
  extraExplanation: string | null;
} {
  // If any target has bps === 0n and current > 0n, full alignment without selling is impossible
  for (const t of targets) {
    if (t.bps === 0n && t.current > 0n) {
      return {
        extra: null,
        extraUnconstrained: null,
        extraExplanation:
          "Full alignment without selling is impossible because a 0% target holds a positive balance.",
      };
    }
  }

  let sumCurrent = 0n;
  let minTotal = 0n;
  for (const t of targets) {
    sumCurrent += t.current;
    if (t.bps > 0n) {
      const reqTotal = ceilDiv(t.current * REBALANCE_BPS_TOTAL, t.bps);
      if (reqTotal > minTotal) {
        minTotal = reqTotal;
      }
    }
  }

  const unconstrainedRaw = minTotal - sumCurrent - cash;
  const extraUnconstrained = unconstrainedRaw > 0n ? unconstrainedRaw : 0n;

  const isContinuousZeroFee = targets.every(
    (t) => t.lotCost === 1n && t.fee === 0n && t.feeBps === 0n,
  );
  if (isContinuousZeroFee) {
    return {
      extra: extraUnconstrained,
      extraUnconstrained,
      extraExplanation: null,
    };
  }

  // Search upward for the smallest aligned total T >= minTotal where all positive-bps targets
  // have exact discrete lot multiples (bounded search so we never hang on coprime huge lots)
  const MAX_DISCRETE_SEARCH = 2_000;
  let candidateT = minTotal;
  for (let step = 0; step < MAX_DISCRETE_SEARCH; step++) {
    let totalCostWithFees = 0n;
    let exactDiscreteReachable = true;
    let nextJump = 1n;

    for (const t of targets) {
      if (t.bps === 0n) continue;
      const desiredScaled = candidateT * t.bps;
      if (desiredScaled % REBALANCE_BPS_TOTAL !== 0n) {
        exactDiscreteReachable = false;
        break;
      }
      const desiredVal = desiredScaled / REBALANCE_BPS_TOTAL;
      if (desiredVal < t.current) {
        exactDiscreteReachable = false;
        break;
      }
      const need = desiredVal - t.current;
      if (need > 0n) {
        if (need % t.lotCost !== 0n) {
          exactDiscreteReachable = false;
          // Compute minimum increase in T needed for this target to hit next lot multiple
          const remLot = t.lotCost - (need % t.lotCost);
          const minDeltaT = ceilDiv(remLot * REBALANCE_BPS_TOTAL, t.bps);
          if (minDeltaT > nextJump) nextJump = minDeltaT;
          break;
        }
        totalCostWithFees += need + computeBuyFee(t, need);
      }
    }

    if (exactDiscreteReachable) {
      const discreteExtra =
        totalCostWithFees > cash ? totalCostWithFees - cash : 0n;
      const explanation =
        discreteExtra !== extraUnconstrained
          ? `Discrete lot sizes and/or fees require ${discreteExtra.toString()} minor units vs unconstrained estimate (${extraUnconstrained.toString()}).`
          : null;
      return {
        extra: discreteExtra,
        extraUnconstrained,
        extraExplanation: explanation,
      };
    }

    candidateT += nextJump;
  }

  return {
    extra: null,
    extraUnconstrained,
    extraExplanation: `Exact zero-drift alignment is not reachable within search bounds due to discrete lot sizes; unconstrained minimum additional contribution is ${extraUnconstrained.toString()} minor units (excluding fees).`,
  };
}

export function rebalance(input: RebalanceInput): Allocation {
  validateRebalanceInput(input);

  const { targets, cash, objective } = input;
  const n = targets.length;
  let sumCurrent = 0n;
  for (const t of targets) {
    sumCurrent += t.current;
  }

  const totalAfterCash = sumCurrent + cash;
  const shortfallScaled: bigint[] = new Array<bigint>(n).fill(0n);
  const activeIndices: number[] = [];
  let totalShortfallScaled = 0n;

  for (let i = 0; i < n; i++) {
    const targetScaled = totalAfterCash * targets[i]!.bps;
    const currentScaled = targets[i]!.current * REBALANCE_BPS_TOTAL;
    if (targetScaled > currentScaled) {
      const s = targetScaled - currentScaled;
      shortfallScaled[i] = s;
      activeIndices.push(i);
      totalShortfallScaled += s;
    }
  }

  const extraInfo = computeExtraContribution(targets, cash);

  if (cash === 0n || activeIndices.length === 0) {
    const zeroBuys = new Array<bigint>(n).fill(0n);
    const drift = targets.map(
      (t) => t.current - roundHalfUpDiv(sumCurrent * t.bps, REBALANCE_BPS_TOTAL),
    );
    return {
      buys: zeroBuys,
      fees: 0n,
      unused: cash,
      drift,
      extra: extraInfo.extra,
      approximate: false,
      statesExplored: 0,
      extraUnconstrained: extraInfo.extraUnconstrained,
      extraExplanation: extraInfo.extraExplanation,
    };
  }

  const allContinuousZeroFee = activeIndices.every((idx) => {
    const t = targets[idx]!;
    return t.lotCost === 1n && t.fee === 0n && t.feeBps === 0n;
  });

  if (allContinuousZeroFee) {
    const buys =
      objective === "squared"
        ? solveContinuousSquared(targets, activeIndices, shortfallScaled, cash)
        : solveContinuousProportional(
            targets,
            activeIndices,
            shortfallScaled,
            cash,
          );
    let sumBuys = 0n;
    for (const b of buys) sumBuys += b;
    const totalFinal = sumCurrent + sumBuys;
    const drift = targets.map(
      (t, i) =>
        t.current +
        buys[i]! -
        roundHalfUpDiv(totalFinal * t.bps, REBALANCE_BPS_TOTAL),
    );
    return {
      buys,
      fees: 0n,
      unused: cash - sumBuys,
      drift,
      extra: extraInfo.extra,
      approximate: false,
      statesExplored: 1,
      extraUnconstrained: extraInfo.extraUnconstrained,
      extraExplanation: extraInfo.extraExplanation,
    };
  }

  // Discrete / fee solver via branch-and-bound with continuous lower bound
  // Sort active indices by shortfallScaled DESC, tie-break by id ASC
  const orderedActive = [...activeIndices].sort((a, b) => {
    const d = shortfallScaled[b]! - shortfallScaled[a]!;
    if (d !== 0n) return d > 0n ? 1 : -1;
    return targets[a]!.id < targets[b]!.id
      ? -1
      : targets[a]!.id > targets[b]!.id
        ? 1
        : 0;
  });

  const idSortedIndices = Array.from({ length: n }, (_, i) => i).sort((a, b) =>
    targets[a]!.id < targets[b]!.id
      ? -1
      : targets[a]!.id > targets[b]!.id
        ? 1
        : 0,
  );

  // Constant squared error from non-active (overweight/exact) targets
  let fixedNonActiveObj = 0n;
  if (objective === "squared") {
    const activeSet = new Set(activeIndices);
    for (let i = 0; i < n; i++) {
      if (!activeSet.has(i)) {
        const err =
          targets[i]!.current * REBALANCE_BPS_TOTAL -
          totalAfterCash * targets[i]!.bps;
        fixedNonActiveObj += err * err;
      }
    }
  }

  // Initialize best with zero-buy baseline
  let bestBuys = new Array<bigint>(n).fill(0n);
  let bestObj = evaluateObjective(
    targets,
    bestBuys,
    objective,
    totalAfterCash,
    cash,
    activeIndices,
    shortfallScaled,
    totalShortfallScaled,
  );
  let bestFees = 0n;
  let bestUnused = cash;
  let statesExplored = 0;
  let approximate = false;

  const tryUpdateBest = (
    candidateBuys: readonly bigint[],
    candidateFees: bigint,
    candidateUnused: bigint,
  ): void => {
    const obj = evaluateObjective(
      targets,
      candidateBuys,
      objective,
      totalAfterCash,
      cash,
      activeIndices,
      shortfallScaled,
      totalShortfallScaled,
    );
    if (
      obj < bestObj ||
      (obj === bestObj &&
        isDeterministicallyBetter(candidateBuys, bestBuys, idSortedIndices))
    ) {
      bestObj = obj;
      bestBuys = [...candidateBuys];
      bestFees = candidateFees;
      bestUnused = candidateUnused;
    }
  };

  // Seed with a fast greedy feasible solution to tighten B&B upper bound immediately
  {
    const greedyBuys = new Array<bigint>(n).fill(0n);
    let remCash = cash;
    let totalFees = 0n;
    const continuousGuess =
      objective === "squared"
        ? solveContinuousSquared(targets, activeIndices, shortfallScaled, cash)
        : solveContinuousProportional(
            targets,
            activeIndices,
            shortfallScaled,
            cash,
          );
    for (const idx of orderedActive) {
      const t = targets[idx]!;
      const maxK = maxAffordableLots(t, remCash);
      if (maxK <= 0n) continue;
      const desiredK = continuousGuess[idx]! / t.lotCost;
      const k = desiredK > maxK ? maxK : desiredK;
      if (k > 0n) {
        const buy = k * t.lotCost;
        const fee = computeBuyFee(t, buy);
        greedyBuys[idx] = buy;
        remCash -= buy + fee;
        totalFees += fee;
      }
    }
    tryUpdateBest(greedyBuys, totalFees, remCash);
  }

  // Precompute continuous ideal buys for branch ordering
  const idealBuys =
    objective === "squared"
      ? solveContinuousSquared(targets, activeIndices, shortfallScaled, cash)
      : solveContinuousProportional(
          targets,
          activeIndices,
          shortfallScaled,
          cash,
        );

  const allUnitLots = orderedActive.every((idx) => targets[idx]!.lotCost === 1n);
  const allZeroFeeBps = orderedActive.every((idx) => targets[idx]!.feeBps === 0n);

  // Exact subset shortcut ONLY when lotCost === 1n AND feeBps === 0n (fixed fees only, proven exact)
  if (allUnitLots && allZeroFeeBps && orderedActive.length <= 16) {
    const m = orderedActive.length;
    const subsetCount = 1 << m;
    for (let mask = 1; mask < subsetCount; mask++) {
      if (statesExplored >= REBALANCE_MAX_BNB_STATES) {
        approximate = true;
        break;
      }
      statesExplored++;
      const subIndices: number[] = [];
      let fixedFeeSum = 0n;
      for (let bit = 0; bit < m; bit++) {
        if ((mask & (1 << bit)) !== 0) {
          const idx = orderedActive[bit]!;
          subIndices.push(idx);
          fixedFeeSum += targets[idx]!.fee;
        }
      }
      if (fixedFeeSum >= cash) continue;
      const netAfterFixed = cash - fixedFeeSum;
      const cand =
        objective === "squared"
          ? solveContinuousSquared(
              targets,
              subIndices,
              shortfallScaled,
              netAfterFixed,
            )
          : solveContinuousProportional(
              targets,
              subIndices,
              shortfallScaled,
              netAfterFixed,
            );
      let sumBuy = 0n;
      let sumFee = 0n;
      for (const idx of subIndices) {
        sumBuy += cand[idx]!;
        sumFee += computeBuyFee(targets[idx]!, cand[idx]!);
      }
      if (sumBuy + sumFee <= cash) {
        tryUpdateBest(cand, sumFee, cash - sumBuy - sumFee);
      }
    }
  } else {
    // General discrete branch-and-bound with lazy candidate generation and strict state cap
    const currentBuys = new Array<bigint>(n).fill(0n);

    const dfs = (
      depth: number,
      remCash: bigint,
      accFees: bigint,
      partialObj: bigint,
    ): void => {
      if (statesExplored >= REBALANCE_MAX_BNB_STATES) {
        approximate = true;
        return;
      }
      statesExplored++;

      if (depth === orderedActive.length) {
        tryUpdateBest(currentBuys, accFees, remCash);
        return;
      }

      // Continuous lower bound pruning
      const remSlice = orderedActive.slice(depth);
      const lb = continuousLowerBound(
        targets,
        remSlice,
        objective,
        totalAfterCash,
        cash,
        shortfallScaled,
        totalShortfallScaled,
        remCash,
      );
      if (partialObj + lb > bestObj) {
        return;
      }

      const idx = orderedActive[depth]!;
      const t = targets[idx]!;
      const maxK = maxAffordableLots(t, remCash);

      const maxUsefulK =
        objective === "squared"
          ? ceilDiv(shortfallScaled[idx]!, t.lotCost * REBALANCE_BPS_TOTAL) + 1n
          : ceilDiv(
              cash * shortfallScaled[idx]!,
              totalShortfallScaled * t.lotCost,
            ) + 1n;
      const upperK = maxK < maxUsefulK ? maxK : maxUsefulK;

      const idealKRaw = idealBuys[idx]! / t.lotCost;
      const idealK = idealKRaw > upperK ? upperK : idealKRaw;

      const tryCandidateK = (k: bigint): boolean => {
        if (statesExplored >= REBALANCE_MAX_BNB_STATES) {
          approximate = true;
          return false;
        }
        const buy = k * t.lotCost;
        const fee = computeBuyFee(t, buy);
        const cost = buy + fee;
        if (cost > remCash) {
          statesExplored++;
          return true;
        }

        currentBuys[idx] = buy;
        let termObj: bigint;
        if (objective === "squared") {
          const err =
            (t.current + buy) * REBALANCE_BPS_TOTAL - totalAfterCash * t.bps;
          termObj = err * err;
        } else {
          const err =
            buy * totalShortfallScaled - cash * shortfallScaled[idx]!;
          termObj = err * err;
        }

        const nextPartial = partialObj + termObj;
        if (nextPartial <= bestObj) {
          dfs(depth + 1, remCash - cost, accFees + fee, nextPartial);
        } else {
          statesExplored++;
        }
        currentBuys[idx] = 0n;
        return statesExplored < REBALANCE_MAX_BNB_STATES;
      };

      // Lazy outward iteration around idealK: 0, +1, -1, +2, -2, ... (O(1) memory)
      if (!tryCandidateK(idealK)) return;
      for (let delta = 1n; ; delta++) {
        const up = idealK + delta;
        const down = idealK - delta;
        const hasUp = up <= upperK;
        const hasDown = down >= 0n;
        if (!hasUp && !hasDown) break;
        if (hasUp && !tryCandidateK(up)) return;
        if (hasDown && !tryCandidateK(down)) return;
      }
    };

    dfs(0, cash, 0n, fixedNonActiveObj);
  }

  let sumBestBuys = 0n;
  for (const b of bestBuys) sumBestBuys += b;
  const totalFinal = sumCurrent + sumBestBuys;
  const drift = targets.map(
    (t, i) =>
      t.current +
      bestBuys[i]! -
      roundHalfUpDiv(totalFinal * t.bps, REBALANCE_BPS_TOTAL),
  );

  return {
    buys: bestBuys,
    fees: bestFees,
    unused: bestUnused,
    drift,
    extra: extraInfo.extra,
    approximate,
    statesExplored,
    extraUnconstrained: extraInfo.extraUnconstrained,
    extraExplanation: extraInfo.extraExplanation,
  };
}
