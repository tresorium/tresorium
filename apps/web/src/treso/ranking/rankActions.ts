import type { ModuleKey, TresoQuickActionId } from "@tresorium/core";
import {
  isTresoSignalId,
  SENSITIVE_PRIVACY_SIGNALS,
} from "../context/signalRegistry.js";

export type TresoQuickActionKind = "write" | "report";

export interface RankQuickActionsInput {
  readonly screenId: string;
  readonly realSignals?: ReadonlySet<string> | readonly string[];
  readonly enabledModules: readonly ModuleKey[];
  readonly canWrite: boolean;
  readonly privacyMasked?: boolean;
}

export interface RankedQuickActionItem {
  readonly id: TresoQuickActionId;
  readonly kind: TresoQuickActionKind;
  readonly score: number;
  readonly promoted: boolean;
}

export interface RankedQuickActionsResult {
  /** True on security / emergency screens where promoting ledger writes would distract the user. */
  readonly suppressFinancialPromotion: boolean;
  /** Ordered write actions eligible for the active workspace/role (empty for read-only viewers). */
  readonly writeActions: readonly RankedQuickActionItem[];
  /** Ordered 0-LLM read-only instant report actions (available to all roles including viewers). */
  readonly reportActions: readonly RankedQuickActionItem[];
  /** Combined ordered list for callers that render a unified strip. */
  readonly allActions: readonly RankedQuickActionItem[];
}

const WRITE_ACTION_IDS: readonly TresoQuickActionId[] = [
  "new_expense",
  "new_income",
  "new_transfer",
  "attach_receipt",
  "new_budget",
  "new_goal",
  "refresh_free_quotes",
];

const REPORT_ACTION_IDS: readonly TresoQuickActionId[] = [
  "report_spending",
  "report_budgets",
  "report_forecast",
];

const SUPPRESS_FINANCIAL_PROMOTION_SCREENS: ReadonlySet<string> = new Set([
  "security",
  "emergency_vault",
]);

/**
 * Deterministic screen-level priority boosts per Wave T3 (Paczka B §8.2).
 * Higher score appears earlier in the Mode A Quick Actions row.
 */
const SCREEN_ACTION_PRIORITY: Readonly<
  Record<string, readonly TresoQuickActionId[]>
> = {
  dashboard: ["new_expense", "new_income", "report_spending"],
  transactions: ["new_expense", "new_income", "new_transfer"],
  cashflow: ["report_spending", "new_expense"],
  budgets: ["report_budgets", "new_budget", "report_spending"],
  goals: ["new_goal", "new_transfer", "report_spending"],
  forecast: ["report_forecast", "report_spending", "new_expense"],
  capture: ["attach_receipt", "new_expense"],
  archive: ["attach_receipt", "new_expense"],
  receipt: ["attach_receipt", "new_expense"],
  wealth: ["refresh_free_quotes", "report_spending"],
  valuations: ["refresh_free_quotes"],
  investments: ["refresh_free_quotes", "new_transfer"],
  crypto: ["refresh_free_quotes"],
  metals: ["refresh_free_quotes"],
  bonds: ["refresh_free_quotes"],
  net_worth: ["refresh_free_quotes", "report_spending"],
  subscriptions: ["report_forecast", "new_expense"],
  accounts: ["new_transfer", "new_expense", "new_income"],
};

const SIGNAL_ACTION_BOOSTS: Readonly<
  Record<string, readonly TresoQuickActionId[]>
> = {
  budgets_over_limit: ["report_budgets"],
  budgets_none_configured: ["new_budget"],
  goals_none_configured: ["new_goal"],
  goals_behind_schedule: ["new_goal"],
  forecast_negative_closing: ["report_forecast"],
  receipts_pending_ocr: ["attach_receipt"],
  missing_valuations: ["refresh_free_quotes"],
  stale_valuations: ["refresh_free_quotes"],
  metals_missing_gold_quote: ["refresh_free_quotes"],
};

