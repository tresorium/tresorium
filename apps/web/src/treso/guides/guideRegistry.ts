import type { ModuleKey, WorkspaceKind } from "@tresorium/core";
import type { ConnectionGuideProviderId } from "../../features/connectionsModel.js";
import type { AppRouteId } from "../../routeMeta.js";
import type { TresoFocusId } from "../context/focusRegistry.js";
import type { TresoSignalId } from "../context/signalRegistry.js";

/**
 * Canonical registry of `InteractiveGuide` procedures (`G01`–`G17`).
 *
 * Architectural invariants:
 * - 100% deterministic, zero AI requests, zero web storage.
 * - Structural metadata (screen bindings, country/workspace/module gates, focus targets,
 *   verified external URLs, public command templates) lives ONCE in TypeScript here,
 *   while all human-readable copy lives in per-guide lazy-loaded locale bundles under
 *   `catalog/strings/<locale>/guides/items/`.
 * - Strict country gating (`countries: ["PL"]`) is decoupled from UI locale so `tax-pit38`,
 *   `tax-oki`, and `business-jdg` only appear for Polish workspaces regardless of UI language.
 */
export const INTERACTIVE_GUIDE_IDS = [
  "csv-import",
  "inbox-automation",
  "tax-pit38",
  "tax-oki",
  "receipt-lifecycle",
  "family-allowances",
  "household-privacy",
  "business-jdg",
  "accountant-pack",
  "broker-file-import",
  "emergency-recovery",
  "connection-enable-banking",
  "connection-coingecko",
  "connection-twelvedata",
  "connection-metalpriceapi",
  "connection-ai",
  "backup-restore",
] as const;

export type InteractiveGuideId = (typeof INTERACTIVE_GUIDE_IDS)[number];

export type InteractiveGuideCopyBoxKind =
  | "static_template"
  | "verified_callback_url"
  | "public_command"
  | "checklist";

export interface InteractiveGuideCopyBoxMeta {
  readonly id: string;
  readonly kind: InteractiveGuideCopyBoxKind;
  /** Optional step ID where this copy box should appear (otherwise top/checklist area). */
  readonly stepId?: string;
  /** Language-neutral technical snippet (e.g. `age-keygen`, JSON payload, HTTP header template). */
  readonly literalContent?: string;
}

export interface InteractiveGuideConditionalWarningMeta {
  readonly id: string;
  readonly tone: "info" | "warn" | "danger" | "success";
  /** Signals that elevate this warning to an active highlight banner at the top of the guide. */
  readonly activeOnSignals?: readonly TresoSignalId[];
  /** Always highlighted prominently (e.g. PIT-38 draftOnly or Emergency Vault no-secrets). */
  readonly alwaysHighlighted?: boolean;
}

export interface InteractiveGuideExternalLinkMeta {
  readonly id: string;
  readonly url: string;
}

export interface InteractiveGuideSpec {
  readonly id: InteractiveGuideId;
  readonly code:
    | "G01"
    | "G02"
    | "G03"
    | "G04"
    | "G05"
    | "G06"
    | "G07"
    | "G08"
    | "G09"
    | "G10"
    | "G11"
    | "G12"
    | "G13"
    | "G14"
    | "G15"
    | "G16"
    | "G17";
  readonly screenIds: readonly AppRouteId[];
  readonly subTabs?: readonly string[];
  readonly estimatedMinutes: number;
  readonly stepIds: readonly string[];
  readonly copyBoxes: readonly InteractiveGuideCopyBoxMeta[];
  readonly variantIds?: readonly string[];
  readonly conditionalWarnings?: readonly InteractiveGuideConditionalWarningMeta[];
  readonly externalLinks?: readonly InteractiveGuideExternalLinkMeta[];
  readonly primaryFocusTarget: TresoFocusId;
  readonly countries?: readonly string[];
  readonly workspaceKinds?: readonly WorkspaceKind[];
  readonly requiredModules?: readonly ModuleKey[];
  readonly connectionProvider?: ConnectionGuideProviderId;
}

