import { allocateLargestRemainder, type LedgerTx } from "./ledger.js";
import type { SqlQueryClient } from "./modules.js";
import {
  assertIsoDay,
  assertPgBigInt,
  normalizeCurrency,
  type SupportedCurrency,
} from "./money.js";
import type { Quote } from "./ports.js";
import type {
  CalculationReport,
  CalculationReportSource,
  SourcePart,
} from "./reports.js";
import {
  type Day,
  ForbiddenError,
  type Id,
  isUuid,
  type Money,
  NotFoundError,
  ValidationError,
  VIEWS,
  type View,
} from "./types.js";

export const PERSONAL_LOAN_KINDS = ["expense", "lent", "borrowed"] as const;
export type PersonalLoanKind = (typeof PERSONAL_LOAN_KINDS)[number];

export const PERSONAL_LOAN_SPLIT_MODES = [
  "equal",
  "percentage",
  "weight",
  "exact",
] as const;
export type PersonalLoanSplitMode = (typeof PERSONAL_LOAN_SPLIT_MODES)[number];

export const PERSONAL_SETTLEMENT_KINDS = [
  "bank",
  "cash",
  "offset",
  "write_off",
] as const;
export type PersonalSettlementKind =
  (typeof PERSONAL_SETTLEMENT_KINDS)[number];

export const PERSONAL_SETTLEMENT_SURPLUS_ACTIONS = [
  "separate",
  "return",
] as const;
export type PersonalSettlementSurplusAction =
  (typeof PERSONAL_SETTLEMENT_SURPLUS_ACTIONS)[number];

export interface SurplusDecision {
  readonly action: PersonalSettlementSurplusAction;
}

/**
 * Core produced contract (M3v2-24):
 * Canonical settlement instruction for repaying, offsetting, or writing off
 * personal claims without distorting ordinary income or consumption.
 */
export interface Settlement {
  readonly day: Day;
  readonly kind: PersonalSettlementKind;
  readonly claimId: Id;
  readonly amount: Money;
  readonly transactionId: Id | null;
  readonly counterClaimId: Id | null;
  readonly fx: Quote | null;
  readonly cashAccountId?: Id | null;
  readonly categoryId?: Id | null;
  readonly surplusDecision?: SurplusDecision | null;
  readonly note?: string | null;
}

export const PERSONAL_SETTLEMENTS_CALC_VERSION =
  "personal_loans.settlements.v1" as const;

const PERSONAL_LOAN_KIND_SET: ReadonlySet<string> = new Set(
  PERSONAL_LOAN_KINDS,
);
const PERSONAL_LOAN_SPLIT_MODE_SET: ReadonlySet<string> = new Set(
  PERSONAL_LOAN_SPLIT_MODES,
);
const PERSONAL_SETTLEMENT_KIND_SET: ReadonlySet<string> = new Set(
  PERSONAL_SETTLEMENT_KINDS,
);
const PERSONAL_SETTLEMENT_SURPLUS_ACTION_SET: ReadonlySet<string> = new Set(
  PERSONAL_SETTLEMENT_SURPLUS_ACTIONS,
);
const VIEW_SET: ReadonlySet<string> = new Set(VIEWS);

export function isPersonalLoanKind(value: unknown): value is PersonalLoanKind {
  return typeof value === "string" && PERSONAL_LOAN_KIND_SET.has(value);
}

export function isPersonalLoanSplitMode(
  value: unknown,
): value is PersonalLoanSplitMode {
  return typeof value === "string" && PERSONAL_LOAN_SPLIT_MODE_SET.has(value);
}

export function isPersonalSettlementKind(
  value: unknown,
): value is PersonalSettlementKind {
  return typeof value === "string" && PERSONAL_SETTLEMENT_KIND_SET.has(value);
}

export function isPersonalSettlementSurplusAction(
  value: unknown,
): value is PersonalSettlementSurplusAction {
  return (
    typeof value === "string" &&
    PERSONAL_SETTLEMENT_SURPLUS_ACTION_SET.has(value)
  );
}

/**
 * Core produced contract (M3v2-23):
 * Canonical claim entity representing a shared expense receivable, money lent,
 * or money borrowed with a local pseudonym (no external user account required).
 */
export interface Claim {
  readonly id: Id;
  readonly personId: Id;
  readonly kind: PersonalLoanKind;
  readonly principal: Money;
  readonly due: Day | null;
}

/**
 * Core produced contract (M3v2-23, consumed by M3v2-24):
 * Remaining open balance and estimated recoverable amount in the claim's native currency.
 */
export interface ClaimBalance {
  readonly id: Id;
  readonly open: Money;
  readonly recoverable: Money;
}

export interface PersonalSplitParticipant {
  /** Stable identifier ("__self__" for payer's own share, or local party id / alias key). */
  readonly id: string;
  /** Optional canonical tie-break key (e.g. normalized participant alias) shared by browser preview & server. */
  readonly sortKey?: string;
  readonly isOwn?: boolean;
  /** Positive integer weight/share for `"percentage"` or `"weight"` split modes (0n allowed for `isOwn`). */
  readonly weight?: bigint;
  /** Exact minor-unit share for `"exact"` split mode. */
  readonly exactMinor?: bigint;
}

export interface SplitPersonalExpenseInput {
  readonly totalMinor: bigint;
  readonly mode: PersonalLoanSplitMode;
  readonly participants: readonly PersonalSplitParticipant[];
  /** Optional source part guard ensuring `totalMinor <= abs(sourcePart.minor)`. */
  readonly sourcePart?: SourcePart;
}

