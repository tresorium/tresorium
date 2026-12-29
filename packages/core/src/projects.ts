import {
  assertIsoDay,
  assertPgBigInt,
  convertMoney,
  normalizeCurrency,
  reducePositiveRatio,
  type SupportedCurrency,
} from "./money.js";
import type { Quote } from "./ports.js";
import {
  type Currency,
  type Day,
  type Id,
  ValidationError,
} from "./types.js";

export const PROJECT_STATUSES = [
  "planned",
  "active",
  "completed",
  "archived",
] as const;

export type ProjectLifecycleStatus = (typeof PROJECT_STATUSES)[number];

export const PROJECT_PART_KINDS = [
  "expense",
  "refund",
  "planned_expense",
  "expected_refund",
] as const;

export type ProjectPartKind = (typeof PROJECT_PART_KINDS)[number];

export const PROJECT_STATUS_CALC_VERSION = "projects.status.v1" as const;
export const TYPICAL_SPEND_CALC_VERSION = "projects.typical_spend.v1" as const;

const PROJECT_STATUS_SET: ReadonlySet<string> = new Set(PROJECT_STATUSES);
const PROJECT_PART_KIND_SET: ReadonlySet<string> = new Set(PROJECT_PART_KINDS);

export function isProjectLifecycleStatus(
  value: unknown,
): value is ProjectLifecycleStatus {
  return typeof value === "string" && PROJECT_STATUS_SET.has(value);
}

export function isProjectPartKind(value: unknown): value is ProjectPartKind {
  return typeof value === "string" && PROJECT_PART_KIND_SET.has(value);
}

/**
 * Core 3-currency project financial summary required by M3v2-22:
 * - `remaining = budgetMinor - spent + received`
 * - `estimate = spent + planned - received - expected`
 * - `baseSpent` is the exact frozen historical expense total in workspace base currency.
 */
export interface ProjectStatus {
  readonly spent: bigint;
  readonly planned: bigint;
  readonly received: bigint;
  readonly expected: bigint;
  readonly remaining: bigint;
  readonly estimate: bigint;
  readonly baseSpent: bigint;
}

export interface ProjectScenarioFx {
  readonly n: bigint;
  readonly d: bigint;
  readonly source: string;
}

export interface ProjectPartCalculationInput {
  readonly id: Id;
  readonly partKind: ProjectPartKind;
  readonly originalMinor: bigint;
  readonly originalCurrency: Currency;
  readonly projectMinor: bigint | null;
  readonly baseMinor: bigint | null;
  readonly categoryId: Id | null;
  readonly occurredOn: Day;
  readonly label: string | null;
  readonly transactionId?: Id | null;
  readonly splitId?: Id | null;
  readonly projectFxSource?: string | null;
  readonly baseFxSource?: string | null;
  readonly scenarioFx: ProjectScenarioFx | null;
}

export interface ProjectLimitInput {
  readonly categoryId: Id;
  readonly categoryName: string;
  readonly limitMinor: bigint;
}

export interface ProjectCategoryOverrun {
  readonly categoryId: Id;
  readonly categoryName: string;
  readonly limitMinor: bigint;
  readonly spentMinor: bigint;
  readonly receivedMinor: bigint;
  readonly netSpentMinor: bigint;
  readonly plannedMinor: bigint | null;
  readonly expectedMinor: bigint | null;
  readonly overrunMinor: bigint;
  readonly isOverrun: boolean;
  readonly projectedNetMinor: bigint | null;
  readonly projectedOverrunMinor: bigint | null;
}

export interface ProjectTopExpenseItem {
  readonly partId: Id;
  readonly transactionId: Id | null;
  readonly splitId: Id | null;
  readonly label: string;
  readonly categoryId: Id | null;
  readonly categoryName: string | null;
  readonly occurredOn: Day;
  readonly originalMinor: bigint;
  readonly originalCurrency: SupportedCurrency;
  readonly projectMinor: bigint;
  readonly projectCurrency: SupportedCurrency;
  readonly baseMinor: bigint;
  readonly baseCurrency: SupportedCurrency;
  readonly projectFxSource: string | null;
  readonly baseFxSource: string | null;
}

export interface ComputeProjectStatusInput {
  readonly budgetMinor: bigint;
  readonly projectCurrency: Currency;
  readonly baseCurrency: Currency;
  readonly parts: readonly ProjectPartCalculationInput[];
  readonly cachedQuotesToProject?: ReadonlyMap<SupportedCurrency, Quote>;
  readonly limits?: readonly ProjectLimitInput[];
  readonly categoryNames?: ReadonlyMap<Id, string>;
  readonly topExpensesLimit?: number;
}

