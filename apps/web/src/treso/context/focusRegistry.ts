import type { ConnectionGuideProviderId } from "../../features/connectionsModel.js";
import type { AppRouteId } from "../../routeMeta.js";

/**
 * Closed registry of safe focus targets for Treso `InteractiveGuide` and tip CTAs.
 *
 * Security & Anti-Clippy invariants:
 * - Strictly declarative & read-only focus/scroll actions (NEVER submit, delete, commit,
 *   approve, export, or revoke).
 * - Respects `leaveGuard` whenever cross-route navigation is required so unsaved forms
 *   are never discarded silently.
 * - On mobile viewports (`< 768px`), invoking a focus target collapses/closes `TresoDrawer`
 *   before focusing the field so the active input is never obscured under the open drawer.
 */
export const TRESO_FOCUS_TARGET_IDS = [
  "import.preview",
  "import.mapping",
  "import.conflicts",
  "security.aliases",
  "security.passkeys",
  "tax.status",
  "oki.annual",
  "receipt.links",
  "receipt.items",
  "receipt.metadata",
  "allowances.jars",
  "household.privacy",
  "business.reserves",
  "accountant.period",
  "portfolio.brokerImport",
  "portfolio.ledger",
  "emergency.bundle",
  "emergency.items",
  "account.opening",
  "transaction.category",
  "inbox.pending",
  "capture.redaction",
  "archive.warranty",
  "valuations.needsUpdate",
  "retirement.ppk",
  "connection.enableBanking",
  "connection.coingecko",
  "connection.twelvedata",
  "connection.metalpriceapi",
  "connection.ai",
  "export.restore",
  "export.archive",
  "dataHealth.topFix",
  "assistant.proposals",
  "suggestions.drafts",
] as const;

export type TresoFocusId = (typeof TRESO_FOCUS_TARGET_IDS)[number];

export interface TresoFocusTargetMeta {
  readonly id: TresoFocusId;
  readonly screenId: AppRouteId;
  /** Safe SPA route URL used only when navigating from a different screen. */
  readonly routeUrl: string;
  /** Additional screens where an in-place fallback selector is also valid without navigating. */
  readonly alternateScreens?: readonly AppRouteId[];
  /** Ordered CSS selectors / element IDs tried if no screen handler is explicitly registered. */
  readonly fallbackSelectors: readonly string[];
  /** Linked connection provider for `G12`–`G16` provider form focus delegation. */
  readonly connectionProvider?: ConnectionGuideProviderId;
}

export const TRESO_FOCUS_TARGETS: Readonly<
  Record<TresoFocusId, TresoFocusTargetMeta>