export interface PersonalSplitShareItem {
  readonly id: string;
  readonly isOwn: boolean;
  readonly minor: bigint;
}

export interface SplitPersonalExpenseResult {
  readonly totalMinor: bigint;
  readonly ownMinor: bigint;
  readonly receivableMinor: bigint;
  readonly shares: readonly PersonalSplitShareItem[];
}

/**
 * Deterministic exact-bigint expense/loan splitter consuming
 * `allocateLargestRemainder(totalTargetMinor, partsMinor)`.
 *
 * Guarantees:
 * - Zero floating-point arithmetic.
 * - Exact sum preservation: `SUM(shares) === totalMinor` and `ownMinor + receivableMinor === totalMinor`.
 * - Deterministic tie-breaking by participant order (so 1:1:1 over `10001n` yields `[3334n, 3334n, 3333n]`).
 */
export function splitPersonalExpense(
  input: SplitPersonalExpenseInput,
): SplitPersonalExpenseResult {
  const totalMinor = assertPgBigInt(input.totalMinor, "split totalMinor");
  if (totalMinor <= 0n) {
    throw new ValidationError("Split totalMinor must be strictly positive", {
      code: "INVALID_SPLIT_TOTAL",
    });
  }
  if (!isPersonalLoanSplitMode(input.mode)) {
    throw new ValidationError(
      `Invalid personal loan split mode "${String(input.mode)}"`,
      { code: "INVALID_SPLIT_MODE" },
    );
  }
  if (!Array.isArray(input.participants) || input.participants.length === 0) {
    throw new ValidationError(
      "At least one participant is required for a personal split",
      { code: "EMPTY_SPLIT_PARTICIPANTS" },
    );
  }

  if (input.sourcePart !== undefined) {
    const srcMinor = assertPgBigInt(input.sourcePart.minor, "sourcePart.minor");
    const absSrc = srcMinor < 0n ? -srcMinor : srcMinor;
    if (totalMinor > absSrc) {
      throw new ValidationError(
        "Split total exceeds source transaction/split amount",
        { code: "PERSONAL_LOAN_OVER_ALLOCATION" },
      );
    }
  }

  const normalized = input.participants.map((p, idx) => {
    const id = typeof p.id === "string" ? p.id.trim() : "";
    if (id.length === 0) {
      throw new ValidationError(`Participant[${idx}] id must be non-empty`, {
        code: "INVALID_PARTICIPANT",
      });
    }
    return {
      id,
      sortKey:
        typeof p.sortKey === "string" && p.sortKey.trim().length > 0
          ? p.sortKey.trim().toLowerCase()
          : undefined,
      isOwn: Boolean(p.isOwn),
      weight: p.weight,
      exactMinor: p.exactMinor,
    };
  });

  const nonOwnCount = normalized.filter((p) => !p.isOwn).length;
  if (nonOwnCount === 0) {
    throw new ValidationError(
      "At least one counterparty participant is required",
      { code: "COUNTERPARTY_REQUIRED" },
    );
  }

  const sortedIndices = normalized
    .map((p, idx) => ({
      idx,
      isOwn: p.isOwn,
      canonicalKey: p.isOwn ? "__own__" : (p.sortKey ?? p.id.toLowerCase()),
    }))
    .sort((a, b) => {
      if (a.isOwn !== b.isOwn) return a.isOwn ? -1 : 1;
      if (a.canonicalKey < b.canonicalKey) return -1;
      if (a.canonicalKey > b.canonicalKey) return 1;
      return a.idx - b.idx;
    })
    .map((entry) => entry.idx);

  let allocated: bigint[];

  if (input.mode === "equal") {
    const sortedAllocated = allocateLargestRemainder(
      totalMinor,
      sortedIndices.map(() => 1n),
    );
    allocated = new Array<bigint>(normalized.length);
    for (let s = 0; s < sortedIndices.length; s += 1) {
      allocated[sortedIndices[s]!] = sortedAllocated[s]!;
    }
  } else if (input.mode === "percentage" || input.mode === "weight") {
    const weights: bigint[] = [];
    let weightSum = 0n;
    for (let i = 0; i < normalized.length; i += 1) {
      const p = normalized[i]!;
      if (p.weight === undefined) {
        throw new ValidationError(
          `Participant[${i}] weight is required for "${input.mode}" split mode`,
          { code: "INVALID_SPLIT_WEIGHT" },
        );
      }
      const w = assertPgBigInt(p.weight, `participant[${i}].weight`);
      if (p.isOwn ? w < 0n : w <= 0n) {
        throw new ValidationError(
          `Participant[${i}] weight must be ${p.isOwn ? "non-negative" : "strictly positive"}`,
          { code: "INVALID_SPLIT_WEIGHT" },
        );
      }
      weights.push(w);
      weightSum = assertPgBigInt(weightSum + w, "split weight sum");
    }
    if (weightSum <= 0n) {
      throw new ValidationError("Total split weight must be positive", {
        code: "INVALID_SPLIT_WEIGHT",
      });
    }
    const sortedAllocated = allocateLargestRemainder(
      totalMinor,
      sortedIndices.map((idx) => weights[idx]!),
    );
    allocated = new Array<bigint>(normalized.length);
    for (let s = 0; s < sortedIndices.length; s += 1) {
      allocated[sortedIndices[s]!] = sortedAllocated[s]!;
    }
  } else {
    // exact mode
    let sum = 0n;
    allocated = [];
    for (let i = 0; i < normalized.length; i += 1) {
      const p = normalized[i]!;
      if (p.exactMinor === undefined) {
        throw new ValidationError(
          `Participant[${i}] exactMinor is required for "exact" split mode`,
          { code: "INVALID_EXACT_SHARE" },
        );
      }
      const amt = assertPgBigInt(p.exactMinor, `participant[${i}].exactMinor`);
      if (p.isOwn ? amt < 0n : amt <= 0n) {
        throw new ValidationError(
          `Participant[${i}] exactMinor must be ${p.isOwn ? "non-negative" : "strictly positive"}`,
          { code: "INVALID_EXACT_SHARE" },
        );
      }
      allocated.push(amt);
      sum = assertPgBigInt(sum + amt, "exact split sum");
    }
    if (sum !== totalMinor) {
      throw new ValidationError(
        `Exact shares sum (${sum.toString(10)}) must equal totalMinor (${totalMinor.toString(10)})`,
        {
          code: "SPLIT_SUM_MISMATCH",
          details: {
            expectedMinor: totalMinor.toString(10),
            actualMinor: sum.toString(10),
          },
        },
      );
    }
  }

  let ownMinor = 0n;
  let receivableMinor = 0n;
  const shares: PersonalSplitShareItem[] = [];

  for (let i = 0; i < normalized.length; i += 1) {
    const p = normalized[i]!;
    const shareMinor = allocated[i]!;
    if (!p.isOwn && shareMinor <= 0n) {
      throw new ValidationError(
        `Counterparty participant "${p.id}" resolved to zero minor units`,
        { code: "ZERO_COUNTERPARTY_SHARE" },
      );
    }
    if (p.isOwn) {
      ownMinor = assertPgBigInt(ownMinor + shareMinor, "ownMinor sum");
    } else {
      receivableMinor = assertPgBigInt(
        receivableMinor + shareMinor,
        "receivableMinor sum",
      );
    }
    shares.push({
      id: p.id,
      isOwn: p.isOwn,
      minor: shareMinor,
    });
  }

  return {
    totalMinor,
    ownMinor,
    receivableMinor,
    shares,
  };
}

