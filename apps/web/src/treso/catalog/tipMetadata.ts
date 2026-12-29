import type { ModuleKey, WorkspaceKind } from "@tresorium/core";
import type { AppRouteId } from "../../routeMeta.js";
import type { TresoFocusId } from "../context/focusRegistry.js";
import type { TresoNavigationTarget } from "../context/screenRegistry.js";
import type { TresoSignalId } from "../context/signalRegistry.js";
import type { InteractiveGuideId } from "../guides/guideRegistry.js";
import type { TresoActionLink, TresoCatalogPose, TresoTip } from "../selectTips.js";

/**
 * Canonical 7-domain partition for lazy-loaded localized Treso catalogs (Wave T4).
 * - `common` is always loaded alongside the active screen's single domain chunk.
 * - All structural metadata lives ONCE in this TypeScript module; JSON files under
 *   `strings/<locale>/<domain>.json` contain strictly localized human-readable copy.
 */
export const TRESO_CATALOG_DOMAINS = [
  "common",
  "daily",
  "planning",
  "documents",
  "wealth",
  "system",
  "business",
] as const;

export type TresoCatalogDomain = (typeof TRESO_CATALOG_DOMAINS)[number];

export type TresoScreenCatalogDomain = Exclude<TresoCatalogDomain, "common">;

export const SCREEN_TO_CATALOG_DOMAIN: Readonly<
  Record<AppRouteId, TresoScreenCatalogDomain>
> = Object.freeze({
  "dashboard": "daily",
  "transactions": "daily",
  "accounts": "daily",
  "cashflow": "daily",
  "inbox": "daily",
  "import": "daily",
  "banks": "daily",
  "rules": "daily",
  "budgets": "planning",
  "goals": "planning",
  "subscriptions": "planning",
  "methods": "planning",
  "forecast": "planning",
  "projects": "planning",
  "personal_loans": "planning",
  "contracts": "planning",
  "personal_inflation": "planning",
  "capture": "documents",
  "archive": "documents",
  "receipt": "documents",
  "household": "documents",
  "settlements": "documents",
  "family_allowances": "documents",
  "wealth": "wealth",
  "valuations": "wealth",
  "net_worth": "wealth",
  "investments": "wealth",
  "bonds": "wealth",
  "retirement": "wealth",
  "tax_report": "wealth",
  "crypto": "wealth",
  "metals": "wealth",
  "property": "wealth",
  "data_health": "system",
  "emergency_vault": "system",
  "connections": "system",
  "ai_settings": "system",
  "assistant": "system",
  "suggestions": "system",
  "export": "system",
  "security": "system",
  "onboarding": "system",
  "business": "business",
  "accountant_pack": "business"
});

export function getCatalogDomainForScreen(screenId: string): TresoCatalogDomain {
  if (screenId in SCREEN_TO_CATALOG_DOMAIN) {
    return SCREEN_TO_CATALOG_DOMAIN[screenId as AppRouteId];
  }
  return "common";
}

export type TresoTipActionMeta =
  | {
      readonly kind: "route";
      readonly target: TresoNavigationTarget;
    }
  | {
      readonly kind: "guide";
      readonly guideId: InteractiveGuideId;
      readonly stepId?: string;
    }
  | {
      readonly kind: "focus";
      readonly focusTarget: TresoFocusId;
    };

export interface TresoTipMetadata {
  readonly id: string;
  readonly domain: TresoCatalogDomain;
  readonly screenIds: readonly (AppRouteId | "*")[];
  readonly subTabs?: readonly string[];
  readonly relatedScreens?: readonly AppRouteId[];
  readonly requiredSignals?: readonly TresoSignalId[];
  readonly excludeSignals?: readonly TresoSignalId[];
  readonly countries?: readonly string[];
  readonly excludeCountries?: readonly string[];
  readonly workspaceKinds?: readonly WorkspaceKind[];
  readonly requiredModules?: readonly ModuleKey[];
  readonly canWriteRequired?: boolean;
  readonly touchHidden?: boolean;
  readonly priority: number;
  readonly pose: TresoCatalogPose;
  readonly action?: TresoTipActionMeta;
}

export interface LocalizedTipStrings {
  readonly title: string;
  readonly body: string;
  readonly actionLabel?: string;
  readonly keywords: readonly string[];
}

export type LocalizedDomainTipMap = Readonly<Record<string, LocalizedTipStrings>>;