export interface ResolvedPlannedPartValuation {
  readonly projectMinor: bigint;
  readonly cachedQuote: Quote | null;
}

export interface ComputeProjectStatusResult {
  readonly complete: boolean;
  readonly value: ProjectStatus | null;
  readonly missing: string[];
  readonly actualSpent: bigint;
  readonly actualReceived: bigint;
  readonly actualBaseSpent: bigint;
  readonly actualBaseReceived: bigint;
  readonly remaining: bigint;
  readonly categoryOverruns: readonly ProjectCategoryOverrun[];
  readonly topExpenses: readonly ProjectTopExpenseItem[];
  readonly resolvedPlannedParts: ReadonlyMap<Id, ResolvedPlannedPartValuation>;
  readonly usedCachedQuotes: readonly Quote[];
  readonly assumptions: string[];
}

function resolvePlannedProjectMinor(
  part: ProjectPartCalculationInput,
  projectCurrency: SupportedCurrency,
  cachedQuotesToProject?: ReadonlyMap<SupportedCurrency, Quote>,
): {
  readonly minor: bigint | null;
  readonly usedScenario: boolean;
  readonly usedCachedQuote: Quote | null;
  readonly missingCode: string | null;
} {
  const origCcy = normalizeCurrency(part.originalCurrency);
  const origMinor = assertPgBigInt(part.originalMinor, "project part originalMinor");
  if (origMinor <= 0n) {
    throw new ValidationError("Project part originalMinor must be strictly positive", {
      code: "INVALID_PROJECT_PART_AMOUNT",
    });
  }

  if (origCcy === projectCurrency) {
    return {
      minor: origMinor,
      usedScenario: false,
      usedCachedQuote: null,
      missingCode: null,
    };
  }

  if (part.scenarioFx !== null) {
    const ratio = reducePositiveRatio(part.scenarioFx.n, part.scenarioFx.d);
    const converted = convertMoney(
      { minor: origMinor, currency: origCcy },
      {
        instrument: `${origCcy}/${projectCurrency}`,
        currency: projectCurrency,
        value: ratio,
        at: `${assertIsoDay(part.occurredOn)}T00:00:00.000Z`,
        source: part.scenarioFx.source,
        basis: "fixing",
      },
    );
    return {
      minor: converted.minor,
      usedScenario: true,
      usedCachedQuote: null,
      missingCode: null,
    };
  }

  const cached = cachedQuotesToProject?.get(origCcy);
  if (cached) {
    const converted = convertMoney(
      { minor: origMinor, currency: origCcy },
      cached,
    );
    return {
      minor: converted.minor,
      usedScenario: false,
      usedCachedQuote: cached,
      missingCode: null,
    };
  }

  return {
    minor: null,
    usedScenario: false,
    usedCachedQuote: null,
    missingCode: `MISSING_PROJECT_FX:${origCcy}/${projectCurrency}:${part.id}`,
  };
}

/**
 * Pure deterministic calculation of 3-currency project status, category overruns,
 * and top expense items.
 *
 * Invariants:
 * - Zero IEEE-754 floating-point conversions (strict `bigint` minor units + rational ratios).
 * - Historical actual parts use exclusively their frozen `projectMinor` and `baseMinor`;
 *   scenario FX applies strictly to `planned_expense` and `expected_refund` rows.
 * - Missing FX for any part marks `complete = false`, `value = null`, and records the exact
 *   missing FX code (never silently substituting `0n`).
 */
