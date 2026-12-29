export type IssueTranslator = (
  key: string,
  options: Record<string, unknown> & { readonly defaultValue: string },
) => unknown;

export type IssueSeverity = "info" | "warn" | "danger";

export interface PresentedIssue {
  readonly title: string;
  readonly explanation: string;
  readonly severity: IssueSeverity;
  readonly recoveryLabel?: string;
  readonly recoveryPath?: string;
  readonly technicalCode?: string;
}

interface IssueDescriptor {
  readonly key: string;
  readonly severity: IssueSeverity;
  readonly defaultTitle: string;
  readonly defaultExplanation: string;
  readonly recoveryKey?: string;
  readonly defaultRecovery?: string;
  readonly recoveryPath?: string;
}

const KNOWN_ISSUES: Readonly<Record<string, IssueDescriptor>> = {
  MISSING_PAYROLL: {
    key: "issues.missingPayroll",
    severity: "info",
    defaultTitle: "Gross salary needed for PPK estimate",
    defaultExplanation:
      "Add your gross monthly salary if you participate in PPK, or hide PPK if you do not use it.",
    recoveryKey: "issues.actions.addSalary",
    defaultRecovery: "Add salary",
  },
  MISSING_LIMIT: {
    key: "issues.missingLimit",
    severity: "info",
    defaultTitle: "Annual contribution limit not announced yet",
    defaultExplanation:
      "Official statutory limits for this year have not been published yet.",
  },
  LIMIT_EXCEEDED: {
    key: "issues.limitExceeded",
    severity: "warn",
    defaultTitle: "Annual contribution limit exceeded",
    defaultExplanation:
      "Recorded contributions are higher than the statutory annual limit for this wrapper.",
  },
  MODULE_DISABLED: {
    key: "issues.moduleDisabled",
    severity: "info",
    defaultTitle: "This section is turned off",
    defaultExplanation:
      "You can turn it on anytime in workspace setup without losing existing data.",
    recoveryKey: "issues.actions.openSetup",
    defaultRecovery: "Open setup",
    recoveryPath: "/onboarding",
  },
  CONFLICT: {
    key: "issues.conflict",
    severity: "warn",
    defaultTitle: "Data changed in another view",
    defaultExplanation:
      "Refresh the view and review the latest values before saving again.",
  },
  REVISION_CONFLICT: {
    key: "issues.conflict",
    severity: "warn",
    defaultTitle: "Data changed in another view",
    defaultExplanation:
      "Refresh the view and review the latest values before saving again.",
  },
  INCONSISTENT: {
    key: "issues.inconsistent",
    severity: "warn",
    defaultTitle: "Records need a quick check",
    defaultExplanation:
      "Two linked entries do not match yet. Review the details to reconcile them.",
  },
  FORBIDDEN: {
    key: "issues.forbidden",
    severity: "warn",
    defaultTitle: "Action not permitted for your role",
    defaultExplanation:
      "Your current workspace role has read-only access to this item.",
  },
  UNAUTHORIZED: {
    key: "issues.unauthorized",
    severity: "warn",
    defaultTitle: "Session expired",
    defaultExplanation: "Please sign in again to continue.",
    recoveryKey: "issues.actions.signIn",
    defaultRecovery: "Sign in",
    recoveryPath: "/security",
  },
  NOT_FOUND: {
    key: "issues.notFound",
    severity: "info",
    defaultTitle: "Item not found",
    defaultExplanation:
      "This record may have been removed or belongs to a different visibility scope.",
  },
  NETWORK_ERROR: {
    key: "issues.networkError",
    severity: "danger",
    defaultTitle: "Connection problem",
    defaultExplanation:
      "Could not reach the server. Check your connection and try again.",
  },
  VALIDATION_ERROR: {
    key: "issues.validationError",
    severity: "warn",
    defaultTitle: "Check the entered details",
    defaultExplanation:
      "One or more fields are incomplete or outside the allowed range.",
  },
  RATE_LIMITED: {
    key: "issues.rateLimited",
    severity: "warn",
    defaultTitle: "Too many requests",
    defaultExplanation: "Wait a moment before trying again.",
  },
  AI_CONSENT_REQUIRED: {
    key: "issues.aiConsentRequired",
    severity: "info",
    defaultTitle: "AI access is turned off",
    defaultExplanation:
      "Enable this AI capability in AI settings first if you want to use it.",
    recoveryPath: "/settings/ai",
  },
  AI_KEY_ROTATION_REQUIRED: {
    key: "issues.aiKeyRotationRequired",
    severity: "warn",
    defaultTitle: "New API key required for new provider",
    defaultExplanation:
      "Enter a fresh API key when switching AI provider or endpoint so old credentials are never sent to a different host.",
    recoveryPath: "/settings/ai",
  },
  AI_CAPABILITY_UNSUPPORTED: {
    key: "issues.aiCapabilityUnsupported",
    severity: "info",
    defaultTitle: "Not supported by this AI profile",
    defaultExplanation:
      "This provider profile does not support native PDF extraction. Use CSV/XLSX import or switch to a provider with PDF support.",
  },
  OPENING_BALANCE_UNKNOWN: {
    key: "dataHealth.issues.OPENING_BALANCE_UNKNOWN",
    severity: "warn",
    defaultTitle: "Opening balance not set",
    defaultExplanation:
      "Set a starting balance on this account so your totals stay accurate.",
    recoveryPath: "/accounts",
  },
  STATEMENT_GAP: {
    key: "dataHealth.issues.STATEMENT_GAP",
    severity: "warn",
    defaultTitle: "Missing statement dates",
    defaultExplanation:
      "Import the missing period to keep your account history continuous.",
    recoveryPath: "/import",
  },
  STATEMENT_COVERAGE_UNKNOWN: {
    key: "dataHealth.issues.STATEMENT_COVERAGE_UNKNOWN",
    severity: "info",
    defaultTitle: "Statement coverage not confirmed",
    defaultExplanation:
      "Confirm imported statement dates to verify continuity.",
    recoveryPath: "/import",
  },
  BALANCE_UNRECONCILED: {
    key: "dataHealth.issues.BALANCE_UNRECONCILED",
    severity: "warn",
    defaultTitle: "Balance differs from bank statement",
    defaultExplanation:
      "Check missing or duplicate transactions against your bank statement.",
    recoveryPath: "/accounts",
  },
  IMPORT_PARTIAL_ROLLBACK: {
    key: "dataHealth.issues.IMPORT_PARTIAL_ROLLBACK",
    severity: "warn",
    defaultTitle: "Import partially reversed",
    defaultExplanation:
      "Some edited rows stayed in the ledger when an import was reversed.",
    recoveryPath: "/import",
  },
  IMPORT_CONFLICT: {
    key: "dataHealth.issues.IMPORT_CONFLICT",
    severity: "danger",
    defaultTitle: "Import rows need review",
    defaultExplanation:
      "Open the import history to resolve duplicate or mismatched rows.",
    recoveryPath: "/import",
  },
  IMPORT_CONFIRMATION_CONFLICT: {
    key: "dataHealth.issues.IMPORT_CONFIRMATION_CONFLICT",
    severity: "warn",
    defaultTitle: "Statement overlap needs confirmation",
    defaultExplanation:
      "Review overlapping statement dates before confirming coverage.",
    recoveryPath: "/import",
  },
  DOCUMENT_INCOMPLETE: {
    key: "dataHealth.issues.DOCUMENT_INCOMPLETE",
    severity: "info",
    defaultTitle: "Receipt or invoice details incomplete",
    defaultExplanation:
      "Fill in the missing date or amount on this document.",
    recoveryPath: "/archive",
  },
  TRANSFER_PROPOSAL_PENDING: {
    key: "dataHealth.issues.TRANSFER_PROPOSAL_PENDING",
    severity: "info",
    defaultTitle: "Possible own transfer to confirm",
    defaultExplanation:
      "Confirm transfers between your own accounts so spending is not double-counted.",
    recoveryPath: "/transactions",
  },
  TRANSFER_PAIR_INCONSISTENT: {
    key: "dataHealth.issues.TRANSFER_PAIR_INCONSISTENT",
    severity: "warn",
    defaultTitle: "Transfer sides do not match",
    defaultExplanation:
      "Review both sides of this transfer to keep cashflow accurate.",
    recoveryPath: "/transactions",
  },
  LOT_FX_PENDING: {
    key: "dataHealth.issues.LOT_FX_PENDING",
    severity: "warn",
    defaultTitle: "Waiting for official exchange rate",
    defaultExplanation:
      "Refresh market rates to finish calculating acquisition cost.",
    recoveryPath: "/investments",
  },
  COST_BASIS_GAP: {
    key: "dataHealth.issues.COST_BASIS_GAP",
    severity: "warn",
    defaultTitle: "Missing purchase history for sold position",
    defaultExplanation:
      "Add the original buy trade so tax and gain figures are complete.",
    recoveryPath: "/investments",
  },
  MARKET_GAP: {
    key: "dataHealth.issues.MARKET_GAP",
    severity: "info",
    defaultTitle: "Latest market price unavailable",
    defaultExplanation:
      "Net worth uses the most recent available price until quotes update.",
    recoveryPath: "/net-worth",
  },
  BYOK_MARKET_GAP: {
    key: "dataHealth.issues.BYOK_MARKET_GAP",
    severity: "info",
    defaultTitle: "Instrument quote needs manual or provider update",
    defaultExplanation:
      "Update the latest price or market feed for this instrument.",
    recoveryPath: "/investments",
  },
  VALUATION_STALE: {
    key: "dataHealth.issues.VALUATION_STALE",
    severity: "info",
    defaultTitle: "Net worth valuation needs refresh",
    defaultExplanation:
      "Recalculate net worth history to reflect your latest edits.",
    recoveryPath: "/net-worth",
  },
  VALUATION_GAP: {
    key: "dataHealth.issues.VALUATION_GAP",
    severity: "warn",
    defaultTitle: "Incomplete valuation for some days",
    defaultExplanation:
      "Some assets are missing prices or exchange rates for part of this range.",
    recoveryPath: "/net-worth",
  },
  SOURCE_MODULE_DISABLED: {
    key: "dataHealth.issues.SOURCE_MODULE_DISABLED",
    severity: "info",
    defaultTitle: "Related section is turned off",
    defaultExplanation:
      "Turn on the related module in setup if you want to include it here.",
    recoveryPath: "/onboarding",
  },
};