export const INTERACTIVE_GUIDES: Readonly<
  Record<InteractiveGuideId, InteractiveGuideSpec>
> = Object.freeze({
  "csv-import": {
    id: "csv-import",
    code: "G01",
    screenIds: ["import", "dashboard", "accounts", "data_health"],
    estimatedMinutes: 3,
    stepIds: ["select_file", "mapping", "preview", "conflicts", "verify"],
    copyBoxes: [
      {
        id: "csv_sample",
        kind: "static_template",
        stepId: "mapping",
      },
    ],
    conditionalWarnings: [
      {
        id: "conflicts",
        tone: "warn",
        activeOnSignals: ["import_conflicts_pending"],
      },
      {
        id: "invalid_rows",
        tone: "warn",
        activeOnSignals: ["import_invalid_rows"],
      },
    ],
    primaryFocusTarget: "import.preview",
  },
  "inbox-automation": {
    id: "inbox-automation",
    code: "G02",
    screenIds: ["inbox", "security"],
    estimatedMinutes: 5,
    stepIds: ["enable_module", "create_alias", "create_token", "configure_device", "test_event"],
    copyBoxes: [
      {
        id: "inbox_json_template",
        kind: "static_template",
        stepId: "configure_device",
        literalContent: JSON.stringify(
          {
            amountMinor: "-4299",
            currency: "PLN",
            occurredAt: "2026-12-15T12:34:00Z",
            merchant: "Test Shop",
            accountAlias: "personal-card",
            source: "android_macrodroid",
            externalEventId: "example-event-001",
          },
          null,
          2,
        ),
      },
      {
        id: "inbox_headers_template",
        kind: "static_template",
        stepId: "configure_device",
        literalContent: [
          "POST /api/v1/inbox",
          "Authorization: Bearer <device-inbox-token>",
          "Idempotency-Key: <unique-event-id>",
          "Content-Type: application/json",
        ].join("\n"),
      },
    ],
    variantIds: ["macrodroid", "tasker", "apple_shortcuts", "custom"],
    conditionalWarnings: [
      {
        id: "no_sensitive_payload",
        tone: "danger",
        alwaysHighlighted: true,
      },
      {
        id: "no_aliases",
        tone: "warn",
        activeOnSignals: ["inbox_no_aliases"],
      },
    ],
    primaryFocusTarget: "security.aliases",
  },
  "tax-pit38": {
    id: "tax-pit38",
    code: "G03",
    screenIds: ["tax_report", "investments", "data_health"],
    subTabs: ["pit38"],
    estimatedMinutes: 4,
    stepIds: ["year_rules", "lots_fifo", "dividends_wht", "exclusions", "reconcile"],
    copyBoxes: [
      {
        id: "pit38_checklist",
        kind: "checklist",
      },
    ],
    conditionalWarnings: [
      {
        id: "draft_only",
        tone: "warn",
        alwaysHighlighted: true,
      },
      {
        id: "rules_mismatch",
        tone: "danger",
        activeOnSignals: ["tax_rules_mismatch"],
      },
      {
        id: "incomplete",
        tone: "warn",
        activeOnSignals: ["tax_report_incomplete"],
      },
    ],
    countries: ["PL"],
    primaryFocusTarget: "tax.status",
  },
  "tax-oki": {
    id: "tax-oki",
    code: "G04",
    screenIds: ["tax_report", "investments"],
    subTabs: ["oki"],
    estimatedMinutes: 4,
    stepIds: ["account_classification", "daily_valuations", "denominator_compare", "statements", "forecast_payment"],
    copyBoxes: [
      {
        id: "oki_checklist",
        kind: "checklist",
      },
    ],
    conditionalWarnings: [
      {
        id: "simulation",
        tone: "info",
        activeOnSignals: ["oki_simulation"],
      },
      {
        id: "incomplete",
        tone: "danger",
        activeOnSignals: ["oki_incomplete", "oki_valuation_gap"],
      },
      {
        id: "provisional",
        tone: "warn",
        activeOnSignals: ["oki_provisional_denominator"],
      },
      {
        id: "estimated",
        tone: "warn",
        activeOnSignals: ["oki_estimated", "oki_reconciliation_difference"],
      },
      {
        id: "final",
        tone: "success",
        activeOnSignals: ["oki_final"],
      },
    ],
    countries: ["PL"],
    primaryFocusTarget: "oki.annual",
  },
  "receipt-lifecycle": {
    id: "receipt-lifecycle",
    code: "G05",
    screenIds: ["capture", "archive", "receipt", "suggestions"],
    estimatedMinutes: 3,
    stepIds: ["choose_file", "redact_scope", "verify_fields", "link_transactions", "warranty"],
    copyBoxes: [
      {
        id: "receipt_checklist",
        kind: "checklist",
      },
    ],
    conditionalWarnings: [
      {
        id: "pdf_no_redaction",
        tone: "warn",
        activeOnSignals: ["capture_pdf_selected"],
      },
      {
        id: "items_mismatch",
        tone: "warn",
        activeOnSignals: ["receipt_items_mismatch"],
      },
    ],
    primaryFocusTarget: "receipt.links",
  },
  "family-allowances": {
    id: "family-allowances",
    code: "G06",
    screenIds: ["family_allowances", "household"],
    estimatedMinutes: 3,
    stepIds: ["create_program", "cadence_amount", "jar_split", "record_entry", "guardians"],
    copyBoxes: [
      {
        id: "jar_split_template",
        kind: "static_template",
        stepId: "jar_split",
      },
    ],
    conditionalWarnings: [
      {
        id: "guardian_managed_only",
        tone: "info",
        alwaysHighlighted: true,
      },
    ],
    primaryFocusTarget: "allowances.jars",
  },
  "household-privacy": {
    id: "household-privacy",
    code: "G07",
    screenIds: [
      "household",
      "settlements",
      "accounts",
      "transactions",
      "capture",
      "family_allowances",
    ],
    estimatedMinutes: 3,
    stepIds: ["check_role", "pick_view", "check_target_visibility", "preview_settlement", "republish_or_revoke"],
    copyBoxes: [
      {
        id: "privacy_checklist",
        kind: "checklist",
      },
    ],
    variantIds: ["mine", "ours", "all"],
    conditionalWarnings: [
      {
        id: "all_never_exposes_others",
        tone: "info",
        alwaysHighlighted: true,
      },
    ],
    primaryFocusTarget: "household.privacy",
  },
  "business-jdg": {
    id: "business-jdg",
    code: "G08",
    screenIds: ["business", "dashboard"],
    estimatedMinutes: 4,
    stepIds: ["workspace_month", "profile_or_manual", "invoices_costs", "check_reserves", "record_payment"],
    copyBoxes: [
      {
        id: "jdg_checklist",
        kind: "checklist",
      },
    ],
    conditionalWarnings: [
      {
        id: "workspace_required",
        tone: "warn",
        activeOnSignals: ["jdg_workspace_required"],
      },
      {
        id: "unpaid_reserves",
        tone: "warn",
        activeOnSignals: ["jdg_unpaid_reserves"],
      },
      {
        id: "unconfirmed_invoices",
        tone: "warn",
        activeOnSignals: ["jdg_unconfirmed_invoices"],
      },
    ],
    countries: ["PL"],
    primaryFocusTarget: "business.reserves",
  },
  "accountant-pack": {
    id: "accountant-pack",
    code: "G09",
    screenIds: ["business", "accountant_pack"],
    estimatedMinutes: 3,
    stepIds: ["select_period", "verify_invoices", "choose_encryption", "reauthenticate", "deliver_safely"],
    copyBoxes: [
      {
        id: "accountant_checklist",
        kind: "checklist",
      },
    ],
    conditionalWarnings: [
      {
        id: "zip_vs_age",
        tone: "info",
        alwaysHighlighted: true,
      },
    ],
    primaryFocusTarget: "accountant.period",
  },
  "broker-file-import": {
    id: "broker-file-import",
    code: "G10",
    screenIds: ["investments"],
    subTabs: ["import_sync", "broker"],
    estimatedMinutes: 4,
    stepIds: ["choose_portfolio", "upload_file", "resolve_instruments", "check_cash_fees", "verify_lots"],
    copyBoxes: [
      {
        id: "broker_checklist",
        kind: "checklist",
      },
    ],
    conditionalWarnings: [
      {
        id: "file_only_policy",
        tone: "info",
        alwaysHighlighted: true,
      },
    ],
    primaryFocusTarget: "portfolio.brokerImport",
  },
  "emergency-recovery": {
    id: "emergency-recovery",
    code: "G11",
    screenIds: ["emergency_vault"],
    estimatedMinutes: 5,
    stepIds: ["add_instructions", "recipient_keygen", "verify_public_key", "export_bundle", "offline_drill"],
    copyBoxes: [
      {
        id: "age_keygen_cmd",
        kind: "public_command",
        stepId: "recipient_keygen",
        literalContent: "age-keygen -o emergency-recipient.key",
      },
      {
        id: "age_decrypt_cmd",
        kind: "public_command",
        stepId: "offline_drill",
        literalContent:
          "age --decrypt --identity emergency-recipient.key \\\n  --output emergency-vault.zip \\\n  emergency-vault.zip.age",
      },
    ],
    conditionalWarnings: [
      {
        id: "never_store_secrets",
        tone: "danger",
        alwaysHighlighted: true,
      },
    ],
    externalLinks: [
      {
        id: "age_docs",
        url: "https://age-encryption.org/",
      },
    ],
    primaryFocusTarget: "emergency.bundle",
  },
  "connection-enable-banking": {
    id: "connection-enable-banking",
    code: "G12",
    screenIds: ["connections", "banks"],
    estimatedMinutes: 3,
    stepIds: ["open_panel", "register_callback", "save_credentials"],
    copyBoxes: [
      {
        id: "enable_banking_callback",
        kind: "verified_callback_url",
      },
    ],
    externalLinks: [
      {
        id: "signup",
        url: "https://enablebanking.com/sign-in/",
      },
    ],
    primaryFocusTarget: "connection.enableBanking",
    connectionProvider: "enable_banking",
  },
  "connection-coingecko": {
    id: "connection-coingecko",
    code: "G13",
    screenIds: ["connections", "crypto", "valuations"],
    estimatedMinutes: 2,
    stepIds: ["open_dashboard", "generate_key", "select_tier_test"],
    copyBoxes: [
      {
        id: "coingecko_checklist",
        kind: "checklist",
      },
    ],
    externalLinks: [
      {
        id: "signup",
        url: "https://www.coingecko.com/en/developers/dashboard",
      },
    ],
    primaryFocusTarget: "connection.coingecko",
    connectionProvider: "coingecko",
  },
  "connection-twelvedata": {
    id: "connection-twelvedata",
    code: "G14",
    screenIds: ["connections", "investments", "valuations"],
    estimatedMinutes: 2,
    stepIds: ["create_account", "copy_key", "test_or_manual"],
    copyBoxes: [
      {
        id: "twelvedata_checklist",
        kind: "checklist",
      },
    ],
    externalLinks: [
      {
        id: "signup",
        url: "https://twelvedata.com/signup",
      },
    ],
    primaryFocusTarget: "connection.twelvedata",
    connectionProvider: "twelvedata",
  },
  "connection-metalpriceapi": {
    id: "connection-metalpriceapi",
    code: "G15",
    screenIds: ["connections", "metals", "valuations"],
    estimatedMinutes: 2,
    stepIds: ["check_free_nbp", "copy_key", "test_units"],
    copyBoxes: [
      {
        id: "metalpriceapi_checklist",
        kind: "checklist",
      },
    ],
    externalLinks: [
      {
        id: "signup",
        url: "https://metalpriceapi.com/signup",
      },
    ],
    primaryFocusTarget: "connection.metalpriceapi",
    connectionProvider: "metalpriceapi",
  },
  "connection-ai": {
    id: "connection-ai",
    code: "G16",
    screenIds: ["connections", "ai_settings", "assistant", "suggestions"],
    estimatedMinutes: 3,
    stepIds: ["choose_mode", "save_provider", "enable_consents"],
    copyBoxes: [
      {
        id: "ai_checklist",
        kind: "checklist",
      },
    ],
    externalLinks: [
      {
        id: "signup",
        url: "https://console.anthropic.com/settings/keys",
      },
    ],
    primaryFocusTarget: "connection.ai",
    connectionProvider: "ai_byok",
  },
  "backup-restore": {
    id: "backup-restore",
    code: "G17",
    screenIds: ["export", "security"],
    estimatedMinutes: 3,
    stepIds: [
      "choose_archive_type",
      "download_zip_verify",
      "store_offline",
      "preview_restore",
      "reauth_commit",
    ],
    copyBoxes: [
      {
        id: "backup_restore_checklist",
        kind: "checklist",
      },
    ],
    conditionalWarnings: [
      {
        id: "archive_vs_packs",
        tone: "info",
        alwaysHighlighted: true,
      },
      {
        id: "scope_all_default",
        tone: "warn",
        activeOnSignals: ["export_scope_warning"],
      },
    ],
    primaryFocusTarget: "export.restore",
  },
});