export const TIP_METADATA_LIST: readonly TresoTipMetadata[] = Object.freeze([
  {
    "id": "dash-day0-start",
    "domain": "daily",
    "screenIds": [
      "dashboard"
    ],
    "subTabs": [
      "day0"
    ],
    "requiredSignals": [
      "day0_no_accounts"
    ],
    "priority": 100,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "import"
      }
    }
  },
  {
    "id": "dash-vault-overview",
    "domain": "daily",
    "screenIds": [
      "dashboard"
    ],
    "priority": 80,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "wealth"
      }
    }
  },
  {
    "id": "ret-ppk-calm",
    "domain": "wealth",
    "screenIds": [
      "retirement"
    ],
    "requiredSignals": [
      "missing_payroll"
    ],
    "countries": [
      "PL"
    ],
    "priority": 100,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "retirement"
      }
    }
  },
  {
    "id": "ret-wrappers-guide",
    "domain": "wealth",
    "screenIds": [
      "retirement"
    ],
    "countries": [
      "PL"
    ],
    "priority": 85,
    "pose": "calm"
  },
  {
    "id": "wealth-overview-exclusive",
    "domain": "wealth",
    "screenIds": [
      "wealth"
    ],
    "priority": 82,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "valuations"
      }
    }
  },
  {
    "id": "wealth-hub-guide",
    "domain": "wealth",
    "screenIds": [
      "wealth",
      "net_worth",
      "investments",
      "bonds",
      "metals",
      "property",
      "crypto"
    ],
    "priority": 75,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "accounts"
      }
    }
  },
  {
    "id": "tx-quick-entry",
    "domain": "daily",
    "screenIds": [
      "transactions",
      "cashflow"
    ],
    "priority": 70,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "rules"
      }
    }
  },
  {
    "id": "budgets-goals-guide",
    "domain": "planning",
    "screenIds": [
      "budgets",
      "goals"
    ],
    "priority": 70,
    "pose": "happy",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "goals"
      }
    }
  },
  {
    "id": "import-banks-guide",
    "domain": "daily",
    "screenIds": [
      "import",
      "banks"
    ],
    "priority": 65,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "csv-import"
    }
  },
  {
    "id": "global-shortcuts",
    "domain": "common",
    "screenIds": [
      "*"
    ],
    "touchHidden": true,
    "priority": 40,
    "pose": "calm"
  },
  {
    "id": "global-privacy-inshell",
    "domain": "common",
    "screenIds": [
      "*"
    ],
    "priority": 35,
    "pose": "in-shell"
  },
  {
    "id": "connections-byok-guide",
    "domain": "common",
    "screenIds": [
      "connections",
      "banks",
      "ai_settings"
    ],
    "priority": 85,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "connections"
      }
    }
  },
  {
    "id": "valuations-batch-guide",
    "domain": "wealth",
    "screenIds": [
      "valuations",
      "wealth",
      "investments",
      "crypto",
      "metals"
    ],
    "priority": 85,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "valuations"
      }
    }
  },
  {
    "id": "valuations-missing-prices",
    "domain": "wealth",
    "screenIds": [
      "valuations",
      "wealth"
    ],
    "requiredSignals": [
      "missing_valuations"
    ],
    "priority": 95,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "valuations"
      }
    }
  },
  {
    "id": "valuations-stale-prices",
    "domain": "wealth",
    "screenIds": [
      "valuations"
    ],
    "requiredSignals": [
      "stale_valuations"
    ],
    "priority": 90,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "connections"
      }
    }
  },
  {
    "id": "tax-pit38-guide",
    "domain": "wealth",
    "screenIds": [
      "tax_report"
    ],
    "subTabs": [
      "pit38"
    ],
    "relatedScreens": [
      "investments",
      "data_health"
    ],
    "countries": [
      "PL"
    ],
    "priority": 85,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "tax-pit38"
    }
  },
  {
    "id": "tax-oki-guide",
    "domain": "wealth",
    "screenIds": [
      "tax_report"
    ],
    "subTabs": [
      "oki"
    ],
    "relatedScreens": [
      "investments",
      "valuations"
    ],
    "countries": [
      "PL"
    ],
    "priority": 85,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "tax-oki"
    }
  },
  {
    "id": "business-jdg-reserves",
    "domain": "business",
    "screenIds": [
      "business"
    ],
    "subTabs": [
      "reserves"
    ],
    "relatedScreens": [
      "accountant_pack",
      "archive"
    ],
    "countries": [
      "PL"
    ],
    "priority": 85,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "business-jdg"
    }
  },
  {
    "id": "business-workspace-boundary",
    "domain": "business",
    "screenIds": [
      "business"
    ],
    "subTabs": [
      "boundary"
    ],
    "requiredSignals": [
      "jdg_workspace_required"
    ],
    "countries": [
      "PL"
    ],
    "priority": 95,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "household"
      }
    }
  },
  {
    "id": "export-backup-guide",
    "domain": "system",
    "screenIds": [
      "export"
    ],
    "relatedScreens": [
      "security",
      "accountant_pack"
    ],
    "priority": 80,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "backup-restore"
    }
  },
  {
    "id": "dash-day0-first-tx",
    "domain": "daily",
    "screenIds": [
      "dashboard"
    ],
    "requiredSignals": [
      "day0_no_transactions"
    ],
    "excludeSignals": [
      "day0_no_accounts"
    ],
    "priority": 95,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "csv-import"
    }
  },
  {
    "id": "accounts-opening-balance",
    "domain": "daily",
    "screenIds": [
      "accounts"
    ],
    "relatedScreens": [
      "dashboard",
      "import"
    ],
    "priority": 85,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "household-privacy"
    }
  },
  {
    "id": "accounts-opening-unknown",
    "domain": "daily",
    "screenIds": [
      "accounts"
    ],
    "requiredSignals": [
      "opening_balance_unknown"
    ],
    "priority": 96,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "accounts"
      }
    }
  },
  {
    "id": "tx-transfer-vs-expense",
    "domain": "daily",
    "screenIds": [
      "transactions"
    ],
    "relatedScreens": [
      "accounts",
      "cashflow"
    ],
    "priority": 82,
    "pose": "calm",
    "action": {
      "kind": "focus",
      "focusTarget": "transaction.category"
    }
  },
  {
    "id": "import-conflicts-help",
    "domain": "daily",
    "screenIds": [
      "import"
    ],
    "requiredSignals": [
      "import_conflicts_pending"
    ],
    "priority": 96,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "csv-import",
      "stepId": "conflicts"
    }
  },
  {
    "id": "import-invalid-rows-help",
    "domain": "daily",
    "screenIds": [
      "import"
    ],
    "requiredSignals": [
      "import_invalid_rows"
    ],
    "priority": 94,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "csv-import",
      "stepId": "mapping"
    }
  },
  {
    "id": "inbox-automation-overview",
    "domain": "daily",
    "screenIds": [
      "inbox"
    ],
    "relatedScreens": [
      "security",
      "transactions"
    ],
    "priority": 88,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "inbox-automation"
    }
  },
  {
    "id": "inbox-no-aliases-help",
    "domain": "common",
    "screenIds": [
      "inbox",
      "security"
    ],
    "requiredSignals": [
      "inbox_no_aliases"
    ],
    "priority": 97,
    "pose": "pointing",
    "action": {
      "kind": "focus",
      "focusTarget": "security.aliases"
    }
  },
  {
    "id": "inbox-review-queue-help",
    "domain": "daily",
    "screenIds": [
      "inbox"
    ],
    "requiredSignals": [
      "inbox_review_required"
    ],
    "priority": 92,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "inbox-automation"
    }
  },
  {
    "id": "capture-redact-scope",
    "domain": "documents",
    "screenIds": [
      "capture"
    ],
    "relatedScreens": [
      "archive",
      "receipt"
    ],
    "priority": 88,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "receipt-lifecycle"
    }
  },
  {
    "id": "capture-pdf-redaction-note",
    "domain": "documents",
    "screenIds": [
      "capture"
    ],
    "requiredSignals": [
      "capture_pdf_selected"
    ],
    "priority": 95,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "receipt-lifecycle",
      "stepId": "redact_scope"
    }
  },
  {
    "id": "archive-filters-warranty",
    "domain": "documents",
    "screenIds": [
      "archive"
    ],
    "relatedScreens": [
      "capture",
      "receipt"
    ],
    "priority": 86,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "receipt-lifecycle"
    }
  },
  {
    "id": "receipt-summary-linking",
    "domain": "documents",
    "screenIds": [
      "receipt"
    ],
    "subTabs": [
      "summary"
    ],
    "relatedScreens": [
      "archive",
      "transactions"
    ],
    "priority": 90,
    "pose": "pointing",
    "action": {
      "kind": "focus",
      "focusTarget": "receipt.links"
    }
  },
  {
    "id": "receipt-items-breakdown",
    "domain": "documents",
    "screenIds": [
      "receipt"
    ],
    "subTabs": [
      "items"
    ],
    "relatedScreens": [
      "transactions"
    ],
    "priority": 88,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "receipt-lifecycle",
      "stepId": "verify_fields"
    }
  },
  {
    "id": "receipt-items-mismatch-help",
    "domain": "documents",
    "screenIds": [
      "receipt"
    ],
    "subTabs": [
      "items"
    ],
    "requiredSignals": [
      "receipt_items_mismatch"
    ],
    "priority": 96,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "receipt-lifecycle",
      "stepId": "verify_fields"
    }
  },
  {
    "id": "receipt-metadata-warranty",
    "domain": "documents",
    "screenIds": [
      "receipt"
    ],
    "subTabs": [
      "metadata"
    ],
    "relatedScreens": [
      "archive"
    ],
    "priority": 86,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "receipt-lifecycle",
      "stepId": "warranty"
    }
  },
  {
    "id": "household-privacy-views",
    "domain": "documents",
    "screenIds": [
      "household"
    ],
    "relatedScreens": [
      "settlements",
      "accounts",
      "family_allowances"
    ],
    "priority": 90,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "household-privacy"
    }
  },
  {
    "id": "allowances-jars-guide",
    "domain": "documents",
    "screenIds": [
      "family_allowances"
    ],
    "subTabs": [
      "jars",
      "create",
      "entry"
    ],
    "relatedScreens": [
      "household"
    ],
    "priority": 90,
    "pose": "happy",
    "action": {
      "kind": "guide",
      "guideId": "family-allowances"
    }
  },
  {
    "id": "allowances-history-guide",
    "domain": "documents",
    "screenIds": [
      "family_allowances"
    ],
    "subTabs": [
      "history"
    ],
    "priority": 86,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "family-allowances",
      "stepId": "record_entry"
    }
  },
  {
    "id": "allowances-guardians-guide",
    "domain": "documents",
    "screenIds": [
      "family_allowances"
    ],
    "subTabs": [
      "guardians"
    ],
    "priority": 86,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "household-privacy"
    }
  },
  {
    "id": "allowances-empty-start",
    "domain": "documents",
    "screenIds": [
      "family_allowances"
    ],
    "requiredSignals": [
      "allowances_no_programs"
    ],
    "priority": 95,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "family-allowances"
    }
  },
  {
    "id": "investments-holdings-guide",
    "domain": "wealth",
    "screenIds": [
      "investments"
    ],
    "subTabs": [
      "holdings"
    ],
    "relatedScreens": [
      "valuations",
      "wealth"
    ],
    "priority": 86,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "valuations"
      }
    }
  },
  {
    "id": "investments-trades-fifo",
    "domain": "wealth",
    "screenIds": [
      "investments"
    ],
    "subTabs": [
      "trades"
    ],
    "relatedScreens": [
      "tax_report"
    ],
    "priority": 86,
    "pose": "calm",
    "action": {
      "kind": "focus",
      "focusTarget": "portfolio.ledger"
    }
  },
  {
    "id": "investments-dividends-wht",
    "domain": "wealth",
    "screenIds": [
      "investments"
    ],
    "subTabs": [
      "dividends"
    ],
    "relatedScreens": [
      "tax_report"
    ],
    "priority": 86,
    "pose": "calm",
    "action": {
      "kind": "focus",
      "focusTarget": "portfolio.ledger"
    }
  },
  {
    "id": "investments-planning-rebalance",
    "domain": "wealth",
    "screenIds": [
      "investments"
    ],
    "subTabs": [
      "planning"
    ],
    "priority": 84,
    "pose": "calm"
  },
  {
    "id": "investments-broker-file-only",
    "domain": "wealth",
    "screenIds": [
      "investments"
    ],
    "subTabs": [
      "broker",
      "import_sync"
    ],
    "relatedScreens": [
      "import"
    ],
    "priority": 92,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "broker-file-import"
    }
  },
  {
    "id": "investments-fx-missing-help",
    "domain": "wealth",
    "screenIds": [
      "investments"
    ],
    "requiredSignals": [
      "portfolio_fx_missing"
    ],
    "priority": 95,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "valuations"
      }
    }
  },
  {
    "id": "tax-pit38-rules-mismatch",
    "domain": "wealth",
    "screenIds": [
      "tax_report"
    ],
    "subTabs": [
      "pit38"
    ],
    "requiredSignals": [
      "tax_rules_mismatch"
    ],
    "countries": [
      "PL"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "tax-pit38"
    }
  },
  {
    "id": "tax-oki-provisional-help",
    "domain": "wealth",
    "screenIds": [
      "tax_report"
    ],
    "subTabs": [
      "oki"
    ],
    "requiredSignals": [
      "oki_provisional_denominator"
    ],
    "countries": [
      "PL"
    ],
    "priority": 96,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "tax-oki"
    }
  },
  {
    "id": "connections-test-failed-help",
    "domain": "system",
    "screenIds": [
      "connections"
    ],
    "requiredSignals": [
      "connection_test_failed"
    ],
    "priority": 95,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "connection-enable-banking"
    }
  },
  {
    "id": "security-passkeys-2fa",
    "domain": "system",
    "screenIds": [
      "security"
    ],
    "relatedScreens": [
      "emergency_vault",
      "inbox"
    ],
    "priority": 90,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "inbox-automation"
    }
  },
  {
    "id": "security-2fa-off-help",
    "domain": "system",
    "screenIds": [
      "security"
    ],
    "requiredSignals": [
      "security_2fa_disabled"
    ],
    "priority": 96,
    "pose": "pointing"
  },
  {
    "id": "emergency-age-bundle",
    "domain": "system",
    "screenIds": [
      "emergency_vault"
    ],
    "relatedScreens": [
      "export",
      "security"
    ],
    "priority": 92,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "emergency-recovery"
    }
  },
  {
    "id": "emergency-no-secrets-rule",
    "domain": "system",
    "screenIds": [
      "emergency_vault"
    ],
    "priority": 89,
    "pose": "in-shell",
    "action": {
      "kind": "focus",
      "focusTarget": "emergency.bundle"
    }
  },
  {
    "id": "emergency-review-due-help",
    "domain": "system",
    "screenIds": [
      "emergency_vault"
    ],
    "requiredSignals": [
      "emergency_review_due"
    ],
    "priority": 96,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "emergency-recovery",
      "stepId": "offline_drill"
    }
  },
  {
    "id": "business-jdg-costs",
    "domain": "business",
    "screenIds": [
      "business"
    ],
    "subTabs": [
      "costs"
    ],
    "relatedScreens": [
      "accountant_pack",
      "archive"
    ],
    "countries": [
      "PL"
    ],
    "priority": 88,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "business-jdg",
      "stepId": "invoices_costs"
    }
  },
  {
    "id": "business-jdg-profile",
    "domain": "business",
    "screenIds": [
      "business"
    ],
    "subTabs": [
      "profile"
    ],
    "countries": [
      "PL"
    ],
    "priority": 86,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "business-jdg",
      "stepId": "profile_or_manual"
    }
  },
  {
    "id": "business-jdg-accountant-tab",
    "domain": "business",
    "screenIds": [
      "business"
    ],
    "subTabs": [
      "accountant"
    ],
    "relatedScreens": [
      "accountant_pack"
    ],
    "countries": [
      "PL"
    ],
    "priority": 90,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "accountant-pack"
    }
  },
  {
    "id": "accountant-pack-zip-age",
    "domain": "business",
    "screenIds": [
      "accountant_pack"
    ],
    "relatedScreens": [
      "business",
      "export"
    ],
    "priority": 92,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "accountant-pack"
    }
  },
  {
    "id": "cashflow-sankey-overview",
    "domain": "daily",
    "screenIds": [
      "cashflow"
    ],
    "subTabs": [
      "sankey"
    ],
    "priority": 90,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "transactions"
      }
    }
  },
  {
    "id": "cashflow-bars-mobile",
    "domain": "daily",
    "screenIds": [
      "cashflow"
    ],
    "subTabs": [
      "bars"
    ],
    "priority": 90,
    "pose": "pointing"
  },
  {
    "id": "cashflow-compare-yearly",
    "domain": "daily",
    "screenIds": [
      "cashflow"
    ],
    "subTabs": [
      "compare",
      "yearly"
    ],
    "priority": 88,
    "pose": "calm"
  },
  {
    "id": "cashflow-uncategorized-signal",
    "domain": "daily",
    "screenIds": [
      "cashflow"
    ],
    "requiredSignals": [
      "transactions_uncategorized"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "rules"
      }
    }
  },
  {
    "id": "banks-ais-readonly",
    "domain": "daily",
    "screenIds": [
      "banks"
    ],
    "priority": 90,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "connection-enable-banking"
    }
  },
  {
    "id": "banks-consent-expiring-signal",
    "domain": "daily",
    "screenIds": [
      "banks"
    ],
    "requiredSignals": [
      "bank_consent_expiring"
    ],
    "priority": 98,
    "pose": "pointing"
  },
  {
    "id": "banks-connection-expired-signal",
    "domain": "daily",
    "screenIds": [
      "banks"
    ],
    "requiredSignals": [
      "banks_connection_expired"
    ],
    "priority": 100,
    "pose": "pointing"
  },
  {
    "id": "rules-priority-order",
    "domain": "daily",
    "screenIds": [
      "rules"
    ],
    "subTabs": [
      "rules"
    ],
    "priority": 92,
    "pose": "pointing"
  },
  {
    "id": "rules-categories-hierarchy",
    "domain": "daily",
    "screenIds": [
      "rules"
    ],
    "subTabs": [
      "categories"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "rules-tags-crosscut",
    "domain": "daily",
    "screenIds": [
      "rules"
    ],
    "subTabs": [
      "tags"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "rules-empty-signal",
    "domain": "daily",
    "screenIds": [
      "rules"
    ],
    "requiredSignals": [
      "rules_no_active_rules"
    ],
    "priority": 96,
    "pose": "pointing"
  },
  {
    "id": "budgets-rollover-alerts",
    "domain": "planning",
    "screenIds": [
      "budgets"
    ],
    "priority": 92,
    "pose": "happy",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "rules"
      }
    }
  },
  {
    "id": "budgets-over-limit-signal",
    "domain": "planning",
    "screenIds": [
      "budgets"
    ],
    "requiredSignals": [
      "budgets_over_limit"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "transactions"
      }
    }
  },
  {
    "id": "goals-envelope-vs-account",
    "domain": "planning",
    "screenIds": [
      "goals"
    ],
    "priority": 92,
    "pose": "happy",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "accounts"
      }
    }
  },
  {
    "id": "goals-balance-unknown-signal",
    "domain": "planning",
    "screenIds": [
      "goals"
    ],
    "requiredSignals": [
      "goal_balance_unknown"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "accounts"
      }
    }
  },
  {
    "id": "subscriptions-recurring-audit",
    "domain": "planning",
    "screenIds": [
      "subscriptions"
    ],
    "priority": 92,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "methods"
      }
    }
  },
  {
    "id": "subscriptions-upcoming-signal",
    "domain": "planning",
    "screenIds": [
      "subscriptions"
    ],
    "requiredSignals": [
      "subscriptions_upcoming_renewal"
    ],
    "priority": 98,
    "pose": "pointing"
  },
  {
    "id": "methods-last4-safety",
    "domain": "planning",
    "screenIds": [
      "methods"
    ],
    "priority": 92,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "subscriptions"
      }
    }
  },
  {
    "id": "methods-expired-card-signal",
    "domain": "planning",
    "screenIds": [
      "methods"
    ],
    "requiredSignals": [
      "expired_payment_method"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "subscriptions"
      }
    }
  },
  {
    "id": "forecast-horizon-whatif",
    "domain": "planning",
    "screenIds": [
      "forecast"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "forecast-insufficient-history-signal",
    "domain": "planning",
    "screenIds": [
      "forecast"
    ],
    "requiredSignals": [
      "forecast_insufficient_history"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "csv-import"
    }
  },
  {
    "id": "projects-envelope-exclude-typical",
    "domain": "planning",
    "screenIds": [
      "projects"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "projects-incomplete-signal",
    "domain": "planning",
    "screenIds": [
      "projects"
    ],
    "requiredSignals": [
      "project_incomplete"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "valuations"
      }
    }
  },
  {
    "id": "personal-loans-pseudonyms",
    "domain": "planning",
    "screenIds": [
      "personal_loans"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "personal-loans-open-signal",
    "domain": "planning",
    "screenIds": [
      "personal_loans"
    ],
    "requiredSignals": [
      "personal_loans_open"
    ],
    "priority": 95,
    "pose": "pointing"
  },
  {
    "id": "contracts-notice-windows",
    "domain": "planning",
    "screenIds": [
      "contracts"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "contracts-expiring-signal",
    "domain": "planning",
    "screenIds": [
      "contracts"
    ],
    "requiredSignals": [
      "contracts_expiring_soon"
    ],
    "priority": 98,
    "pose": "pointing"
  },
  {
    "id": "inflation-l1-categories",
    "domain": "planning",
    "screenIds": [
      "personal_inflation"
    ],
    "subTabs": [
      "categories",
      "level1"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "inflation-l2-basket",
    "domain": "planning",
    "screenIds": [
      "personal_inflation"
    ],
    "subTabs": [
      "basket",
      "level2"
    ],
    "priority": 92,
    "pose": "pointing"
  },
  {
    "id": "inflation-consent-signal",
    "domain": "planning",
    "screenIds": [
      "personal_inflation"
    ],
    "requiredSignals": [
      "inflation_consent_missing"
    ],
    "priority": 98,
    "pose": "pointing"
  },
  {
    "id": "settlements-selective-share",
    "domain": "documents",
    "screenIds": [
      "settlements"
    ],
    "priority": 92,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "household-privacy"
    }
  },
  {
    "id": "settlements-outdated-signal",
    "domain": "documents",
    "screenIds": [
      "settlements"
    ],
    "requiredSignals": [
      "settlement_outdated"
    ],
    "priority": 98,
    "pose": "pointing"
  },
  {
    "id": "net-worth-overview-twr",
    "domain": "wealth",
    "screenIds": [
      "net_worth"
    ],
    "subTabs": [
      "overview",
      "daily"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "net-worth-fire-tab",
    "domain": "wealth",
    "screenIds": [
      "net_worth"
    ],
    "subTabs": [
      "fire"
    ],
    "priority": 92,
    "pose": "happy"
  },
  {
    "id": "net-worth-diagnostics-tab",
    "domain": "wealth",
    "screenIds": [
      "net_worth"
    ],
    "subTabs": [
      "diagnostics"
    ],
    "priority": 92,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "data_health"
      }
    }
  },
  {
    "id": "net-worth-incomplete-signal",
    "domain": "wealth",
    "screenIds": [
      "net_worth"
    ],
    "requiredSignals": [
      "net_worth_incomplete_history"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "valuations"
      }
    }
  },
  {
    "id": "bonds-polish-treasury-guide",
    "domain": "wealth",
    "screenIds": [
      "bonds"
    ],
    "countries": [
      "PL"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "bonds-maturing-signal",
    "domain": "wealth",
    "screenIds": [
      "bonds"
    ],
    "requiredSignals": [
      "bonds_maturing_soon"
    ],
    "countries": [
      "PL"
    ],
    "priority": 98,
    "pose": "pointing"
  },
  {
    "id": "crypto-public-addresses-only",
    "domain": "wealth",
    "screenIds": [
      "crypto"
    ],
    "priority": 92,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "connection-coingecko"
    }
  },
  {
    "id": "crypto-reconciliation-signal",
    "domain": "wealth",
    "screenIds": [
      "crypto"
    ],
    "requiredSignals": [
      "crypto_unreconciled_balance"
    ],
    "priority": 98,
    "pose": "pointing"
  },
  {
    "id": "metals-purity-spread-nbp",
    "domain": "wealth",
    "screenIds": [
      "metals"
    ],
    "priority": 92,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "connection-metalpriceapi"
    }
  },
  {
    "id": "metals-no-lots-signal",
    "domain": "wealth",
    "screenIds": [
      "metals"
    ],
    "requiredSignals": [
      "metals_no_lots"
    ],
    "priority": 95,
    "pose": "pointing"
  },
  {
    "id": "property-equity-loans",
    "domain": "wealth",
    "screenIds": [
      "property"
    ],
    "priority": 90,
    "pose": "calm"
  },
  {
    "id": "property-loan-actual-vs-forecast",
    "domain": "wealth",
    "screenIds": [
      "property"
    ],
    "subTabs": [
      "actual",
      "forecast"
    ],
    "priority": 94,
    "pose": "pointing"
  },
  {
    "id": "property-vehicle-tco-tab",
    "domain": "wealth",
    "screenIds": [
      "property"
    ],
    "subTabs": [
      "vehicle_tco",
      "energy"
    ],
    "priority": 94,
    "pose": "pointing"
  },
  {
    "id": "property-rental-tab",
    "domain": "wealth",
    "screenIds": [
      "property"
    ],
    "subTabs": [
      "rental",
      "costs"
    ],
    "priority": 94,
    "pose": "pointing"
  },
  {
    "id": "data-health-fix-priority",
    "domain": "system",
    "screenIds": [
      "data_health"
    ],
    "priority": 92,
    "pose": "pointing",
    "action": {
      "kind": "focus",
      "focusTarget": "dataHealth.topFix"
    }
  },
  {
    "id": "data-health-critical-signal",
    "domain": "system",
    "screenIds": [
      "data_health"
    ],
    "requiredSignals": [
      "data_health_critical_issues"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "focus",
      "focusTarget": "dataHealth.topFix"
    }
  },
  {
    "id": "ai-settings-byok-local",
    "domain": "system",
    "screenIds": [
      "ai_settings"
    ],
    "priority": 92,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "connection-ai"
    }
  },
  {
    "id": "ai-settings-local-unavailable-signal",
    "domain": "system",
    "screenIds": [
      "ai_settings"
    ],
    "requiredSignals": [
      "ai_local_unavailable"
    ],
    "priority": 98,
    "pose": "pointing"
  },
  {
    "id": "assistant-proposals-workflow",
    "domain": "system",
    "screenIds": [
      "assistant"
    ],
    "priority": 92,
    "pose": "calm",
    "action": {
      "kind": "focus",
      "focusTarget": "assistant.proposals"
    }
  },
  {
    "id": "assistant-disabled-mode-a-signal",
    "domain": "system",
    "screenIds": [
      "assistant"
    ],
    "requiredSignals": [
      "ai_disabled_mode_a"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "connection-ai"
    }
  },
  {
    "id": "suggestions-vs-assistant-queue",
    "domain": "system",
    "screenIds": [
      "suggestions"
    ],
    "priority": 92,
    "pose": "calm",
    "action": {
      "kind": "route",
      "target": {
        "kind": "screen",
        "screenId": "assistant"
      }
    }
  },
  {
    "id": "suggestions-pending-signal",
    "domain": "system",
    "screenIds": [
      "suggestions"
    ],
    "requiredSignals": [
      "ai_pending_drafts"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "focus",
      "focusTarget": "suggestions.drafts"
    }
  },
  {
    "id": "export-restore-verify",
    "domain": "system",
    "screenIds": [
      "export"
    ],
    "subTabs": [
      "restore"
    ],
    "priority": 94,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "backup-restore"
    }
  },
  {
    "id": "export-scope-warning-signal",
    "domain": "system",
    "screenIds": [
      "export"
    ],
    "requiredSignals": [
      "export_scope_warning"
    ],
    "priority": 98,
    "pose": "pointing",
    "action": {
      "kind": "guide",
      "guideId": "backup-restore"
    }
  },
  {
    "id": "onboarding-step-1-locale",
    "domain": "system",
    "screenIds": [
      "onboarding"
    ],
    "subTabs": [
      "1",
      "step1"
    ],
    "priority": 92,
    "pose": "wave"
  },
  {
    "id": "onboarding-step-2-goals",
    "domain": "system",
    "screenIds": [
      "onboarding"
    ],
    "subTabs": [
      "2",
      "step2"
    ],
    "priority": 92,
    "pose": "happy"
  },
  {
    "id": "onboarding-step-3-modules",
    "domain": "system",
    "screenIds": [
      "onboarding"
    ],
    "subTabs": [
      "3",
      "step3"
    ],
    "priority": 92,
    "pose": "calm"
  },
  {
    "id": "onboarding-step-4-appearance",
    "domain": "system",
    "screenIds": [
      "onboarding"
    ],
    "subTabs": [
      "4",
      "step4"
    ],
    "priority": 92,
    "pose": "happy"
  },
  {
    "id": "retirement-neutral-overview",
    "domain": "wealth",
    "screenIds": [
      "retirement"
    ],
    "excludeCountries": [
      "PL"
    ],
    "priority": 75,
    "pose": "calm"
  },
  {
    "id": "bonds-neutral-overview",
    "domain": "wealth",
    "screenIds": [
      "bonds"
    ],
    "excludeCountries": [
      "PL"
    ],
    "priority": 75,
    "pose": "calm"
  },
  {
    "id": "tax-report-neutral-overview",
    "domain": "wealth",
    "screenIds": [
      "tax_report"
    ],
    "excludeCountries": [
      "PL"
    ],
    "priority": 75,
    "pose": "calm"
  },
  {
    "id": "business-neutral-overview",
    "domain": "business",
    "screenIds": [
      "business"
    ],
    "excludeCountries": [
      "PL"
    ],
    "priority": 75,
    "pose": "calm",
    "action": {
      "kind": "guide",
      "guideId": "accountant-pack"
    }
  }
]);