export interface PersonalExpensePerspectiveClaimInput {
  readonly kind: PersonalLoanKind;
  readonly principalMinor: bigint;
  readonly ownMinor: bigint;
  /** Repaid principal settled so far via non-write-off settlements (bank/cash/offset). */
  readonly repaidMinor?: bigint;
  /** Written-off principal settled via `write_off` settlements (reduces open receivable without reducing cautious own cost). */
  readonly writtenOffMinor?: bigint;
}

export interface PersonalExpensePerspectives {
  /** Raw signed bank cashflow preserved verbatim (e.g. -30000n for dinner, -50000n for lent, +50000n for borrowed). */
  readonly cashflowMinor: bigint;
  /** Standard economic consumption cost after subtracting receivables & lent principal (e.g. 10000n for dinner, 0n for lent/borrowed). */
  readonly ownStandardMinor: bigint;
  /** Cautious consumption cost keeping full unrepaid shared expense until repayment, while still excluding loan principal (e.g. 30000n for dinner, 0n for lent/borrowed). */
  readonly ownCautiousMinor: bigint;
  /** Open receivables owed TO the user (`expense` and `lent`). */
  readonly receivableMinor: bigint;
  /** Open payables owed BY the user (`borrowed`). */
  readonly payableMinor: bigint;
  /** Ordinary income effect (always 0n for expense reimbursements and loan principals). */
  readonly incomeMinor: bigint;
}

/**
 * Computes separate financial perspectives (§3.4 & §12.2) for a single posted
 * transaction or split linked to one or more `personal_loans` claims.
 */