export const CONNECTION_PROVIDER_TO_GUIDE_ID: Readonly<
  Record<ConnectionGuideProviderId, InteractiveGuideId>
> = Object.freeze({
  enable_banking: "connection-enable-banking",
  coingecko: "connection-coingecko",
  twelvedata: "connection-twelvedata",
  metalpriceapi: "connection-metalpriceapi",
  ai_byok: "connection-ai",
});

const INTERACTIVE_GUIDE_ID_SET: ReadonlySet<string> = new Set(
  INTERACTIVE_GUIDE_IDS,
);

export function isInteractiveGuideId(
  value: unknown,
): value is InteractiveGuideId {
  return typeof value === "string" && INTERACTIVE_GUIDE_ID_SET.has(value);
}

export interface GuideEligibilityContext {
  readonly country?: string | null;
  readonly workspaceKind?: WorkspaceKind | null;
  readonly enabledModules?: ReadonlySet<string> | readonly string[];
}

export function isGuideEligibleForContext(
  spec: InteractiveGuideSpec,
  ctx?: GuideEligibilityContext,
): boolean {
  const country = ctx?.country?.trim().toUpperCase() ?? null;
  if (spec.countries && spec.countries.length > 0) {
    if (!country) return false;
    if (!spec.countries.some((c) => c.toUpperCase() === country)) {
      return false;
    }
  }
  if (ctx?.workspaceKind && spec.workspaceKinds && spec.workspaceKinds.length > 0) {
    if (!spec.workspaceKinds.includes(ctx.workspaceKind)) {
      return false;
    }
  }
  if (ctx?.enabledModules && spec.requiredModules && spec.requiredModules.length > 0) {
    const modSet =
      ctx.enabledModules instanceof Set
        ? ctx.enabledModules
        : new Set(ctx.enabledModules);
    if (!spec.requiredModules.every((m) => modSet.has(m))) {
      return false;
    }
  }
  return true;
}

export function selectInteractiveGuidesForScreen(
  screenId: string,
  options?: GuideEligibilityContext & { readonly subTab?: string | null },
): readonly InteractiveGuideSpec[] {
  const subTab = options?.subTab ?? null;
  const matches: Array<{ readonly spec: InteractiveGuideSpec; readonly rank: number }> =
    [];
  for (const id of INTERACTIVE_GUIDE_IDS) {
    const spec = INTERACTIVE_GUIDES[id];
    if (!isGuideEligibleForContext(spec, options)) continue;
    if (!spec.screenIds.includes(screenId as AppRouteId)) continue;
    const exactSubTab =
      subTab !== null &&
      Array.isArray(spec.subTabs) &&
      spec.subTabs.includes(subTab);
    matches.push({
      spec,
      rank: exactSubTab ? 2 : spec.screenIds[0] === screenId ? 1 : 0,
    });
  }
  matches.sort((a, b) => b.rank - a.rank);
  return matches.map((m) => m.spec);
}