export const TIP_METADATA_BY_ID: Readonly<Record<string, TresoTipMetadata>> =
  Object.freeze(
    Object.fromEntries(TIP_METADATA_LIST.map((meta) => [meta.id, meta])),
  );

export const TIP_IDS_BY_DOMAIN: Readonly<
  Record<TresoCatalogDomain, readonly string[]>
> = Object.freeze(
  Object.fromEntries(
    TRESO_CATALOG_DOMAINS.map((domain) => [
      domain,
      Object.freeze(
        TIP_METADATA_LIST.filter((meta) => meta.domain === domain).map(
          (meta) => meta.id,
        ),
      ),
    ]),
  ) as Record<TresoCatalogDomain, readonly string[]>,
);

export function resolveTipActionMeta(
  action: TresoTipActionMeta,
  label: string,
): TresoActionLink {
  switch (action.kind) {
    case "route":
      return { label, target: action.target };
    case "guide":
      return {
        label,
        guideId: action.guideId,
        ...(action.stepId ? { stepId: action.stepId } : {}),
      };
    case "focus":
      return { label, focusTarget: action.focusTarget };
  }
}

export function hydrateLocalizedTip(
  meta: TresoTipMetadata,
  localized: LocalizedTipStrings,
): TresoTip {
  const action =
    meta.action && localized.actionLabel
      ? resolveTipActionMeta(meta.action, localized.actionLabel)
      : undefined;

  return {
    id: meta.id,
    screenIds: meta.screenIds,
    ...(meta.subTabs ? { subTabs: meta.subTabs } : {}),
    ...(meta.relatedScreens ? { relatedScreens: meta.relatedScreens } : {}),
    ...(meta.requiredSignals ? { requiredSignals: meta.requiredSignals } : {}),
    ...(meta.excludeSignals ? { excludeSignals: meta.excludeSignals } : {}),
    ...(meta.countries ? { countries: meta.countries } : {}),
    ...(meta.excludeCountries
      ? { excludeCountries: meta.excludeCountries }
      : {}),
    ...(meta.workspaceKinds ? { workspaceKinds: meta.workspaceKinds } : {}),
    ...(meta.requiredModules ? { requiredModules: meta.requiredModules } : {}),
    ...(meta.canWriteRequired ? { requiresWrite: true } : {}),
    ...(meta.touchHidden ? { desktopOnly: true } : {}),
    priority: meta.priority,
    pose: meta.pose,
    title: localized.title,
    body: localized.body,
    ...(action ? { action } : {}),
    keywords: localized.keywords,
  };
}