> = Object.freeze({
  "import.preview": {
    id: "import.preview",
    screenId: "import",
    routeUrl: "/import",
    fallbackSelectors: [
      '[data-testid="import-preview-step"]',
      '[data-testid="import-preview-button"]',
      '[data-testid="mapper-preview-button"]',
      '[data-testid="import-view"]',
    ],
  },
  "import.mapping": {
    id: "import.mapping",
    screenId: "import",
    routeUrl: "/import",
    fallbackSelectors: [
      '[data-testid="mapper-preview-button"]',
      '[data-testid="import-preview-button"]',
    ],
  },
  "import.conflicts": {
    id: "import.conflicts",
    screenId: "import",
    routeUrl: "/import",
    fallbackSelectors: [
      '[data-testid="import-preview-step"]',
      '[data-testid="import-preview-button"]',
    ],
  },
  "security.aliases": {
    id: "security.aliases",
    screenId: "security",
    routeUrl: "/security",
    fallbackSelectors: [
      '[data-testid="inbox-alias-input"]',
      '[data-testid="inbox-aliases-section"]',
    ],
  },
  "security.passkeys": {
    id: "security.passkeys",
    screenId: "security",
    routeUrl: "/security",
    fallbackSelectors: ['[data-testid="security-status"]'],
  },
  "tax.status": {
    id: "tax.status",
    screenId: "tax_report",
    routeUrl: "/tax?tab=pit38",
    fallbackSelectors: [
      '[data-testid="tax-report-status-banner"]',
      '[data-testid="tax-report-tab-pit38"]',
      '[data-testid="tax-report-feature"]',
    ],
  },
  "oki.annual": {
    id: "oki.annual",
    screenId: "tax_report",
    routeUrl: "/tax?tab=oki",
    fallbackSelectors: [
      '[data-testid="oki-annual-summary"]',
      '[data-testid="tax-report-tab-oki"]',
      '[data-testid="tax-report-feature"]',
    ],
  },
  "receipt.links": {
    id: "receipt.links",
    screenId: "receipt",
    routeUrl: "/archive",
    fallbackSelectors: [
      '[data-testid="receipt-links-list"]',
      '[data-testid="receipt-tab-summary"]',
    ],
  },
  "receipt.items": {
    id: "receipt.items",
    screenId: "receipt",
    routeUrl: "/archive",
    fallbackSelectors: ['[data-testid="receipt-tab-items"]'],
  },
  "receipt.metadata": {
    id: "receipt.metadata",
    screenId: "receipt",
    routeUrl: "/archive",
    fallbackSelectors: ['[data-testid="receipt-tab-metadata"]'],
  },
  "allowances.jars": {
    id: "allowances.jars",
    screenId: "family_allowances",
    routeUrl: "/allowances",
    fallbackSelectors: [
      '[data-testid="allowance-tab-entry"]',
      '[data-testid="allowance-alias-input"]',
      '[data-testid="allowances-status"]',
    ],
  },
  "household.privacy": {
    id: "household.privacy",
    screenId: "household",
    routeUrl: "/household",
    fallbackSelectors: [
      '[data-testid="household-privacy-card"]',
      '[data-testid="header-invite-member-btn"]',
    ],
  },
  "business.reserves": {
    id: "business.reserves",
    screenId: "business",
    routeUrl: "/business?tab=reserves",
    fallbackSelectors: [
      '[data-testid="reserve-zus-input"]',
      '[data-testid="business-reserves-card"]',
      '[data-testid="business-tab-reserves"]',
    ],
  },
  "accountant.period": {
    id: "accountant.period",
    screenId: "accountant_pack",
    routeUrl: "/business/accountant",
    alternateScreens: ["business"],
    fallbackSelectors: [
      "#accountant-period-input",
      '[data-testid="accountant-pack-card"]',
      '[data-testid="business-tab-accountant"]',
    ],
  },
  "portfolio.brokerImport": {
    id: "portfolio.brokerImport",
    screenId: "investments",
    routeUrl: "/investments",
    fallbackSelectors: [
      '[data-testid="broker-import-view"]',
      '[data-testid="broker-file-only-import-btn"]',
      '[data-testid="portfolio-tab-open-broker-import-btn"]',
      '[data-testid="portfolio-broker-import-btn"]',
    ],
  },
  "portfolio.ledger": {
    id: "portfolio.ledger",
    screenId: "investments",
    routeUrl: "/investments",
    fallbackSelectors: [
      '[data-testid="portfolio-tab-ledger"]',
      '[data-testid="portfolio-tabs"]',
    ],
  },
  "emergency.bundle": {
    id: "emergency.bundle",
    screenId: "emergency_vault",
    routeUrl: "/emergency-vault",
    fallbackSelectors: [
      '[data-testid="emergency-bundle-recipient-input"]',
      '[data-testid="emergency-vault-items-table"]',
    ],
  },
  "emergency.items": {
    id: "emergency.items",
    screenId: "emergency_vault",
    routeUrl: "/emergency-vault",
    fallbackSelectors: ['[data-testid="emergency-vault-items-table"]'],
  },
  "account.opening": {
    id: "account.opening",
    screenId: "accounts",
    routeUrl: "/accounts",
    fallbackSelectors: ['[data-testid="accounts-view"]'],
  },
  "transaction.category": {
    id: "transaction.category",
    screenId: "transactions",
    routeUrl: "/transactions",
    fallbackSelectors: ['[data-testid="quick-entry-view"]'],
  },
  "inbox.pending": {
    id: "inbox.pending",
    screenId: "inbox",
    routeUrl: "/inbox",
    fallbackSelectors: ['[data-testid="inbox-view"]'],
  },
  "capture.redaction": {
    id: "capture.redaction",
    screenId: "capture",
    routeUrl: "/capture",
    fallbackSelectors: ['[data-testid="capture-privacy-notice"]'],
  },
  "archive.warranty": {
    id: "archive.warranty",
    screenId: "archive",
    routeUrl: "/archive",
    fallbackSelectors: ['[data-testid="archive-view"]'],
  },
  "valuations.needsUpdate": {
    id: "valuations.needsUpdate",
    screenId: "valuations",
    routeUrl: "/valuations",
    fallbackSelectors: ['[data-testid="valuations-view"]'],
  },
  "retirement.ppk": {
    id: "retirement.ppk",
    screenId: "retirement",
    routeUrl: "/retirement",
    fallbackSelectors: ['[data-testid="retirement-view"]'],
  },
  "connection.enableBanking": {
    id: "connection.enableBanking",
    screenId: "connections",
    routeUrl: "/connections",
    alternateScreens: ["banks"],
    fallbackSelectors: [
      "#bank-cfg-app-id",
      "#connection-enable-banking-app-id",
      '[data-connection-provider="enable_banking"]',
    ],
    connectionProvider: "enable_banking",
  },
  "connection.coingecko": {
    id: "connection.coingecko",
    screenId: "connections",
    routeUrl: "/connections",
    fallbackSelectors: [
      "#connection-key-coingecko",
      '[data-connection-provider="coingecko"]',
    ],
    connectionProvider: "coingecko",
  },
  "connection.twelvedata": {
    id: "connection.twelvedata",
    screenId: "connections",
    routeUrl: "/connections",
    fallbackSelectors: [
      "#connection-key-twelvedata",
      '[data-connection-provider="twelvedata"]',
    ],
    connectionProvider: "twelvedata",
  },
  "connection.metalpriceapi": {
    id: "connection.metalpriceapi",
    screenId: "connections",
    routeUrl: "/connections",
    fallbackSelectors: [
      "#connection-key-metalpriceapi",
      '[data-connection-provider="metalpriceapi"]',
    ],
    connectionProvider: "metalpriceapi",
  },
  "connection.ai": {
    id: "connection.ai",
    screenId: "ai_settings",
    routeUrl: "/settings/ai",
    fallbackSelectors: ['[data-testid="ai-settings-page"]'],
    connectionProvider: "ai_byok",
  },
  "export.restore": {
    id: "export.restore",
    screenId: "export",
    routeUrl: "/export",
    fallbackSelectors: [
      '[data-testid="restore-file-input"]',
      '[data-testid="restore-archive-card"]',
      '[data-testid="export-page"]',
    ],
  },
  "export.archive": {
    id: "export.archive",
    screenId: "export",
    routeUrl: "/export",
    fallbackSelectors: [
      '[data-testid="export-download-btn"]',
      '[data-testid="export-archive-card"]',
    ],
  },
  "dataHealth.topFix": {
    id: "dataHealth.topFix",
    screenId: "data_health",
    routeUrl: "/data-health",
    fallbackSelectors: [
      '[data-testid="data-health-issues-list"]',
      '[data-testid="data-health-page"]',
    ],
  },
  "assistant.proposals": {
    id: "assistant.proposals",
    screenId: "assistant",
    routeUrl: "/assistant",
    fallbackSelectors: ['[data-testid="assistant-proposals-card"]'],
  },
  "suggestions.drafts": {
    id: "suggestions.drafts",
    screenId: "suggestions",
    routeUrl: "/suggestions",
    fallbackSelectors: [
      '[data-testid="suggestions-draft-list"]',
      '[data-testid="suggestions-screen"]',
    ],
  },
});