export function computePersonalExpensePerspectives(params: {
  readonly cashflowMinor: bigint;
  readonly claims: readonly PersonalExpensePerspectiveClaimInput[];
  /**
   * Optional directional sum of `abs(negative split lines)` for split transactions
   * (prevents positive inflow/borrowed splits from offsetting unrelated negative expense splits).
   */
  readonly outflowTotalMinor?: bigint;
  /**
   * Optional directional sum of `positive split lines` for split transactions.
   */
  readonly inflowTotalMinor?: bigint;
}): PersonalExpensePerspectives {
  const cashflowMinor = assertPgBigInt(
    params.cashflowMinor,
    "perspective cashflowMinor",
  );
  let expensePrincipal = 0n;
  let expenseRepaid = 0n;
  let expenseWrittenOff = 0n;
  let lentPrincipal = 0n;
  let lentRepaid = 0n;
  let lentWrittenOff = 0n;
  let borrowedPrincipal = 0n;
  let borrowedRepaid = 0n;

  for (const claim of params.claims) {
    const p = assertPgBigInt(claim.principalMinor, "claim principalMinor");
    const r = assertPgBigInt(claim.repaidMinor ?? 0n, "claim repaidMinor");
    const w = assertPgBigInt(
      claim.writtenOffMinor ?? 0n,
      "claim writtenOffMinor",
    );
    if (p <= 0n || r < 0n || w < 0n || r + w > p) {
      throw new ValidationError(
        "Invalid claim principal, repaid, or written-off amount",
        {
          code: "INVALID_CLAIM_AMOUNT",
        },
      );
    }
    if (claim.kind === "borrowed" && w > 0n) {
      throw new ValidationError(
        "Borrowed claims cannot have writtenOffMinor",
        {
          code: "INVALID_CLAIM_AMOUNT",
        },
      );
    }
    if (claim.kind === "expense") {
      expensePrincipal = assertPgBigInt(expensePrincipal + p, "expense principal");
      expenseRepaid = assertPgBigInt(expenseRepaid + r, "expense repaid");
      expenseWrittenOff = assertPgBigInt(
        expenseWrittenOff + w,
        "expense written off",
      );
    } else if (claim.kind === "lent") {
      lentPrincipal = assertPgBigInt(lentPrincipal + p, "lent principal");
      lentRepaid = assertPgBigInt(lentRepaid + r, "lent repaid");
      lentWrittenOff = assertPgBigInt(lentWrittenOff + w, "lent written off");
    } else {
      borrowedPrincipal = assertPgBigInt(
        borrowedPrincipal + p,
        "borrowed principal",
      );
      borrowedRepaid = assertPgBigInt(borrowedRepaid + r, "borrowed repaid");
    }
  }

  const outflowTotal =
    params.outflowTotalMinor !== undefined
      ? assertPgBigInt(params.outflowTotalMinor, "perspective outflowTotalMinor")
      : cashflowMinor < 0n
        ? assertPgBigInt(-cashflowMinor, "perspective abs outflow")
        : 0n;
  const inflowTotal =
    params.inflowTotalMinor !== undefined
      ? assertPgBigInt(params.inflowTotalMinor, "perspective inflowTotalMinor")
      : cashflowMinor > 0n
        ? cashflowMinor
        : 0n;
  if (outflowTotal < 0n || inflowTotal < 0n) {
    throw new ValidationError(
      "Directional outflowTotalMinor and inflowTotalMinor must be non-negative",
      { code: "INVALID_CLAIM_AMOUNT" },
    );
  }

  // Standard economic consumption: directional outflow minus shared expense receivables and lent principal
  let ownStandardMinor = 0n;
  let ownCautiousMinor = 0n;
  if (outflowTotal > 0n) {
    const nonLoanOutflow =
      outflowTotal > lentPrincipal ? outflowTotal - lentPrincipal : 0n;
    ownStandardMinor =
      nonLoanOutflow > expensePrincipal
        ? nonLoanOutflow - expensePrincipal
        : 0n;
    // Cautious view keeps unrepaid shared-expense receivables as own cost until actual repayment,
    // while NEVER treating lent loan principal as consumption (and write-offs do NOT reduce cautious cost).
    ownCautiousMinor =
      nonLoanOutflow > expenseRepaid ? nonLoanOutflow - expenseRepaid : 0n;
  }

  // Ordinary income: directional inflow minus borrowed principal (borrowed loans are NEVER income)
  const incomeMinor =
    inflowTotal > 0n
      ? inflowTotal > borrowedPrincipal
        ? inflowTotal - borrowedPrincipal
        : 0n
      : 0n;

  const receivableMinor = assertPgBigInt(
    expensePrincipal -
      expenseRepaid -
      expenseWrittenOff +
      (lentPrincipal - lentRepaid - lentWrittenOff),
    "receivableMinor",
  );
  const payableMinor = assertPgBigInt(
    borrowedPrincipal - borrowedRepaid,
    "payableMinor",
  );

  return {
    cashflowMinor,
    ownStandardMinor,
    ownCautiousMinor,
    receivableMinor,
    payableMinor,
    incomeMinor,
  };
}

export interface MutableLedgerLineForPersonalLoans {
  readonly transactionId: Id;
  readonly splitId: Id | null;
  sourceMinor: bigint;
  signedBaseMinor: bigint;
}

export interface PersonalLoanLineAdjustmentInput {
  readonly transactionId: Id;
  readonly splitId: Id | null;
  readonly kind: PersonalLoanKind;
  readonly principalMinor: bigint;
  /** Non-write-off repaid principal settled so far (`bank` | `cash` | `offset`) for cautious view. */
  readonly repaidMinor?: bigint;
}

export interface PersonalSettlementLineAdjustmentInput {
  readonly transactionId: Id;
  readonly claimKind: PersonalLoanKind;
  readonly amountMinor: bigint;
}

function convertOriginalDeductionToBase(
  deductOrig: bigint,
  absSourceOrig: bigint,
  absBase: bigint,
): bigint {
  if (deductOrig <= 0n || absSourceOrig <= 0n || absBase <= 0n) {
    return 0n;
  }
  const capped = deductOrig <= absSourceOrig ? deductOrig : absSourceOrig;
  if (capped === absSourceOrig) {
    return absBase;
  }
  if (absSourceOrig === absBase) {
    return capped;
  }
  return allocateLargestRemainder(absBase, [capped, absSourceOrig - capped])[0]!;
}

/**
 * Mutates `lines` in place to separate personal receivables and loan principals
 * from economic consumption & ordinary income:
 * - `lent` principal is ALWAYS deducted from outflows (never consumption, even in cautious mode or when module disabled).
 * - `borrowed` principal is ALWAYS deducted from inflows (never income, even in cautious mode or when module disabled).
 * - `expense` receivable principal is deducted from outflows when `cautious !== true`,
 *   and kept as full expense when `cautious === true` until actual repayment.
 *
 * Strictly uses exact `bigint` arithmetic & `allocateLargestRemainder` for foreign-currency lines.
 */
export function applyPersonalLoanAdjustmentsToLines<
  T extends MutableLedgerLineForPersonalLoans,
