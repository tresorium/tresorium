import type { ModuleKey, WorkspaceKind } from "@tresorium/core";
import type { AppRouteId } from "../../routeMeta.js";
import {
  SENSITIVE_PRIVACY_SIGNALS,
  type TresoSignalId,
} from "../context/signalRegistry.js";
import type { AiSkillMetaViewDto } from "../tresoChatStore.js";

export interface SkillContextRankingMeta {
  readonly name: string;
  readonly primaryScreens: readonly AppRouteId[];
  readonly subTabs?: readonly string[];
  readonly relatedScreens: readonly AppRouteId[];
  readonly boostSignals: readonly TresoSignalId[];
  readonly countries?: readonly string[];
  readonly workspaceKinds?: readonly WorkspaceKind[];
  readonly requiredModules: readonly ModuleKey[];
}

/**
 * Deterministic contextual metadata for all 14 Open Agent Skills (Paczka B §8.4).
 *
 * Weights applied strictly BEFORE `.slice()` in TresoChat & /assistant:
 * - `+100` matching `subTab` on a relevant screen
 * - `+60`  primary screen match
 * - `+30`  confirmed `realSignal` match (suppressed for sensitive signals in Privacy Mode)
 * - `+15`  related screen match
 * - `+0`   remaining eligible skills (deterministic catalog order tie-breaker)
 */
export const SKILL_CONTEXT_METADATA: Readonly<
  Record<string, SkillContextRankingMeta>