export function computeProjectStatus(
  input: ComputeProjectStatusInput,
): ComputeProjectStatusResult {
  const budgetMinor = assertPgBigInt(input.budgetMinor, "project budgetMinor");
  if (budgetMinor < 0n) {
    throw new ValidationError("Project budgetMinor cannot be negative", {
      code: "INVALID_PROJECT_BUDGET",
    });
  }

  const projectCurrency = normalizeCurrency(input.projectCurrency);
  const baseCurrency = normalizeCurrency(input.baseCurrency);
  const topLimit = input.topExpensesLimit ?? 10;

  let actualSpent = 0n;
  let actualReceived = 0n;
  let actualBaseSpent = 0n;
  let actualBaseReceived = 0n;
  let plannedTotal = 0n;
  let expectedTotal = 0n;

  const missing: string[] = [];
  let complete = true;
  let usedScenarioFx = false;
  const resolvedPlannedParts = new Map<Id, ResolvedPlannedPartValuation>();
  const usedCachedQuotes: Quote[] = [];
  const seenCachedQuoteKeys = new Set<string>();

  interface CatAccum {
    spent: bigint;
    received: bigint;
    planned: bigint;
    expected: bigint;
    plannedIncomplete: boolean;
    expectedIncomplete: boolean;
  }

  const catAccumMap = new Map<Id, CatAccum>();
  const getCatAccum = (catId: Id): CatAccum => {
    let entry = catAccumMap.get(catId);
    if (!entry) {
      entry = {
        spent: 0n,
        received: 0n,
        planned: 0n,
        expected: 0n,
        plannedIncomplete: false,
        expectedIncomplete: false,
      };
      catAccumMap.set(catId, entry);
    }
    return entry;
  };

  const expenseCandidates: ProjectTopExpenseItem[] = [];

  for (const part of input.parts) {
    const origCcy = normalizeCurrency(part.originalCurrency);
    const origMinor = assertPgBigInt(part.originalMinor, "part originalMinor");
    const day = assertIsoDay(part.occurredOn);

    if (part.partKind === "expense" || part.partKind === "refund") {
      if (part.projectMinor === null || part.baseMinor === null) {
        complete = false;
        missing.push(
          `MISSING_FROZEN_FX:${origCcy}/${projectCurrency}:${part.id}`,
        );
        continue;
      }
      const projMinor = assertPgBigInt(part.projectMinor, "part projectMinor");
      const baseMinor = assertPgBigInt(part.baseMinor, "part baseMinor");
      if (projMinor <= 0n || baseMinor <= 0n) {
        throw new ValidationError(
          "Actual project part projectMinor and baseMinor must be positive",
          { code: "INVALID_PROJECT_PART_AMOUNT" },
        );
      }

      if (part.partKind === "expense") {
        actualSpent = assertPgBigInt(actualSpent + projMinor, "project spent");
        actualBaseSpent = assertPgBigInt(
          actualBaseSpent + baseMinor,
          "project baseSpent",
        );
        if (part.categoryId) {
          const acc = getCatAccum(part.categoryId);
          acc.spent = assertPgBigInt(acc.spent + projMinor, "cat spent");
        }
        expenseCandidates.push({
          partId: part.id,
          transactionId: part.transactionId ?? null,
          splitId: part.splitId ?? null,
          label: part.label?.trim() || "Expense",
          categoryId: part.categoryId,
          categoryName:
            part.categoryId !== null
              ? (input.categoryNames?.get(part.categoryId) ?? null)
              : null,
          occurredOn: day,
          originalMinor: origMinor,
          originalCurrency: origCcy,
          projectMinor: projMinor,
          projectCurrency,
          baseMinor,
          baseCurrency,
          projectFxSource: part.projectFxSource ?? null,
          baseFxSource: part.baseFxSource ?? null,
        });
      } else {
        actualReceived = assertPgBigInt(
          actualReceived + projMinor,
          "project received",
        );
        actualBaseReceived = assertPgBigInt(
          actualBaseReceived + baseMinor,
          "project baseReceived",
        );
        if (part.categoryId) {
          const acc = getCatAccum(part.categoryId);
          acc.received = assertPgBigInt(
            acc.received + projMinor,
            "cat received",
          );
        }
      }
    } else if (
      part.partKind === "planned_expense" ||
      part.partKind === "expected_refund"
    ) {
      const resolved = resolvePlannedProjectMinor(
        part,
        projectCurrency,
        input.cachedQuotesToProject,
      );
      if (resolved.usedScenario) {
        usedScenarioFx = true;
      }
      if (resolved.minor === null) {
        complete = false;
        if (resolved.missingCode) {
          missing.push(resolved.missingCode);
        }
        if (part.categoryId) {
          const acc = getCatAccum(part.categoryId);
          if (part.partKind === "planned_expense") {
            acc.plannedIncomplete = true;
          } else {
            acc.expectedIncomplete = true;
          }
        }
        continue;
      }

      resolvedPlannedParts.set(part.id, {
        projectMinor: resolved.minor,
        cachedQuote: resolved.usedCachedQuote,
      });
      if (resolved.usedCachedQuote) {
        const q = resolved.usedCachedQuote;
        const qKey = `${q.instrument}|${q.source}|${q.at}`;
        if (!seenCachedQuoteKeys.has(qKey)) {
          seenCachedQuoteKeys.add(qKey);
          usedCachedQuotes.push(q);
        }
      }

      if (part.partKind === "planned_expense") {
        plannedTotal = assertPgBigInt(
          plannedTotal + resolved.minor,
          "project planned",
        );
        if (part.categoryId) {
          const acc = getCatAccum(part.categoryId);
          acc.planned = assertPgBigInt(
            acc.planned + resolved.minor,
            "cat planned",
          );
        }
      } else {
        expectedTotal = assertPgBigInt(
          expectedTotal + resolved.minor,
          "project expected",
        );
        if (part.categoryId) {
          const acc = getCatAccum(part.categoryId);
          acc.expected = assertPgBigInt(
            acc.expected + resolved.minor,
            "cat expected",
          );
        }
      }
    }
  }

  const remaining = assertPgBigInt(
    budgetMinor - actualSpent + actualReceived,
    "project remaining",
  );

  const value: ProjectStatus | null = complete
    ? {
        spent: actualSpent,
        planned: plannedTotal,
        received: actualReceived,
        expected: expectedTotal,
        remaining,
        estimate: assertPgBigInt(
          actualSpent + plannedTotal - actualReceived - expectedTotal,
          "project estimate",
        ),
        baseSpent: actualBaseSpent,
      }
    : null;

  const categoryOverruns: ProjectCategoryOverrun[] = (input.limits ?? []).map(
    (lim) => {
      const limitMinor = assertPgBigInt(lim.limitMinor, "category limitMinor");
      const acc = catAccumMap.get(lim.categoryId);
      const spentMinor = acc?.spent ?? 0n;
      const receivedMinor = acc?.received ?? 0n;
      const netSpentMinor = assertPgBigInt(
        spentMinor - receivedMinor,
        "category netSpentMinor",
      );
      const overrunMinor =
        netSpentMinor > limitMinor
          ? assertPgBigInt(netSpentMinor - limitMinor, "category overrunMinor")
          : 0n;
      const plannedMinor = acc?.plannedIncomplete ? null : (acc?.planned ?? 0n);
      const expectedMinor = acc?.expectedIncomplete
        ? null
        : (acc?.expected ?? 0n);
      const projectedNetMinor =
        plannedMinor !== null && expectedMinor !== null
          ? assertPgBigInt(
              netSpentMinor + plannedMinor - expectedMinor,
              "category projectedNetMinor",
            )
          : null;
      const projectedOverrunMinor =
        projectedNetMinor !== null
          ? projectedNetMinor > limitMinor
            ? assertPgBigInt(
                projectedNetMinor - limitMinor,
                "category projectedOverrunMinor",
              )
            : 0n
          : null;
      return {
        categoryId: lim.categoryId,
        categoryName: lim.categoryName,
        limitMinor,
        spentMinor,
        receivedMinor,
        netSpentMinor,
        plannedMinor,
        expectedMinor,
        overrunMinor,
        isOverrun: overrunMinor > 0n,
        projectedNetMinor,
        projectedOverrunMinor,
      };
    },
  );

  categoryOverruns.sort((a, b) => {
    if (a.overrunMinor !== b.overrunMinor) {
      return a.overrunMinor > b.overrunMinor ? -1 : 1;
    }
    if (a.netSpentMinor !== b.netSpentMinor) {
      return a.netSpentMinor > b.netSpentMinor ? -1 : 1;
    }
    return a.categoryName.localeCompare(b.categoryName);
  });

  expenseCandidates.sort((a, b) => {
    if (a.projectMinor !== b.projectMinor) {
      return a.projectMinor > b.projectMinor ? -1 : 1;
    }
    if (a.occurredOn !== b.occurredOn) {
      return a.occurredOn > b.occurredOn ? -1 : 1;
    }
    return a.partId.localeCompare(b.partId);
  });

  const topExpenses = expenseCandidates.slice(0, Math.max(0, topLimit));

  const assumptions: string[] = [
    `Remaining equals budget (${projectCurrency}) minus actual spent plus actual received refunds`,
    "Estimate equals actual spent plus planned expenses minus received and expected refunds",
    "Historical ledger allocations use frozen transaction-date FX rates in both project and workspace base currencies",
  ];
  if (usedScenarioFx) {
    assumptions.push(
      "Planned foreign-currency entries use their separate scenario FX rate without altering historical entries",
    );
  }
  if (usedCachedQuotes.length > 0) {
    assumptions.push(
      "Planned foreign-currency entries without scenario FX use cached fixing quotes as of the valuation date",
    );
  }
  if (!complete) {
    assumptions.push(
      "Report is incomplete because one or more foreign-currency entries lack an FX rate; missing items are never treated as zero",
    );
  }

  return {
    complete,
    value,
    missing,
    actualSpent,
    actualReceived,
    actualBaseSpent,
    actualBaseReceived,
    remaining,
    categoryOverruns,
    topExpenses,
    resolvedPlannedParts,
    usedCachedQuotes,
    assumptions,
  };
}