>(
  lines: readonly T[],
  loans: readonly PersonalLoanLineAdjustmentInput[],
  options: { readonly cautious?: boolean } = {},
): void {
  if (lines.length === 0 || loans.length === 0) {
    return;
  }
  const cautious = Boolean(options.cautious ?? false);

  const splitAdj = new Map<string, { outflow: bigint; inflow: bigint }>();
  const wholeTxAdj = new Map<string, { outflow: bigint; inflow: bigint }>();

  for (const loan of loans) {
    const principal = assertPgBigInt(loan.principalMinor, "loan principalMinor");
    if (principal <= 0n) continue;
    let effectiveDeduct = principal;
    if (loan.kind === "expense" && cautious) {
      // Cautious mode keeps unrepaid shared-expense receivables inside own cost
      // and reduces own cost ONLY as actual repayments (bank/cash/offset) arrive.
      const repaid = assertPgBigInt(loan.repaidMinor ?? 0n, "loan repaidMinor");
      effectiveDeduct = repaid <= principal ? repaid : principal;
      if (effectiveDeduct <= 0n) continue;
    }

    if (loan.splitId !== null) {
      const key = `${loan.transactionId}|${loan.splitId}`;
      const cur = splitAdj.get(key) ?? { outflow: 0n, inflow: 0n };
      if (loan.kind === "borrowed") {
        cur.inflow = assertPgBigInt(
          cur.inflow + effectiveDeduct,
          "split loan inflow",
        );
      } else {
        cur.outflow = assertPgBigInt(
          cur.outflow + effectiveDeduct,
          "split loan outflow",
        );
      }
      splitAdj.set(key, cur);
    } else {
      const cur = wholeTxAdj.get(loan.transactionId) ?? {
        outflow: 0n,
        inflow: 0n,
      };
      if (loan.kind === "borrowed") {
        cur.inflow = assertPgBigInt(
          cur.inflow + effectiveDeduct,
          "tx loan inflow",
        );
      } else {
        cur.outflow = assertPgBigInt(
          cur.outflow + effectiveDeduct,
          "tx loan outflow",
        );
      }
      wholeTxAdj.set(loan.transactionId, cur);
    }
  }

  // 1. Apply split-level adjustments first
  if (splitAdj.size > 0) {
    for (const line of lines) {
      if (line.splitId === null) continue;
      const adj = splitAdj.get(`${line.transactionId}|${line.splitId}`);
      if (!adj) continue;

      if (adj.outflow > 0n && line.signedBaseMinor < 0n && line.sourceMinor < 0n) {
        const absOrig = -line.sourceMinor;
        const absBase = -line.signedBaseMinor;
        const deductOrig = adj.outflow <= absOrig ? adj.outflow : absOrig;
        const deductBase = convertOriginalDeductionToBase(
          deductOrig,
          absOrig,
          absBase,
        );
        line.sourceMinor = assertPgBigInt(
          line.sourceMinor + deductOrig,
          "split loan source outflow adjust",
        );
        line.signedBaseMinor = assertPgBigInt(
          line.signedBaseMinor + deductBase,
          "split loan base outflow adjust",
        );
      }

      if (adj.inflow > 0n && line.signedBaseMinor > 0n && line.sourceMinor > 0n) {
        const absOrig = line.sourceMinor;
        const absBase = line.signedBaseMinor;
        const deductOrig = adj.inflow <= absOrig ? adj.inflow : absOrig;
        const deductBase = convertOriginalDeductionToBase(
          deductOrig,
          absOrig,
          absBase,
        );
        line.sourceMinor = assertPgBigInt(
          line.sourceMinor - deductOrig,
          "split loan source inflow adjust",
        );
        line.signedBaseMinor = assertPgBigInt(
          line.signedBaseMinor - deductBase,
          "split loan base inflow adjust",
        );
      }
    }
  }

  // 2. Apply whole-transaction adjustments (works for both unsplit and split transactions)
  if (wholeTxAdj.size > 0) {
    const compareLinesByStableId = (
      a: MutableLedgerLineForPersonalLoans,
      b: MutableLedgerLineForPersonalLoans,
    ): number => {
      if (a.transactionId !== b.transactionId) {
        return a.transactionId < b.transactionId ? -1 : 1;
      }
      const aSp = a.splitId ?? "";
      const bSp = b.splitId ?? "";
      if (aSp !== bSp) {
        return aSp < bSp ? -1 : 1;
      }
      return 0;
    };

    const linesByTx = new Map<Id, T[]>();
    for (const line of lines) {
      const arr = linesByTx.get(line.transactionId) ?? [];
      arr.push(line);
      linesByTx.set(line.transactionId, arr);
    }

    for (const [txId, adj] of wholeTxAdj.entries()) {
      const txLines = linesByTx.get(txId);
      if (!txLines || txLines.length === 0) continue;

      if (adj.outflow > 0n) {
        const negLines = txLines
          .filter((l) => l.signedBaseMinor < 0n && l.sourceMinor < 0n)
          .sort(compareLinesByStableId);
        const totalAvailOrig = negLines.reduce(
          (acc, l) => assertPgBigInt(acc + -l.sourceMinor, "neg avail orig"),
          0n,
        );
        const totalAvailBase = negLines.reduce(
          (acc, l) => assertPgBigInt(acc + -l.signedBaseMinor, "neg avail base"),
          0n,
        );
        if (totalAvailOrig > 0n && totalAvailBase > 0n) {
          const targetOrig =
            adj.outflow <= totalAvailOrig ? adj.outflow : totalAvailOrig;
          const targetBase = convertOriginalDeductionToBase(
            targetOrig,
            totalAvailOrig,
            totalAvailBase,
          );
          const origAllocs = allocateLargestRemainder(
            targetOrig,
            negLines.map((l) => -l.sourceMinor),
          );
          const baseAllocs = allocateLargestRemainder(
            targetBase,
            negLines.map((l) => -l.signedBaseMinor),
          );
          for (let i = 0; i < negLines.length; i += 1) {
            negLines[i]!.sourceMinor = assertPgBigInt(
              negLines[i]!.sourceMinor + origAllocs[i]!,
              "tx loan source outflow adjust",
            );
            negLines[i]!.signedBaseMinor = assertPgBigInt(
              negLines[i]!.signedBaseMinor + baseAllocs[i]!,
              "tx loan base outflow adjust",
            );
          }
        }
      }

      if (adj.inflow > 0n) {
        const posLines = txLines
          .filter((l) => l.signedBaseMinor > 0n && l.sourceMinor > 0n)
          .sort(compareLinesByStableId);
        const totalAvailOrig = posLines.reduce(
          (acc, l) => assertPgBigInt(acc + l.sourceMinor, "pos avail orig"),
          0n,
        );
        const totalAvailBase = posLines.reduce(
          (acc, l) => assertPgBigInt(acc + l.signedBaseMinor, "pos avail base"),
          0n,
        );
        if (totalAvailOrig > 0n && totalAvailBase > 0n) {
          const targetOrig =
            adj.inflow <= totalAvailOrig ? adj.inflow : totalAvailOrig;
          const targetBase = convertOriginalDeductionToBase(
            targetOrig,
            totalAvailOrig,
            totalAvailBase,
          );
          const origAllocs = allocateLargestRemainder(
            targetOrig,
            posLines.map((l) => l.sourceMinor),
          );
          const baseAllocs = allocateLargestRemainder(
            targetBase,
            posLines.map((l) => l.signedBaseMinor),
          );
          for (let i = 0; i < posLines.length; i += 1) {
            posLines[i]!.sourceMinor = assertPgBigInt(
              posLines[i]!.sourceMinor - origAllocs[i]!,
              "tx loan source inflow adjust",
            );
            posLines[i]!.signedBaseMinor = assertPgBigInt(
              posLines[i]!.signedBaseMinor - baseAllocs[i]!,
              "tx loan base inflow adjust",
            );
          }
        }
      }
    }
  }
}