const RAW_CODE_RE = /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/;

function sanitizeFallbackText(raw: string, safeFallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed || RAW_CODE_RE.test(trimmed)) {
    return safeFallback;
  }
  return trimmed;
}

/**
 * Translates any backend error/status/warning enum code into human-friendly,
 * normalsi-first UI copy without ever echoing raw `UPPER_SNAKE` codes into
 * primary title or explanation strings.
 */
export function presentIssue(
  code: string | null | undefined,
  t: IssueTranslator,
  params?: Record<string, unknown>,
): PresentedIssue {
  const normalized = (code ?? "").trim().toUpperCase();
  const descriptor = KNOWN_ISSUES[normalized];

  if (descriptor) {
    const titleKey = `${descriptor.key}.title`;
    const descKey = descriptor.key.startsWith("dataHealth.")
      ? `${descriptor.key}.detail`
      : `${descriptor.key}.explanation`;
    const title = sanitizeFallbackText(
      String(
        t(titleKey, {
          ...(params ?? {}),
          defaultValue: descriptor.defaultTitle,
        }),
      ),
      descriptor.defaultTitle,
    );
    const explanation = sanitizeFallbackText(
      String(
        t(descKey, {
          ...(params ?? {}),
          defaultValue: descriptor.defaultExplanation,
        }),
      ),
      descriptor.defaultExplanation,
    );
    const recoveryLabel = descriptor.recoveryKey
      ? String(
          t(descriptor.recoveryKey, {
            defaultValue: descriptor.defaultRecovery ?? "",
          }),
        )
      : undefined;

    return {
      title,
      explanation,
      severity: descriptor.severity,
      ...(recoveryLabel ? { recoveryLabel } : {}),
      ...(descriptor.recoveryPath ? { recoveryPath: descriptor.recoveryPath } : {}),
      ...(normalized ? { technicalCode: normalized } : {}),
    };
  }

  const genericTitle = String(
    t("issues.generic.title", {
      defaultValue: "Something needs your attention",
    }),
  );
  const genericExplanation = String(
    t("issues.generic.explanation", {
      defaultValue:
        "This data could not be loaded or processed right now. Try refreshing in a moment.",
    }),
  );

  return {
    title: sanitizeFallbackText(genericTitle, "Something needs your attention"),
    explanation: sanitizeFallbackText(
      genericExplanation,
      "This data could not be loaded or processed right now. Try refreshing in a moment.",
    ),
    severity: normalized.startsWith("HTTP_5") || normalized === "ERR"
      ? "danger"
      : "warn",
    ...(normalized ? { technicalCode: normalized } : {}),
  };
}