const FOCUS_ID_SET: ReadonlySet<string> = new Set(TRESO_FOCUS_TARGET_IDS);

export function isTresoFocusId(value: unknown): value is TresoFocusId {
  return typeof value === "string" && FOCUS_ID_SET.has(value);
}

interface BrowserWindowLike {
  readonly innerWidth: number;
  readonly matchMedia?: (query: string) => { readonly matches: boolean };
}

interface FocusableElementLike {
  readonly tagName?: string;
  readonly tabIndex?: number;
  readonly scrollIntoView?: (options: {
    readonly behavior: "auto" | "smooth";
    readonly block: "center";
  }) => void;
  readonly hasAttribute?: (name: string) => boolean;
  readonly setAttribute?: (name: string, value: string) => void;
  readonly focus?: (options?: { readonly preventScroll?: boolean }) => void;
}

interface BrowserDocumentLike {
  readonly querySelector: (selector: string) => FocusableElementLike | null;
}

function getBrowserWindow(): BrowserWindowLike | null {
  const g = globalThis as unknown as { readonly window?: BrowserWindowLike };
  return g.window ?? null;
}

function getBrowserDocument(): BrowserDocumentLike | null {
  const g = globalThis as unknown as {
    readonly document?: BrowserDocumentLike;
  };
  return g.document ?? null;
}