/**
 * Mutates `lines` in place to exclude bank/cash debt repayments from ordinary
 * income (`expense`/`lent` receivable repayments) and ordinary consumption
 * (`borrowed` payable repayments), unconditionally even after disabling
 * `personal_loans`. Any explicit `'separate'` surplus beyond `amountMinor`
 * remains untouched on the transaction line.
 */
export function applyPersonalSettlementAdjustmentsToLines<
  T extends MutableLedgerLineForPersonalLoans,
>(
  lines: readonly T[],
  settlements: readonly PersonalSettlementLineAdjustmentInput[],
): void {
  if (lines.length === 0 || settlements.length === 0) {
    return;
  }

  // Receivable repayment (`expense`/`lent`) is an inflow -> deduct from positive lines (`borrowed` slot in applyPersonalLoanAdjustmentsToLines).
  // Payable repayment (`borrowed`) is an outflow -> deduct from negative lines (`lent` slot in applyPersonalLoanAdjustmentsToLines).
  const mapped: PersonalLoanLineAdjustmentInput[] = [];
  for (const s of settlements) {
    const amt = assertPgBigInt(s.amountMinor, "settlement amountMinor");
    if (amt <= 0n) continue;
    mapped.push({
      transactionId: s.transactionId,
      splitId: null,
      kind: s.claimKind === "borrowed" ? "lent" : "borrowed",
      principalMinor: amt,
    });
  }
  applyPersonalLoanAdjustmentsToLines(lines, mapped, { cautious: false });
}

export interface GetPersonalSettlementsOptions {
  readonly scopeIds?: readonly Id[];
  /**
   * Optional set of transaction IDs excluded from AI/MCP financial reports
   * (e.g. bank transactions reconciled with child allowance entries).
   */
  readonly excludeTransactionIds?: readonly Id[];
}

function getQueryClient(tx: LedgerTx): SqlQueryClient {
  if ("client" in tx && tx.client && typeof tx.client.query === "function") {
    return tx.client;
  }
  if ("query" in tx && typeof tx.query === "function") {
    return tx;
  }
  throw new TypeError("Invalid transaction handle: expected a SQL query client");
}

async function resolveVisibleScopeIds(
  client: SqlQueryClient,
  view: View,
  explicitScopeIds?: readonly Id[],
): Promise<Id[]> {
  if (!VIEW_SET.has(view)) {
    throw new ValidationError(
      `Invalid view scope "${String(view)}": expected one of mine, ours, all`,
      { code: "INVALID_VIEW" },
    );
  }
  let sql: string;
  if (view === "mine") {
    sql = `SELECT id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'private'
             AND owner_user_id = app_rls.ctx_user_id()
           ORDER BY visibility ASC, id ASC`;
  } else if (view === "ours") {
    sql = `SELECT id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND visibility = 'shared'
           ORDER BY visibility ASC, id ASC`;
  } else {
    sql = `SELECT id
           FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()
             AND (
               visibility = 'shared'
               OR (visibility = 'private' AND owner_user_id = app_rls.ctx_user_id())
             )
           ORDER BY visibility ASC, id ASC`;
  }

  const res = await client.query(sql);
  const allowed = (res.rows as ReadonlyArray<{ readonly id: string }>).map(
    (r) => r.id,
  );
  if (explicitScopeIds === undefined) {
    return allowed;
  }

  const allowedByLower = new Map<string, Id>(
    allowed.map((id) => [id.toLowerCase(), id]),
  );
  const narrowed: Id[] = [];
  const seen = new Set<string>();
  for (const rawId of explicitScopeIds) {
    if (!isUuid(rawId)) {
      throw new ValidationError("Invalid scopeId: expected UUID", {
        code: "INVALID_SCOPE",
      });
    }
    const lower = rawId.toLowerCase();
    const canonical = allowedByLower.get(lower);
    if (!canonical) {
      throw new ForbiddenError(
        "Requested scope is outside caller's visible scopes for the active view",
        { code: "FORBIDDEN_SCOPE" },
      );
    }
    if (!seen.has(lower)) {
      seen.add(lower);
      narrowed.push(canonical);
    }
  }
  return narrowed;
}