function isActionEligible(
  id: TresoQuickActionId,
  input: RankQuickActionsInput,
  modules: ReadonlySet<string>,
): boolean {
  const isWrite = WRITE_ACTION_IDS.includes(id);
  if (isWrite && !input.canWrite) return false;
  if (id === "new_budget" || id === "report_budgets") {
    return modules.has("budgets");
  }
  if (id === "new_goal") {
    return modules.has("goals");
  }
  if (id === "report_forecast") {
    return modules.has("subscriptions_cards");
  }
  return true;
}

function toSignalSet(
  raw: ReadonlySet<string> | readonly string[] | undefined,
  privacyMasked: boolean,
): ReadonlySet<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const sig of raw) {
    if (
      privacyMasked &&
      isTresoSignalId(sig) &&
      SENSITIVE_PRIVACY_SIGNALS.has(sig)
    ) {
      continue;
    }
    out.add(sig);
  }
  return out;
}

/**
 * Deterministically ranks Mode A Quick Actions for `TresoLocalWorkbench` based on
 * the active `screenId`, real non-sensitive signals, enabled modules, and write role.
 *
 * On sensitive security / emergency screens (`security`, `emergency_vault`), financial
 * write actions are never promoted above local guide shortcuts (`suppressFinancialPromotion: true`).
 */
export function rankModeAQuickActions(
  input: RankQuickActionsInput,
): RankedQuickActionsResult {
  const modules = new Set<string>(input.enabledModules);
  const signals = toSignalSet(input.realSignals, input.privacyMasked === true);
  const suppressFinancialPromotion = SUPPRESS_FINANCIAL_PROMOTION_SCREENS.has(
    input.screenId,
  );

  const screenOrder = SCREEN_ACTION_PRIORITY[input.screenId] ?? [];

  const scoreAction = (
    id: TresoQuickActionId,
    kind: TresoQuickActionKind,
    baseIndex: number,
  ): RankedQuickActionItem => {
    let score = 0;
    const screenIdx = screenOrder.indexOf(id);
    if (screenIdx !== -1) {
      score += 100 - screenIdx * 10;
    }
    for (const sig of signals) {
      const boosted = SIGNAL_ACTION_BOOSTS[sig];
      if (boosted && boosted.includes(id)) {
        score += 35;
      }
    }
    if (suppressFinancialPromotion && kind === "write") {
      score = 0;
    }
    return {
      id,
      kind,
      score,
      promoted: !suppressFinancialPromotion && score >= 80,
      // Keep original index as deterministic tie-breaker via sort below
      ...(baseIndex >= 0 ? {} : {}),
    };
  };

  const writeEntries = WRITE_ACTION_IDS.filter((id) =>
    isActionEligible(id, input, modules),
  ).map((id, idx) => ({
    item: scoreAction(id, "write", idx),
    idx,
  }));

  const reportEntries = REPORT_ACTION_IDS.filter((id) =>
    isActionEligible(id, input, modules),
  ).map((id, idx) => ({
    item: scoreAction(id, "report", idx),
    idx,
  }));

  const byScoreDesc = (
    a: { readonly item: RankedQuickActionItem; readonly idx: number },
    b: { readonly item: RankedQuickActionItem; readonly idx: number },
  ): number => {
    if (b.item.score !== a.item.score) return b.item.score - a.item.score;
    return a.idx - b.idx;
  };

  writeEntries.sort(byScoreDesc);
  reportEntries.sort(byScoreDesc);

  const writeActions = writeEntries.map((e) => e.item);
  const reportActions = reportEntries.map((e) => e.item);

  const combined = [
    ...writeEntries.map((e, i) => ({ item: e.item, order: i })),
    ...reportEntries.map((e, i) => ({
      item: e.item,
      order: writeEntries.length + i,
    })),
  ].sort((a, b) => {
    if (b.item.score !== a.item.score) return b.item.score - a.item.score;
    return a.order - b.order;
  });

  return {
    suppressFinancialPromotion,
    writeActions,
    reportActions,
    allActions: combined.map((c) => c.item),
  };
}
