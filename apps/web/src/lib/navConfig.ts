import type { ModuleKey, WorkspaceKind } from "@tresorium/core";
import type { AppRouteId } from "../routeMeta.js";

export type UiNavMode = "simple" | "full";

export interface NavItemDescriptor {
  readonly id: AppRouteId;
  readonly labelKey: string;
  readonly testId: string;
  readonly group: string;
  readonly groupLabelKey?: string;
  readonly subgroup?: string;
  readonly subgroupLabelKey?: string;
  readonly badge?: string;
}

export interface NavGroupModel {
  readonly key: string;
  readonly labelKey?: string;
  readonly collapsible: boolean;
  readonly defaultCollapsed?: boolean;
  readonly items: readonly NavItemDescriptor[];
}

export interface NavigationModel {
  readonly navMode: UiNavMode;
  readonly primaryIds: readonly AppRouteId[];
  readonly groups: readonly NavGroupModel[];
  readonly allItemIds: readonly AppRouteId[];
}

export interface BuildNavigationModelInput {
  readonly navMode: UiNavMode;
  readonly workspaceKind: WorkspaceKind;
  readonly enabledModules: readonly ModuleKey[];
  readonly onboardingCompleted: boolean;
}

export interface MobileDockSlotDescriptor {
  readonly id:
    | "dashboard"
    | "transactions"
    | "quick_add"
    | "wealth"
    | "business"
    | "more";
  readonly labelKey: string;
  readonly testId: string;
  readonly isFab?: boolean;
}

export function buildMobileDockSlots(
  workspaceKind: WorkspaceKind = "personal",
): readonly MobileDockSlotDescriptor[] {
  if (workspaceKind === "business") {
    return [
      {
        id: "dashboard",
        labelKey: "nav.start",
        testId: "mobile-dock-dashboard",
      },
      {
        id: "transactions",
        labelKey: "nav.businessIncome",
        testId: "mobile-dock-transactions",
      },
      {
        id: "quick_add",
        labelKey: "mobileDock.quickAdd",
        testId: "mobile-dock-quick-add",
        isFab: true,
      },
      {
        id: "business",
        labelKey: "nav.businessCosts",
        testId: "mobile-dock-business",
      },
      {
        id: "more",
        labelKey: "nav.moreGroup",
        testId: "mobile-dock-more",
      },
    ];
  }
  return [
    {
      id: "dashboard",
      labelKey: "nav.start",
      testId: "mobile-dock-dashboard",
    },
    {
      id: "transactions",
      labelKey: "nav.transactionsShort",
      testId: "mobile-dock-transactions",
    },
    {
      id: "quick_add",
      labelKey: "mobileDock.quickAdd",
      testId: "mobile-dock-quick-add",
      isFab: true,
    },
    {
      id: "wealth",
      labelKey: "nav.wealthHub",
      testId: "mobile-dock-wealth",
    },
    {
      id: "more",
      labelKey: "nav.moreGroup",
      testId: "mobile-dock-more",
    },
  ];
}