interface RawPersonalLoanBalanceRow {
  readonly id: string;
  readonly kind: PersonalLoanKind;
  readonly principal_minor: string;
  readonly currency: string;
  readonly occurred_on: string;
  readonly due_on: string | null;
  readonly revision: string;
}

interface RawPersonalSettlementBalanceRow {
  readonly id: string;
  readonly claim_id: string;
  readonly counter_claim_id: string | null;
  readonly settled_on: string;
  readonly amount_minor: string;
  readonly settled_claim_minor: string;
  readonly revision: string;
}

interface RawClaimValuationBalanceRow {
  readonly id: string;
  readonly claim_id: string;
  readonly as_of: string;
  readonly recoverable_minor: string;
  readonly revision: string;
}

/**
 * Core produced contract (M3v2-23, extended in M3v2-24):
 * Evaluates open and recoverable balances for all visible personal claims
 * (`expense`, `lent`, `borrowed`) as of `asOf` under active RLS, subtracting
 * settlements (`settled_on <= asOf`) and applying overdue recoverability
 * valuations (`due_on IS NOT NULL AND asOf > due_on`, latest `as_of <= asOf`
 * clamped `<= open`).
 */
export async function getPersonalSettlements(
  tx: LedgerTx,
  view: View,
  asOf: Day,
  options: GetPersonalSettlementsOptions = {},
): Promise<CalculationReport<ClaimBalance[]>> {
  const normalizedAsOf = assertIsoDay(asOf);
  const client = getQueryClient(tx);

  const wsRes = await client.query(
    `SELECT base_currency
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const wsRow = wsRes.rows[0] as { base_currency?: string } | undefined;
  if (!wsRow || typeof wsRow.base_currency !== "string") {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  const baseCurrency: SupportedCurrency = normalizeCurrency(wsRow.base_currency);
  const scopeIds = await resolveVisibleScopeIds(client, view, options.scopeIds);

  const assumptions: string[] = [
    "Open balances subtract all recorded settlements (bank, cash, offset, write-off) on or before asOf in each claim's native currency",
    "For overdue receivables (asOf > due_on), recoverable uses the latest known claim valuation on or before asOf clamped to open balance, falling back to open",
    "Full bank cashflow is preserved on ledger accounts; loan principals and repayments are excluded from ordinary income and consumption even when personal_loans is disabled",
  ];

  if (scopeIds.length === 0) {
    return {
      value: [],
      period: { from: normalizedAsOf, to: normalizedAsOf },
      currency: baseCurrency,
      complete: true,
      missing: [],
      sources: [],
      asOf: normalizedAsOf,
      version: PERSONAL_SETTLEMENTS_CALC_VERSION,
      assumptions,
    };
  }

  const excludedTxIds =
    options.excludeTransactionIds && options.excludeTransactionIds.length > 0
      ? [...new Set(options.excludeTransactionIds.filter((id) => isUuid(id)))]
      : [];

  const res = await client.query(
    excludedTxIds.length > 0
      ? `SELECT
           id::text AS id,
           kind,
           principal_minor::text AS principal_minor,
           currency,
           to_char(occurred_on, 'YYYY-MM-DD') AS occurred_on,
           to_char(due_on, 'YYYY-MM-DD') AS due_on,
           revision::text AS revision
         FROM public.personal_loans
         WHERE scope_id = ANY($1::uuid[])
           AND occurred_on <= $2::date
           AND (transaction_id IS NULL OR NOT (transaction_id = ANY($3::uuid[])))
         ORDER BY occurred_on ASC, created_at ASC, id ASC`
      : `SELECT
           id::text AS id,
           kind,
           principal_minor::text AS principal_minor,
           currency,
           to_char(occurred_on, 'YYYY-MM-DD') AS occurred_on,
           to_char(due_on, 'YYYY-MM-DD') AS due_on,
           revision::text AS revision
         FROM public.personal_loans
         WHERE scope_id = ANY($1::uuid[])
           AND occurred_on <= $2::date
         ORDER BY occurred_on ASC, created_at ASC, id ASC`,
    excludedTxIds.length > 0
      ? [scopeIds, normalizedAsOf, excludedTxIds]
      : [scopeIds, normalizedAsOf],
  );

  const rows = res.rows as unknown as RawPersonalLoanBalanceRow[];
  const claimIds = rows.map((r) => r.id);

  const settledByClaimId = new Map<Id, bigint>();
  const latestValuationByClaimId = new Map<Id, bigint>();
  const sources: CalculationReportSource[] = [];

  if (claimIds.length > 0) {
    const settleRes = await client.query(
      excludedTxIds.length > 0
        ? `SELECT
             id::text AS id,
             claim_id::text AS claim_id,
             counter_claim_id::text AS counter_claim_id,
             to_char(settled_on, 'YYYY-MM-DD') AS settled_on,
             amount_minor::text AS amount_minor,
             settled_claim_minor::text AS settled_claim_minor,
             revision::text AS revision
           FROM public.personal_settlements
           WHERE scope_id = ANY($1::uuid[])
             AND settled_on <= $2::date
             AND (claim_id = ANY($3::uuid[]) OR counter_claim_id = ANY($3::uuid[]))
             AND (transaction_id IS NULL OR NOT (transaction_id = ANY($4::uuid[])))
           ORDER BY settled_on ASC, created_at ASC, id ASC`
        : `SELECT
             id::text AS id,
             claim_id::text AS claim_id,
             counter_claim_id::text AS counter_claim_id,
             to_char(settled_on, 'YYYY-MM-DD') AS settled_on,
             amount_minor::text AS amount_minor,
             settled_claim_minor::text AS settled_claim_minor,
             revision::text AS revision
           FROM public.personal_settlements
           WHERE scope_id = ANY($1::uuid[])
             AND settled_on <= $2::date
             AND (claim_id = ANY($3::uuid[]) OR counter_claim_id = ANY($3::uuid[]))
           ORDER BY settled_on ASC, created_at ASC, id ASC`,
      excludedTxIds.length > 0
        ? [scopeIds, normalizedAsOf, claimIds, excludedTxIds]
        : [scopeIds, normalizedAsOf, claimIds],
    );
    const settleRows =
      settleRes.rows as unknown as RawPersonalSettlementBalanceRow[];
    for (const s of settleRows) {
      const claimDelta = assertPgBigInt(
        BigInt(s.settled_claim_minor),
        "personal_settlements.settled_claim_minor",
      );
      settledByClaimId.set(
        s.claim_id,
        assertPgBigInt(
          (settledByClaimId.get(s.claim_id) ?? 0n) + claimDelta,
          "claim settled sum",
        ),
      );
      if (s.counter_claim_id !== null) {
        const counterDelta = assertPgBigInt(
          BigInt(s.amount_minor),
          "personal_settlements.amount_minor",
        );
        settledByClaimId.set(
          s.counter_claim_id,
          assertPgBigInt(
            (settledByClaimId.get(s.counter_claim_id) ?? 0n) + counterDelta,
            "counter claim settled sum",
          ),
        );
      }
      sources.push({
        id: `personal_settlement:${s.id}`,
        day: assertIsoDay(s.settled_on),
        version: BigInt(s.revision).toString(10),
      });
    }

    const valRes = await client.query(
      `SELECT
         id::text AS id,
         claim_id::text AS claim_id,
         to_char(as_of, 'YYYY-MM-DD') AS as_of,
         recoverable_minor::text AS recoverable_minor,
         revision::text AS revision
       FROM public.claim_valuations
       WHERE scope_id = ANY($1::uuid[])
         AND claim_id = ANY($2::uuid[])
         AND as_of <= $3::date
       ORDER BY as_of ASC, created_at ASC, id ASC`,
      [scopeIds, claimIds, normalizedAsOf],
    );
    const valRows = valRes.rows as unknown as RawClaimValuationBalanceRow[];
    for (const v of valRows) {
      latestValuationByClaimId.set(
        v.claim_id,
        assertPgBigInt(
          BigInt(v.recoverable_minor),
          "claim_valuations.recoverable_minor",
        ),
      );
      sources.push({
        id: `claim_valuation:${v.id}`,
        day: assertIsoDay(v.as_of),
        version: BigInt(v.revision).toString(10),
      });
    }
  }

  const balances: ClaimBalance[] = [];
  let earliestDay: Day | null = null;

  for (const row of rows) {
    const currency = normalizeCurrency(row.currency);
    const principalMinor = assertPgBigInt(
      BigInt(row.principal_minor),
      "personal_loans.principal_minor",
    );
    const settledMinor = settledByClaimId.get(row.id) ?? 0n;
    const openMinor =
      principalMinor > settledMinor ? principalMinor - settledMinor : 0n;
    const day = assertIsoDay(row.occurred_on);
    const dueOn = row.due_on ? assertIsoDay(row.due_on) : null;
    if (earliestDay === null || day < earliestDay) {
      earliestDay = day;
    }

    let recoverableMinor: bigint;
    if (row.kind === "borrowed" || openMinor === 0n) {
      recoverableMinor = 0n;
    } else if (dueOn !== null && normalizedAsOf > dueOn) {
      const latestVal = latestValuationByClaimId.get(row.id);
      recoverableMinor =
        latestVal !== undefined
          ? latestVal < openMinor
            ? latestVal
            : openMinor
          : openMinor;
    } else {
      recoverableMinor = openMinor;
    }

    const open: Money = { minor: openMinor, currency };
    const recoverable: Money = { minor: recoverableMinor, currency };

    balances.push({
      id: row.id,
      open,
      recoverable,
    });
    sources.push({
      id: `personal_loan:${row.id}`,
      day,
      version: BigInt(row.revision).toString(10),
    });
  }

  return {
    value: balances,
    period: { from: earliestDay ?? normalizedAsOf, to: normalizedAsOf },
    currency: baseCurrency,
    complete: true,
    missing: [],
    sources,
    asOf: normalizedAsOf,
    version: PERSONAL_SETTLEMENTS_CALC_VERSION,
    assumptions,
  };
}