export function prefersReducedMotion(): boolean {
  const win = getBrowserWindow();
  if (!win || typeof win.matchMedia !== "function") {
    return false;
  }
  try {
    return win.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export function isMobileDrawerViewport(): boolean {
  const win = getBrowserWindow();
  if (!win) return false;
  if (typeof win.matchMedia === "function") {
    try {
      return win.matchMedia("(max-width: 767px)").matches;
    } catch {
      return win.innerWidth < 768;
    }
  }
  return win.innerWidth < 768;
}

const NATIVELY_FOCUSABLE_TAGS = new Set([
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "BUTTON",
  "A",
]);

/**
 * Safely scrolls an element into view and moves focus without triggering form submits.
 * Non-focusable container targets receive a temporary `tabIndex={-1}` so screen readers
 * and keyboard users land reliably at the section heading/card.
 */
export function focusDomElementSafely(
  el: FocusableElementLike | null,
): boolean {
  if (!el) return false;
  const behavior: "auto" | "smooth" = prefersReducedMotion()
    ? "auto"
    : "smooth";
  try {
    el.scrollIntoView?.({ behavior, block: "center" });
  } catch {
    // jsdom / SSR safety
  }
  const tag = (el.tagName ?? "").toUpperCase();
  const nativelyFocusable =
    NATIVELY_FOCUSABLE_TAGS.has(tag) ||
    (typeof el.tabIndex === "number" && el.tabIndex >= 0);

  if (!nativelyFocusable && el.hasAttribute && !el.hasAttribute("tabindex")) {
    el.setAttribute?.("tabindex", "-1");
  }
  try {
    el.focus?.({ preventScroll: true });
  } catch {
    try {
      el.focus?.();
    } catch {
      // ignore focus failure in non-interactive env
    }
  }
  return true;
}

export function focusFallbackSelectorForTarget(targetId: TresoFocusId): boolean {
  const doc = getBrowserDocument();
  if (!doc) return false;
  const meta = TRESO_FOCUS_TARGETS[targetId];
  for (const selector of meta.fallbackSelectors) {
    const el = doc.querySelector(selector);
    if (el) {
      return focusDomElementSafely(el);
    }
  }
  return false;
}