> = Object.freeze({
  "subscription-audit": {
    name: "subscription-audit",
    primaryScreens: ["subscriptions", "methods"],
    relatedScreens: ["budgets", "rules", "forecast"],
    boostSignals: ["subscriptions_upcoming_renewal", "methods_missing_card"],
    requiredModules: ["subscriptions_cards"],
  },
  "monthly-review": {
    name: "monthly-review",
    primaryScreens: ["dashboard", "cashflow", "transactions"],
    relatedScreens: ["budgets", "archive", "rules"],
    boostSignals: ["transactions_uncategorized", "budgets_over_limit"],
    requiredModules: [],
  },
  "lifestyle-creep": {
    name: "lifestyle-creep",
    primaryScreens: ["personal_inflation", "cashflow", "budgets"],
    relatedScreens: ["subscriptions", "goals"],
    boostSignals: ["personal_inflation_high", "budgets_over_limit"],
    requiredModules: [],
  },
  "big-purchase": {
    name: "big-purchase",
    primaryScreens: ["goals", "forecast", "projects"],
    relatedScreens: ["cashflow", "budgets"],
    boostSignals: [
      "goals_behind_schedule",
      "forecast_negative_closing",
      "projects_over_budget",
    ],
    requiredModules: ["subscriptions_cards"],
  },
  "debt-payoff": {
    name: "debt-payoff",
    primaryScreens: ["property", "personal_loans"],
    subTabs: ["loans", "actual", "forecast"],
    relatedScreens: ["wealth", "net_worth", "forecast", "cashflow"],
    boostSignals: ["personal_loans_overdue"],
    requiredModules: ["investments_net_worth"],
  },
  "pl-ike-ikze-year-end": {
    name: "pl-ike-ikze-year-end",
    primaryScreens: ["retirement"],
    subTabs: ["ike", "ikze", "ppk", "ppe", "oipe", "overview"],
    relatedScreens: ["investments", "tax_report", "forecast"],
    boostSignals: [
      "missing_payroll",
      "retirement_near_limit",
      "retirement_excess_warning",
    ],
    countries: ["PL"],
    requiredModules: ["investments_net_worth"],
  },
  "pl-mortgage-vs-edo": {
    name: "pl-mortgage-vs-edo",
    primaryScreens: ["property", "bonds"],
    subTabs: ["loans", "actual", "forecast", "simulation"],
    relatedScreens: ["wealth", "retirement", "forecast"],
    boostSignals: ["bonds_maturing_soon"],
    countries: ["PL"],
    requiredModules: ["investments_net_worth"],
  },
  "vehicle-tco": {
    name: "vehicle-tco",
    primaryScreens: ["property"],
    subTabs: ["vehicle_tco", "energy"],
    relatedScreens: ["valuations", "data_health"],
    boostSignals: ["property_missing_valuation"],
    requiredModules: ["asset_costs"],
  },
  "rental-performance": {
    name: "rental-performance",
    primaryScreens: ["property"],
    subTabs: ["rental"],
    relatedScreens: ["valuations", "cashflow", "data_health"],
    boostSignals: ["property_missing_valuation"],
    requiredModules: ["asset_costs"],
  },
  "contribution-rebalance": {
    name: "contribution-rebalance",
    primaryScreens: ["investments"],
    subTabs: ["planning", "planning.rebalance"],
    relatedScreens: ["wealth", "valuations"],
    boostSignals: ["missing_valuations", "portfolio_fx_missing"],
    requiredModules: ["portfolio_planning"],
  },
  "financial-independence": {
    name: "financial-independence",
    primaryScreens: ["net_worth", "wealth", "retirement"],
    subTabs: ["fire"],
    relatedScreens: ["investments", "personal_inflation", "forecast"],
    boostSignals: ["net_worth_incomplete_history", "personal_inflation_high"],
    requiredModules: ["portfolio_planning"],
  },
  "pl-oki-year-end": {
    name: "pl-oki-year-end",
    primaryScreens: ["tax_report", "investments"],
    subTabs: ["oki", "portfolios.oki"],
    relatedScreens: ["wealth"],
    boostSignals: [
      "oki_simulation",
      "oki_incomplete",
      "oki_provisional_denominator",
      "oki_valuation_gap",
      "oki_reconciliation_difference",
    ],
    countries: ["PL"],
    requiredModules: ["investments_net_worth", "country_packs"],
  },
  "contract-deadlines": {
    name: "contract-deadlines",
    primaryScreens: ["contracts"],
    relatedScreens: ["subscriptions", "forecast"],
    boostSignals: ["contracts_expiring_soon"],
    requiredModules: ["contracts"],
  },
  "accountant-checklist": {
    name: "accountant-checklist",
    primaryScreens: ["business", "accountant_pack"],
    subTabs: ["reserves", "costs", "profile", "accountant", "pack", "period"],
    relatedScreens: ["dashboard"],
    boostSignals: [
      "jdg_unpaid_reserves",
      "jdg_unconfirmed_invoices",
      "jdg_missing_profile",
      "jdg_negative_available",
    ],
    workspaceKinds: ["business"],
    countries: ["PL"],
    requiredModules: ["business"],
  },
  // Wave 4 Operational Skills (readOnly: false — writers only; server filters for viewers)
  "receipt-intake": {
    name: "receipt-intake",
    primaryScreens: ["capture", "archive", "receipt"],
    relatedScreens: ["transactions", "dashboard"],
    boostSignals: [],
    requiredModules: ["receipts_invoices"],
  },
  "quick-ledger-entry": {
    name: "quick-ledger-entry",
    primaryScreens: ["transactions", "dashboard", "accounts"],
    relatedScreens: ["budgets", "rules"],
    boostSignals: ["transactions_uncategorized"],
    requiredModules: [],
  },
  "inbox-triage": {
    name: "inbox-triage",
    primaryScreens: ["inbox"],
    relatedScreens: ["transactions", "dashboard"],
    boostSignals: [],
    requiredModules: ["inbox"],
  },
  "wealth-valuation-checkup": {
    name: "wealth-valuation-checkup",
    primaryScreens: ["valuations", "wealth", "net_worth"],
    relatedScreens: ["investments", "crypto", "metals", "bonds", "property"],
    boostSignals: ["missing_valuations", "property_missing_valuation"],
    requiredModules: ["investments_net_worth"],
  },
  "household-split-helper": {
    name: "household-split-helper",
    primaryScreens: ["household", "settlements", "personal_loans"],
    relatedScreens: ["subscriptions", "transactions"],
    boostSignals: ["personal_loans_overdue"],
    requiredModules: [],
  },
  "workspace-setup-coach": {
    name: "workspace-setup-coach",
    primaryScreens: ["onboarding", "dashboard"],
    relatedScreens: ["assistant", "ai_settings"],
    boostSignals: [],
    requiredModules: [],
  },
});

export interface RankSkillsInput {
  readonly screenId: string;
  readonly subTab?: string | null;
  readonly realSignals?: ReadonlySet<string> | readonly string[];
  readonly workspaceKind?: WorkspaceKind | null;
  readonly country?: string | null;
  readonly enabledModules?: ReadonlySet<string> | readonly string[];
  readonly privacyMasked?: boolean;
}