export function buildNavigationModel(
  input: BuildNavigationModelInput,
): NavigationModel {
  const mods = new Set<ModuleKey>(input.enabledModules);
  const budgetsEnabled = mods.has("budgets");
  const goalsEnabled = mods.has("goals");
  const investmentsEnabled = mods.has("investments_net_worth");
  const householdEnabled = mods.has("household");
  const receiptsEnabled = mods.has("receipts_invoices");
  const subscriptionsCardsEnabled = mods.has("subscriptions_cards");
  const dataHealthEnabled = mods.has("data_health");
  const inboxEnabled = mods.has("inbox");
  const projectsEnabled = mods.has("projects");
  const personalLoansEnabled = mods.has("personal_loans");
  const contractsEnabled = mods.has("contracts");
  const personalInflationEnabled = mods.has("personal_inflation");
  const emergencyVaultEnabled = mods.has("emergency_vault");
  const familyAllowancesEnabled = mods.has("family_allowances");
  const businessEnabled =
    input.workspaceKind === "business" && mods.has("business");

  if (input.navMode === "simple") {
    const primaryItems: NavItemDescriptor[] = [];

    if (input.workspaceKind === "business") {
      primaryItems.push(
        {
          id: "dashboard",
          labelKey: "nav.start",
          testId: "nav-dashboard",
          group: "primary",
        },
        {
          id: "transactions",
          labelKey: "nav.businessIncome",
          testId: "nav-transactions",
          group: "primary",
        },
        ...(businessEnabled
          ? [
              {
                id: "business" as const,
                labelKey: "nav.businessCosts",
                testId: "nav-business",
                group: "primary",
              },
            ]
          : []),
        ...(receiptsEnabled
          ? [
              {
                id: "archive" as const,
                labelKey: "nav.businessDocuments",
                testId: "nav-archive",
                group: "primary",
              },
            ]
          : [
              {
                id: "import" as const,
                labelKey: "nav.import",
                testId: "nav-import",
                group: "primary",
              },
            ]),
        {
          id: "accountant_pack",
          labelKey: "nav.businessAccountant",
          testId: "nav-accountant-pack",
          group: "primary",
        },
      );
    } else {
      primaryItems.push(
        {
          id: "dashboard",
          labelKey: "nav.start",
          testId: "nav-dashboard",
          group: "primary",
        },
        {
          id: "transactions",
          labelKey: "nav.transactionsShort",
          testId: "nav-transactions",
          group: "primary",
        },
      );
      if (budgetsEnabled) {
        primaryItems.push({
          id: "budgets",
          labelKey: "nav.budgets",
          testId: "nav-budgets",
          group: "primary",
        });
      }
      if (goalsEnabled) {
        primaryItems.push({
          id: "goals",
          labelKey: "nav.goals",
          testId: "nav-goals",
          group: "primary",
        });
      }
      // Wealth Hub is ALWAYS accessible (even without investments_net_worth)
      primaryItems.push({
        id: "wealth",
        labelKey: "nav.wealthHub",
        testId: "nav-wealth",
        group: "primary",
      });
    }

    const primarySet = new Set<AppRouteId>(primaryItems.map((i) => i.id));
    const moreItems: NavItemDescriptor[] = [];
    const pushMore = (
      subgroup: "daily" | "planning" | "wealth" | "system",
      item: Omit<
        NavItemDescriptor,
        "group" | "groupLabelKey" | "subgroup" | "subgroupLabelKey"
      >,
    ) => {
      if (primarySet.has(item.id)) return;
      moreItems.push({
        ...item,
        group: "more",
        groupLabelKey: "nav.moreGroup",
        subgroup,
        subgroupLabelKey: `nav.groups.${subgroup}`,
      });
    };

    // Daily subgroup
    pushMore("daily", { id: "accounts", labelKey: "nav.accounts", testId: "nav-accounts" });
    pushMore("daily", { id: "cashflow", labelKey: "nav.cashflow", testId: "nav-cashflow" });
    if (inboxEnabled) {
      pushMore("daily", { id: "inbox", labelKey: "modules.inbox.title", testId: "nav-inbox" });
    }
    pushMore("daily", { id: "import", labelKey: "nav.import", testId: "nav-import" });
    pushMore("daily", { id: "banks", labelKey: "nav.banks", testId: "nav-banks" });
    pushMore("daily", { id: "rules", labelKey: "nav.rules", testId: "nav-rules" });

    // Planning subgroup
    if (subscriptionsCardsEnabled) {
      pushMore("planning", { id: "subscriptions", labelKey: "nav.subscriptions", testId: "nav-subscriptions" });
      pushMore("planning", { id: "methods", labelKey: "nav.methods", testId: "nav-methods" });
      pushMore("planning", { id: "forecast", labelKey: "nav.forecast", testId: "nav-forecast" });
    }
    if (projectsEnabled) {
      pushMore("planning", { id: "projects", labelKey: "modules.projects.title", testId: "nav-projects" });
    }
    if (personalLoansEnabled) {
      pushMore("planning", { id: "personal_loans", labelKey: "modules.personal_loans.title", testId: "nav-personal-loans" });
    }
    if (contractsEnabled) {
      pushMore("planning", { id: "contracts", labelKey: "modules.contracts.title", testId: "nav-contracts" });
    }
    if (personalInflationEnabled) {
      pushMore("planning", { id: "personal_inflation", labelKey: "modules.personal_inflation.title", testId: "nav-personal-inflation" });
    }
    if (householdEnabled) {
      pushMore("planning", { id: "household", labelKey: "nav.household", testId: "nav-household" });
      pushMore("planning", { id: "settlements", labelKey: "nav.settlements", testId: "nav-settlements" });
      if (familyAllowancesEnabled) {
        pushMore("planning", { id: "family_allowances", labelKey: "modules.family_allowances.title", testId: "nav-family-allowances" });
      }
    }
    if (receiptsEnabled) {
      pushMore("planning", { id: "capture", labelKey: "nav.capture", testId: "nav-capture" });
      pushMore("planning", { id: "archive", labelKey: "nav.archive", testId: "nav-archive" });
    }

    // Wealth subgroup
    if (investmentsEnabled) {
      pushMore("wealth", { id: "tax_report", labelKey: "nav.taxReport", testId: "nav-tax-report" });
    }
    if (input.workspaceKind === "business") {
      pushMore("wealth", { id: "wealth", labelKey: "nav.wealthHub", testId: "nav-wealth" });
    } else if (businessEnabled) {
      pushMore("wealth", { id: "business", labelKey: "modules.business.title", testId: "nav-business" });
    }

    // System subgroup
    if (dataHealthEnabled) {
      pushMore("system", { id: "data_health", labelKey: "modules.data_health.title", testId: "nav-data-health" });
    }
    if (emergencyVaultEnabled) {
      pushMore("system", { id: "emergency_vault", labelKey: "modules.emergency_vault.title", testId: "nav-emergency-vault" });
    }
    pushMore("system", { id: "connections", labelKey: "nav.connections", testId: "nav-connections" });
    pushMore("system", { id: "ai_settings", labelKey: "nav.aiSettings", testId: "nav-ai-settings" });
    pushMore("system", { id: "export", labelKey: "nav.export", testId: "nav-export" });
    pushMore("system", {
      id: "onboarding",
      labelKey: "nav.onboarding",
      testId: "nav-onboarding",
      badge: !input.onboardingCompleted ? "30s" : undefined,
    });
    pushMore("system", { id: "security", labelKey: "nav.security", testId: "nav-security" });

    const groups: NavGroupModel[] = [
      {
        key: "primary",
        collapsible: false,
        items: primaryItems,
      },
      {
        key: "more",
        labelKey: "nav.moreGroup",
        collapsible: true,
        defaultCollapsed: true,
        items: moreItems,
      },
    ];

    return {
      navMode: "simple",
      primaryIds: primaryItems.map((i) => i.id),
      groups,
      allItemIds: [...primaryItems, ...moreItems].map((i) => i.id),
    };
  }

  // FULL MODE: all 4 collapsible groups (daily, planning, wealth, system)
  const dailyItems: NavItemDescriptor[] = [
    { id: "dashboard", labelKey: "nav.start", testId: "nav-dashboard", group: "daily", groupLabelKey: "nav.groups.daily" },
    { id: "transactions", labelKey: "nav.transactionsShort", testId: "nav-transactions", group: "daily", groupLabelKey: "nav.groups.daily" },
    ...(inboxEnabled
      ? [{ id: "inbox" as const, labelKey: "modules.inbox.title", testId: "nav-inbox", group: "daily", groupLabelKey: "nav.groups.daily" }]
      : []),
    { id: "accounts", labelKey: "nav.accounts", testId: "nav-accounts", group: "daily", groupLabelKey: "nav.groups.daily" },
    { id: "cashflow", labelKey: "nav.cashflow", testId: "nav-cashflow", group: "daily", groupLabelKey: "nav.groups.daily" },
    { id: "import", labelKey: "nav.import", testId: "nav-import", group: "daily", groupLabelKey: "nav.groups.daily" },
    { id: "banks", labelKey: "nav.banks", testId: "nav-banks", group: "daily", groupLabelKey: "nav.groups.daily" },
    { id: "rules", labelKey: "nav.rules", testId: "nav-rules", group: "daily", groupLabelKey: "nav.groups.daily" },
  ];

  const planningItems: NavItemDescriptor[] = [
    ...(budgetsEnabled ? [{ id: "budgets" as const, labelKey: "nav.budgets", testId: "nav-budgets", group: "planning", groupLabelKey: "nav.groups.planning" }] : []),
    ...(projectsEnabled ? [{ id: "projects" as const, labelKey: "modules.projects.title", testId: "nav-projects", group: "planning", groupLabelKey: "nav.groups.planning" }] : []),
    ...(personalLoansEnabled ? [{ id: "personal_loans" as const, labelKey: "modules.personal_loans.title", testId: "nav-personal-loans", group: "planning", groupLabelKey: "nav.groups.planning" }] : []),
    ...(contractsEnabled ? [{ id: "contracts" as const, labelKey: "modules.contracts.title", testId: "nav-contracts", group: "planning", groupLabelKey: "nav.groups.planning" }] : []),
    ...(personalInflationEnabled ? [{ id: "personal_inflation" as const, labelKey: "modules.personal_inflation.title", testId: "nav-personal-inflation", group: "planning", groupLabelKey: "nav.groups.planning" }] : []),
    ...(goalsEnabled ? [{ id: "goals" as const, labelKey: "nav.goals", testId: "nav-goals", group: "planning", groupLabelKey: "nav.groups.planning" }] : []),
    ...(subscriptionsCardsEnabled
      ? [
          { id: "subscriptions" as const, labelKey: "nav.subscriptions", testId: "nav-subscriptions", group: "planning", groupLabelKey: "nav.groups.planning" },
          { id: "methods" as const, labelKey: "nav.methods", testId: "nav-methods", group: "planning", groupLabelKey: "nav.groups.planning" },
          { id: "forecast" as const, labelKey: "nav.forecast", testId: "nav-forecast", group: "planning", groupLabelKey: "nav.groups.planning" },
        ]
      : []),
    ...(receiptsEnabled
      ? [
          { id: "capture" as const, labelKey: "nav.capture", testId: "nav-capture", group: "planning", groupLabelKey: "nav.groups.planning" },
          { id: "archive" as const, labelKey: "nav.archive", testId: "nav-archive", group: "planning", groupLabelKey: "nav.groups.planning" },
        ]
      : []),
    ...(householdEnabled
      ? [
          { id: "household" as const, labelKey: "nav.household", testId: "nav-household", group: "planning", groupLabelKey: "nav.groups.planning" },
          { id: "settlements" as const, labelKey: "nav.settlements", testId: "nav-settlements", group: "planning", groupLabelKey: "nav.groups.planning" },
          ...(familyAllowancesEnabled
            ? [{ id: "family_allowances" as const, labelKey: "modules.family_allowances.title", testId: "nav-family-allowances", group: "planning", groupLabelKey: "nav.groups.planning" }]
            : []),
        ]
      : []),
  ];

  const wealthItems: NavItemDescriptor[] = [
    { id: "wealth", labelKey: "nav.wealthHub", testId: "nav-wealth", group: "wealth", groupLabelKey: "nav.groups.wealth" },
    ...(investmentsEnabled
      ? [
          { id: "net_worth" as const, labelKey: "nav.netWorth", testId: "nav-net-worth", group: "wealth", groupLabelKey: "nav.groups.wealth" },
          { id: "investments" as const, labelKey: "nav.investments", testId: "nav-investments", group: "wealth", groupLabelKey: "nav.groups.wealth" },
          { id: "bonds" as const, labelKey: "nav.bonds", testId: "nav-bonds", group: "wealth", groupLabelKey: "nav.groups.wealth" },
          { id: "retirement" as const, labelKey: "nav.retirement", testId: "nav-retirement", group: "wealth", groupLabelKey: "nav.groups.wealth" },
          { id: "tax_report" as const, labelKey: "nav.taxReport", testId: "nav-tax-report", group: "wealth", groupLabelKey: "nav.groups.wealth" },
          { id: "crypto" as const, labelKey: "nav.crypto", testId: "nav-crypto", group: "wealth", groupLabelKey: "nav.groups.wealth" },
          { id: "metals" as const, labelKey: "nav.metals", testId: "nav-metals", group: "wealth", groupLabelKey: "nav.groups.wealth" },
          { id: "property" as const, labelKey: "nav.property", testId: "nav-property", group: "wealth", groupLabelKey: "nav.groups.wealth" },
        ]
      : []),
  ];

  const systemItems: NavItemDescriptor[] = [
    ...(dataHealthEnabled ? [{ id: "data_health" as const, labelKey: "modules.data_health.title", testId: "nav-data-health", group: "system", groupLabelKey: "nav.groups.system" }] : []),
    ...(emergencyVaultEnabled ? [{ id: "emergency_vault" as const, labelKey: "modules.emergency_vault.title", testId: "nav-emergency-vault", group: "system", groupLabelKey: "nav.groups.system" }] : []),
    { id: "business", labelKey: "modules.business.title", testId: "nav-business", group: "system", groupLabelKey: "nav.groups.system" },
    ...(input.workspaceKind === "business"
      ? [
          {
            id: "accountant_pack" as const,
            labelKey: "nav.businessAccountant",
            testId: "nav-accountant-pack",
            group: "system",
            groupLabelKey: "nav.groups.system",
          },
        ]
      : []),
    { id: "connections", labelKey: "nav.connections", testId: "nav-connections", group: "system", groupLabelKey: "nav.groups.system" },
    { id: "ai_settings", labelKey: "nav.aiSettings", testId: "nav-ai-settings", group: "system", groupLabelKey: "nav.groups.system" },
    { id: "export", labelKey: "nav.export", testId: "nav-export", group: "system", groupLabelKey: "nav.groups.system" },
    {
      id: "onboarding",
      labelKey: "nav.onboarding",
      testId: "nav-onboarding",
      group: "system",
      groupLabelKey: "nav.groups.system",
      badge: !input.onboardingCompleted ? "30s" : undefined,
    },
    { id: "security", labelKey: "nav.security", testId: "nav-security", group: "system", groupLabelKey: "nav.groups.system" },
  ];

  const groups: NavGroupModel[] = [
    { key: "daily", labelKey: "nav.groups.daily", collapsible: true, items: dailyItems },
    ...(planningItems.length > 0
      ? [{ key: "planning", labelKey: "nav.groups.planning", collapsible: true, items: planningItems }]
      : []),
    { key: "wealth", labelKey: "nav.groups.wealth", collapsible: true, items: wealthItems },
    { key: "system", labelKey: "nav.groups.system", collapsible: true, items: systemItems },
  ];

  return {
    navMode: "full",
    primaryIds: dailyItems.map((i) => i.id),
    groups,
    allItemIds: groups.flatMap((g) => g.items.map((i) => i.id)),
  };
}