export interface RankedSkillEntry {
  readonly skill: AiSkillMetaViewDto;
  readonly score: number;
}

export const SKILL_SCORE_WEIGHTS = Object.freeze({
  SUB_TAB: 100,
  PRIMARY_SCREEN: 60,
  CONFIRMED_SIGNAL: 30,
  RELATED_SCREEN: 15,
  BUSINESS_WORKSPACE_AFFINITY: 80,
} as const);

function toStringSet(
  src: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> | null {
  if (src === undefined) return null;
  return src instanceof Set ? src : new Set(src);
}

/**
 * Checks strict country, workspaceKind, and enabledModules eligibility for a skill.
 */
export function isSkillEligibleForContext(
  skillName: string,
  ctx: Pick<RankSkillsInput, "country" | "workspaceKind" | "enabledModules">,
): boolean {
  const meta = SKILL_CONTEXT_METADATA[skillName];
  if (!meta) return true;

  if (meta.countries && meta.countries.length > 0) {
    const country = ctx.country?.trim().toUpperCase() ?? "";
    if (!country || !meta.countries.some((c) => c.toUpperCase() === country)) {
      return false;
    }
  }

  if (meta.workspaceKinds && meta.workspaceKinds.length > 0) {
    if (!ctx.workspaceKind || !meta.workspaceKinds.includes(ctx.workspaceKind)) {
      return false;
    }
  }

  const modSet = toStringSet(ctx.enabledModules);
  if (modSet !== null && meta.requiredModules.length > 0) {
    if (!meta.requiredModules.every((m) => modSet.has(m))) {
      return false;
    }
  }

  return true;
}

/**
 * Filters eligible skills and deterministically scores & sorts them for the
 * active `(screenId, subTab, realSignals, workspaceKind, country, enabledModules)`.
 * Must ALWAYS be applied BEFORE `.slice()` in TresoChat and `/assistant`.
 */
export function rankAndFilterSkills(
  skills: readonly AiSkillMetaViewDto[],
  input: RankSkillsInput,
): readonly RankedSkillEntry[] {
  const signalSet = toStringSet(input.realSignals) ?? new Set<string>();
  const screenId = input.screenId;
  const subTab = input.subTab ?? null;
  const privacyMasked = input.privacyMasked === true;

  const ranked: Array<{
    readonly skill: AiSkillMetaViewDto;
    readonly score: number;
    readonly index: number;
  }> = [];

  for (let index = 0; index < skills.length; index += 1) {
    const skill = skills[index]!;
    if (!isSkillEligibleForContext(skill.name, input)) {
      continue;
    }

    const meta = SKILL_CONTEXT_METADATA[skill.name];
    let score = 0;

    if (meta) {
      const isPrimary = meta.primaryScreens.includes(screenId as AppRouteId);
      const isRelated =
        !isPrimary && meta.relatedScreens.includes(screenId as AppRouteId);
      const matchesSubTab =
        subTab !== null &&
        Array.isArray(meta.subTabs) &&
        meta.subTabs.includes(subTab) &&
        (isPrimary || isRelated);

      if (matchesSubTab) {
        score += SKILL_SCORE_WEIGHTS.SUB_TAB;
      }
      if (isPrimary) {
        score += SKILL_SCORE_WEIGHTS.PRIMARY_SCREEN;
      } else if (isRelated) {
        score += SKILL_SCORE_WEIGHTS.RELATED_SCREEN;
      }

      const hasConfirmedSignal = meta.boostSignals.some((sig) => {
        if (!signalSet.has(sig)) return false;
        if (privacyMasked && SENSITIVE_PRIVACY_SIGNALS.has(sig)) return false;
        return true;
      });
      if (hasConfirmedSignal) {
        score += SKILL_SCORE_WEIGHTS.CONFIRMED_SIGNAL;
      }

      // In a JDG/business workspace, surface business-scoped skills (e.g. accountant-checklist) at #1
      if (
        input.workspaceKind === "business" &&
        meta.workspaceKinds?.includes("business")
      ) {
        score += SKILL_SCORE_WEIGHTS.BUSINESS_WORKSPACE_AFFINITY;
      }
    }

    ranked.push({ skill, score, index });
  }

  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  return ranked.map(({ skill, score }) => ({ skill, score }));
}
