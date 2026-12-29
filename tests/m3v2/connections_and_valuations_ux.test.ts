import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildEnableBankingConfigPayload,
  CONNECTION_GUIDE_PROVIDER_IDS,
  CONNECTION_PROVIDER_GUIDES,
  type ConnectionGuideProviderId,
  mapProviderTestErrorToKey,
  resolveGuidePose,
  resolveInitialBankRedirectDraft,
  resolveNextGuideTestState,
  resolveProviderTestMessage,
  shouldActivateTresoChat,
} from "../../apps/web/src/features/connectionsModel.js";
import { cryptoPriceSeriesKey } from "../../apps/web/src/features/cryptoQuoteUtils.js";
import { selectActiveMetalSeries } from "../../apps/web/src/features/metalsChartUtils.js";
import {
  buildBatchValuationPayload,
  detectPriceOutlier,
  mapValuationErrorToKey,
  parseValuationDecimalInput,
  resolveBatchValidationErrorKey,
  resolveValuationItemDisplayName,
  resolveValuationItemDisplayNameKey,
  shouldInvalidateValuationQueryKey,
  updateValuationDraft,
  type ValuationItemViewDto,
} from "../../apps/web/src/features/valuationsModel.js";
import { buildCommandDestinations } from "../../apps/web/src/lib/commandPaletteModel.js";
import { buildNavigationModel } from "../../apps/web/src/lib/navConfig.js";
import {
  ROUTE_META_REGISTRY,
  resolveRouteIdFromPath,
} from "../../apps/web/src/routeMeta.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const RAW_UPPER_SNAKE_RE = /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/;

describe("Task 4: Guided Connections Hub & Mode-A-Isolated Treso Connection Guide", () => {
  it("defines all 5 CONNECTION_PROVIDER_GUIDES with verified https URLs, 3 steps, non-misleading plan labels, and explicit caveats", () => {
    const expectedIds: readonly ConnectionGuideProviderId[] = [
      "enable_banking",
      "coingecko",
      "twelvedata",
      "metalpriceapi",
      "ai_byok",
    ];
    expect(CONNECTION_GUIDE_PROVIDER_IDS).toEqual(expectedIds);
    expect(Object.keys(CONNECTION_PROVIDER_GUIDES).sort()).toEqual(
      [...expectedIds].sort(),
    );

    const expectedHosts: Record<ConnectionGuideProviderId, string> = {
      enable_banking: "enablebanking.com",
      coingecko: "www.coingecko.com",
      twelvedata: "twelvedata.com",
      metalpriceapi: "metalpriceapi.com",
      ai_byok: "console.anthropic.com",
    };

    for (const id of expectedIds) {
      const spec = CONNECTION_PROVIDER_GUIDES[id];
      expect(spec, `Missing guide spec for ${id}`).toBeDefined();
      expect(spec.id).toBe(id);

      // Verified https:// official signup URL
      const parsedUrl = new URL(spec.signupUrl);
      expect(parsedUrl.protocol).toBe("https:");
      expect(parsedUrl.hostname).toBe(expectedHosts[id]);

      // Exactly 3 numbered step keys
      expect(spec.steps).toHaveLength(3);
      for (const step of spec.steps) {
        expect(step.id.length).toBeGreaterThan(0);
        expect(step.titleKey).toMatch(/^connections\.guide\./);
        expect(step.bodyKey).toMatch(/^connections\.guide\./);
        expect(step.titleKey).not.toMatch(RAW_UPPER_SNAKE_RE);
        expect(step.bodyKey).not.toMatch(RAW_UPPER_SNAKE_RE);
      }

      // Honest plan label keys — never blanket "always free"
      expect(spec.planLabelKey).toMatch(/^connections\.providers\./);
      expect(spec.planLabelKey.toLowerCase()).not.toContain("alwaysfree");
      expect(spec.planKind.toLowerCase()).not.toContain("always_free");

      // Explicit caveat key on every provider
      expect(spec.caveatKey).toMatch(/^connections\.providers\./);
      expect(spec.setupMinutes).toBeGreaterThanOrEqual(1);
      expect(spec.setupMinutes).toBeLessThanOrEqual(10);
    }

    // Provider-specific accuracy checks
    const enable = CONNECTION_PROVIDER_GUIDES.enable_banking;
    expect(enable.copyRedirectUrl).toBe(true);
    expect(enable.planKind).toBe("personal_restricted");
    expect(enable.caveatFlags.restrictedPersonalMode).toBe(true);
    expect(enable.caveatFlags.bankDependentConsentWindow).toBe(true);
    expect(enable.caveatFlags.hardcodedConsentDays).toBeNull();
    expect(enable.internalRoutePath).toBe("/banks");

    const coingecko = CONNECTION_PROVIDER_GUIDES.coingecko;
    expect(coingecko.copyRedirectUrl).toBe(false);
    expect(coingecko.supportsInlineMarketKey).toBe(true);
    expect(coingecko.tierOptions).toEqual(["demo", "pro"]);
    expect(coingecko.defaultTier).toBe("demo");

    const twelvedata = CONNECTION_PROVIDER_GUIDES.twelvedata;
    expect(twelvedata.copyRedirectUrl).toBe(false);
    expect(twelvedata.supportsInlineMarketKey).toBe(true);
    expect(twelvedata.tierOptions).toEqual(["free", "paid", "pro"]);
    expect(twelvedata.defaultTier).toBe("free");
    expect(twelvedata.caveatFlags.usOnlyBasicTier).toBe(true);

    const metalpriceapi = CONNECTION_PROVIDER_GUIDES.metalpriceapi;
    expect(metalpriceapi.copyRedirectUrl).toBe(false);
    expect(metalpriceapi.supportsInlineMarketKey).toBe(true);
    expect(metalpriceapi.tierOptions).toEqual(["free", "paid", "pro"]);
    expect(metalpriceapi.defaultTier).toBe("free");
    expect(metalpriceapi.caveatFlags.nbpGoldFreeForPln).toBe(true);

    const aiByok = CONNECTION_PROVIDER_GUIDES.ai_byok;
    expect(aiByok.copyRedirectUrl).toBe(false);
    expect(aiByok.supportsInlineMarketKey).toBe(false);
    expect(aiByok.tierOptions).toEqual([]);
    expect(aiByok.defaultTier).toBeNull();
    expect(aiByok.internalRoutePath).toBe("/settings/ai");
  });

  it("maps every backend provider test error enum and BANK_CONFIG_IN_USE to localized i18n keys with zero raw uppercase codes", () => {
    const knownCodes = [
      "NOT_CONFIGURED",
      "RATE_LIMITED",
      "INVALID_API_KEY",
      "ENTITLEMENT_DENIED",
      "TIMEOUT",
      "PROVIDER_ERROR",
      "INVALID_PROVIDER_TIER",
      "CREDENTIAL_INTEGRITY_ERROR",
      "BANK_CONFIG_IN_USE",
      "BANK_CONFIG_CHANGED",
      "INVALID_RSA_PRIVATE_KEY",
      "INVALID_REDIRECT_URL",
      "FORBIDDEN",
      "TOO_MANY_REQUESTS",
    ] as const;

    const mappedKeys = new Set<string>();
    for (const code of knownCodes) {
      const key = mapProviderTestErrorToKey(code);
      expect(key, `Code ${code} must map to connections.errors.*`).toMatch(
        /^connections\.errors\.[a-z][a-zA-Z0-9]+$/,
      );
      expect(
        RAW_UPPER_SNAKE_RE.test(key),
        `Code ${code} leaked raw uppercase token in "${key}"`,
      ).toBe(false);
      mappedKeys.add(key);
    }

    // Specific critical error mappings stay distinct
    expect(mapProviderTestErrorToKey("BANK_CONFIG_IN_USE")).toBe(
      "connections.errors.bankConfigInUse",
    );
    expect(mapProviderTestErrorToKey("INVALID_API_KEY")).toBe(
      "connections.errors.invalidApiKey",
    );
    expect(mapProviderTestErrorToKey("ENTITLEMENT_DENIED")).toBe(
      "connections.errors.entitlementDenied",
    );
    expect(mapProviderTestErrorToKey("RATE_LIMITED")).toBe(
      "connections.errors.rateLimited",
    );
    expect(mapProviderTestErrorToKey("TIMEOUT")).toBe(
      "connections.errors.timeout",
    );
    expect(mapProviderTestErrorToKey("NOT_CONFIGURED")).toBe(
      "connections.errors.notConfigured",
    );
    expect(mapProviderTestErrorToKey("PROVIDER_ERROR")).toBe(
      "connections.errors.providerError",
    );

    // Unknown/null/empty fall back cleanly to generic localized key (never echoing raw input)
    expect(mapProviderTestErrorToKey(null)).toBe("connections.errors.generic");
    expect(mapProviderTestErrorToKey(undefined)).toBe(
      "connections.errors.generic",
    );
    expect(mapProviderTestErrorToKey("SOME_UNEXPECTED_UPSTREAM_502")).toBe(
      "connections.errors.generic",
    );
    expect(mappedKeys.size).toBeGreaterThanOrEqual(11);
  });

  it("resolves guide avatar pose accurately and never smiles on error", () => {
    expect(resolveGuidePose("idle")).toBe("pointing");
    expect(resolveGuidePose("testing")).toBe("thinking");
    expect(resolveGuidePose("ok")).toBe("happy");
    expect(resolveGuidePose("error")).toBe("calm");
    expect(resolveGuidePose("error")).not.toBe("happy");
  });

  it("suppresses Treso Mode B chat activation whenever activeGuideProvider is non-null", () => {
    expect(shouldActivateTresoChat(false, null)).toBe(false);
    expect(shouldActivateTresoChat(false, undefined)).toBe(false);
    expect(shouldActivateTresoChat(true, null)).toBe(true);
    expect(shouldActivateTresoChat(true, undefined)).toBe(true);

    for (const provider of CONNECTION_GUIDE_PROVIDER_IDS) {
      expect(
        shouldActivateTresoChat(true, provider),
        `Chat must stay suppressed while guide is open for ${provider}`,
      ).toBe(false);
      expect(shouldActivateTresoChat(false, provider)).toBe(false);
    }
  });

  it("keeps Simple mode at the exact 5 personal pillars while surfacing /connections in More, System, Routes, and CommandPalette", () => {
    // Route registry & alias resolution
    expect(ROUTE_META_REGISTRY.connections).toBeDefined();
    expect(ROUTE_META_REGISTRY.connections.path).toBe("/connections");
    expect(ROUTE_META_REGISTRY.connections.aliases).toEqual([
      "/settings/connections",
      "/data-sources",
    ]);
    expect(ROUTE_META_REGISTRY.connections.namespaces).toEqual([
      "wealth",
      "import",
      "ai",
      "core",
    ]);
    expect(ROUTE_META_REGISTRY.connections.requiredModule).toBeUndefined();

    expect(resolveRouteIdFromPath("/connections", true)).toBe("connections");
    expect(resolveRouteIdFromPath("/settings/connections", true)).toBe(
      "connections",
    );
    expect(resolveRouteIdFromPath("/data-sources", true)).toBe("connections");

    // Tryb prosty (Simple mode) keeps EXACT 5 personal pillars
    const simplePersonal = buildNavigationModel({
      navMode: "simple",
      workspaceKind: "personal",
      enabledModules: [
        "budgets",
        "goals",
        "investments_net_worth",
        "household",
      ],
      onboardingCompleted: true,
    });
    expect(simplePersonal.primaryIds).toEqual([
      "dashboard",
      "transactions",
      "budgets",
      "goals",
      "wealth",
    ]);
    expect(simplePersonal.primaryIds).not.toContain("connections");
    const moreGroup = simplePersonal.groups.find((g) => g.key === "more");
    expect(moreGroup).toBeDefined();
    expect(moreGroup!.items.some((i) => i.id === "connections")).toBe(true);

    // Full mode surfaces /connections in System group even with zero optional modules
    const fullMinimal = buildNavigationModel({
      navMode: "full",
      workspaceKind: "personal",
      enabledModules: [],
      onboardingCompleted: true,
    });
    const systemGroup = fullMinimal.groups.find((g) => g.key === "system");
    expect(systemGroup).toBeDefined();
    expect(systemGroup!.items.some((i) => i.id === "connections")).toBe(true);

    // Command Palette surfaces /connections in settings group with multilingual search keywords
    const destinations = buildCommandDestinations({
      enabledModules: [],
      workspaceKind: "personal",
    });
    const connDest = destinations.find((d) => d.routeId === "connections");
    expect(connDest).toBeDefined();
    expect(connDest!.path).toBe("/connections");
    expect(connDest!.group).toBe("settings");
    expect(connDest!.keywords).toEqual(
      expect.arrayContaining(["byok", "coingecko", "twelvedata"]),
    );
  });

  it("enforces zero client storage, strict CSP (no inline styles or card blur), lazy Connections route, Mode B guard in TresoDrawer, and Banks guide trigger", () => {
    const connectionsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Connections.tsx"),
      "utf8",
    );
    const guideSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/ConnectionGuide.tsx"),
      "utf8",
    );
    const drawerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoDrawer.tsx"),
      "utf8",
    );
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );
    const banksSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Banks.tsx"),
      "utf8",
    );

    for (const [label, src] of [
      ["Connections.tsx", connectionsSrc],
      ["ConnectionGuide.tsx", guideSrc],
      ["TresoDrawer.tsx", drawerSrc],
    ] as const) {
      expect(src, `${label} must never touch localStorage`).not.toContain(
        "localStorage",
      );
      expect(src, `${label} must never touch sessionStorage`).not.toContain(
        "sessionStorage",
      );
      expect(src, `${label} must never touch indexedDB`).not.toContain(
        "indexedDB",
      );
      expect(src, `${label} must never use inline style={{`).not.toContain(
        "style={{",
      );
      expect(src, `${label} must never use inline style="`).not.toMatch(
        /\bstyle="/,
      );
      expect(src, `${label} must never add card backdrop-blur`).not.toMatch(
        /backdrop-blur|backdrop-filter/,
      );
    }

    // TresoDrawer wires Mode B suppression and ConnectionGuide cleanly
    expect(drawerSrc).toContain("shouldActivateTresoChat");
    expect(drawerSrc).toContain("activeGuideProvider");
    expect(drawerSrc).toContain("ConnectionGuide");
    expect(drawerSrc).toContain("onCloseGuide");

    // ConnectionGuide provides explicit back button and deterministic 0-AI UX
    expect(guideSrc).toContain("treso-guide-back-btn");
    expect(guideSrc).toContain("CONNECTION_PROVIDER_GUIDES");
    expect(guideSrc).toContain("resolveGuidePose");

    // Connections clears drafts on session/workspace/user changes and uses TechNote
    expect(connectionsSrc).toContain("TechNote");
    expect(connectionsSrc).toContain("subscribeSessionClear");
    expect(connectionsSrc).toContain("/api/v1/valuations/refresh-free");
    expect(connectionsSrc).toContain("/api/v1/market-providers");
    expect(connectionsSrc).toContain("/api/v1/banks/config");

    // main.tsx lazy-loads Connections (zero static import) and wires TresoDrawer guide props
    expect(mainSrc).not.toMatch(
      /^import\s+[^;]*from\s+["']\.\/features\/Connections\.js["'];/m,
    );
    expect(mainSrc).toContain('import("./features/Connections.js")');
    expect(mainSrc).toContain("activeGuideProvider");

    // Banks.tsx exposes the Treso guide trigger
    expect(banksSrc).toContain("onOpenConnectionGuide");
    expect(banksSrc).toContain("banks-treso-guide-btn");
  });

  it("Fix Round 1: prevents stale guide test-state overwrites, keeps card test status in sync, preserves Enable Banking redirectUrl, scrubs secrets on Cancel, and guards all mutations with AbortController + sessionGenRef", () => {
    // 1. Guide test-state isolation across provider switches & late async completions
    expect(
      resolveNextGuideTestState("twelvedata", "coingecko", "ok", "idle"),
    ).toBe("idle");
    expect(
      resolveNextGuideTestState("twelvedata", "coingecko", "error", "idle"),
    ).toBe("idle");
    expect(resolveNextGuideTestState(null, "coingecko", "ok", "idle")).toBe(
      "idle",
    );
    expect(
      resolveNextGuideTestState("coingecko", "coingecko", "ok", "testing"),
    ).toBe("ok");
    expect(
      resolveNextGuideTestState("enable_banking", "enable_banking", "error", "testing"),
    ).toBe("error");

    // 2. Unified provider test message formatting for both notice & card banner
    const unsavedOk = resolveProviderTestMessage("CoinGecko", {
      ok: true,
      latencyMs: 142,
      errorCode: null,
      retryAfterSeconds: null,
      sampleInstrument: "crypto:bitcoin",
      sampleCurrency: "USD",
      samplePriceDecimal: "94250.10",
      testedUnsavedCandidate: true,
    });
    expect(unsavedOk.tone).toBe("success");
    expect(unsavedOk.key).toBe("connections.notices.testOkUnsaved");
    expect(unsavedOk.params).toEqual({
      provider: "CoinGecko",
      latencyMs: 142,
      instrument: "crypto:bitcoin",
      price: "94250.10",
      currency: "USD",
    });

    const savedOk = resolveProviderTestMessage("Twelve Data", {
      ok: true,
      latencyMs: 210,
      errorCode: null,
      retryAfterSeconds: null,
      sampleInstrument: "equity:XNAS:AAPL",
      sampleCurrency: "USD",
      samplePriceDecimal: "225.40",
      testedUnsavedCandidate: false,
    });
    expect(savedOk.tone).toBe("success");
    expect(savedOk.key).toBe("connections.notices.testOk");

    const rateLimited = resolveProviderTestMessage("CoinGecko", {
      ok: false,
      latencyMs: 0,
      errorCode: "RATE_LIMITED",
      retryAfterSeconds: 45,
      sampleInstrument: null,
      sampleCurrency: null,
      samplePriceDecimal: null,
      testedUnsavedCandidate: false,
    });
    expect(rateLimited.tone).toBe("error");
    expect(rateLimited.key).toBe("connections.notices.testRateLimited");
    expect(rateLimited.params).toEqual({ provider: "CoinGecko", seconds: 45 });

    const invalidKey = resolveProviderTestMessage("MetalpriceAPI", {
      ok: false,
      latencyMs: 88,
      errorCode: "INVALID_API_KEY",
      retryAfterSeconds: null,
      sampleInstrument: null,
      sampleCurrency: null,
      samplePriceDecimal: null,
      testedUnsavedCandidate: true,
    });
    expect(invalidKey.tone).toBe("error");
    expect(invalidKey.key).toBe("connections.errors.invalidApiKey");
    expect(RAW_UPPER_SNAKE_RE.test(invalidKey.key)).toBe(false);

    // 3. Enable Banking custom redirectUrl preservation on key rotation
    expect(
      resolveInitialBankRedirectDraft({
        source: "vault",
        callbackUrl: "https://custom.tresorium.example/banks/callback",
      }),
    ).toBe("https://custom.tresorium.example/banks/callback");
    expect(
      resolveInitialBankRedirectDraft({
        source: "none",
        callbackUrl: "https://app.tresorium.example/api/v1/banks/callback",
      }),
    ).toBe("");
    expect(
      resolveInitialBankRedirectDraft({
        source: "env",
        callbackUrl: "https://app.tresorium.example/api/v1/banks/callback",
      }),
    ).toBe("");
    expect(resolveInitialBankRedirectDraft(null)).toBe("");

    expect(
      buildEnableBankingConfigPayload({
        appId: "  app-123  ",
        privateKeyPem: "  -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----  ",
        redirectUrl: "  https://custom.tresorium.example/banks/callback  ",
      }),
    ).toEqual({
      appId: "app-123",
      privateKeyPem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
      redirectUrl: "https://custom.tresorium.example/banks/callback",
    });

    const withoutOverride = buildEnableBankingConfigPayload({
      appId: "app-123",
      privateKeyPem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
      redirectUrl: "   ",
    });
    expect(withoutOverride).toEqual({
      appId: "app-123",
      privateKeyPem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
    });
    expect("redirectUrl" in withoutOverride).toBe(false);

    // 4. Static wiring checks on main.tsx and Connections.tsx
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );
    const connectionsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Connections.tsx"),
      "utf8",
    );

    // Finding 1: main.tsx tracks tresoGuideProviderRef with memoized callback; Connections emits unconditionally
    expect(mainSrc).toContain("tresoGuideProviderRef");
    expect(mainSrc).toContain("handleGuideTestStateChange");
    expect(connectionsSrc).not.toContain("activeGuideProvider === provider");
    expect(connectionsSrc).not.toContain('activeGuideProvider === "enable_banking"');

    // Finding 2: save clears stale testResults[provider]; saved-key probes reload regardless of result.ok; card uses resolveProviderTestMessage
    const saveMarketBlock = connectionsSrc.slice(
      connectionsSrc.indexOf("const handleSaveMarketProvider"),
      connectionsSrc.indexOf("const handleTestMarketProvider"),
    );
    expect(saveMarketBlock).toContain("setTestResults");
    expect(saveMarketBlock).toContain("delete copy[provider]");

    const testMarketBlock = connectionsSrc.slice(
      connectionsSrc.indexOf("const handleTestMarketProvider"),
      connectionsSrc.indexOf("const handleSaveBankConfig"),
    );
    expect(testMarketBlock).toContain("testedUnsavedCandidate");
    expect(testMarketBlock).toContain("if (!testedUnsavedCandidate)");
    expect(testMarketBlock).toContain("await loadAll()");
    expect(connectionsSrc).toContain("resolveProviderTestMessage");

    // Finding 3: Enable Banking redirectUrl input, Cancel secret scrub, queryClient.invalidateQueries, AbortController + sessionGenRef across all handlers
    expect(connectionsSrc).toContain("connection-enable-redirect-input");
    expect(connectionsSrc).toContain("banks.config.redirectOverrideLabel");
    expect(connectionsSrc).toContain("buildEnableBankingConfigPayload");
    expect(connectionsSrc).toContain("closeEnableBankingEditor");
    expect(connectionsSrc).toContain("scrubEnableBankingDrafts");
    expect(connectionsSrc).toContain("sessionGenRef");
    expect(connectionsSrc).toContain("testControllerRef");
    expect(connectionsSrc).toContain("freeRefreshControllerRef");

    const saveBankBlock = connectionsSrc.slice(
      connectionsSrc.indexOf("const handleSaveBankConfig"),
      connectionsSrc.indexOf("const handleConfirmDelete"),
    );
    expect(saveBankBlock).toContain("queryClient.invalidateQueries()");
    expect(saveBankBlock).toContain("controller.signal");
    expect(saveBankBlock).toContain("sessionGenRef.current");

    const deleteBlock = connectionsSrc.slice(
      connectionsSrc.indexOf("const handleConfirmDelete"),
      connectionsSrc.indexOf('if (loadState === "loading")'),
    );
    expect(deleteBlock).toContain("controller.signal");
    expect(deleteBlock).toContain("sessionGenRef.current");

    const refreshFreeBlock = connectionsSrc.slice(
      connectionsSrc.indexOf("const handleRefreshFreeSources"),
      connectionsSrc.indexOf("const handleSaveMarketProvider"),
    );
    expect(refreshFreeBlock).toContain("controller.signal");
    expect(refreshFreeBlock).toContain("sessionGenRef.current");
  });
});

function makeValuationItem(
  overrides: Partial<ValuationItemViewDto> = {},
): ValuationItemViewDto {
  return {
    itemKey: "private:equity:XNAS:AAPL:USD",
    visibility: "private",
    kind: "equity",
    instrument: "equity:XNAS:AAPL",
    displayName: "Apple Inc.",
    symbol: "AAPL",
    mic: "XNAS",
    missingMic: false,
    currency: "USD",
    baseCurrency: "PLN",
    unit: "unit",
    openQtyDecimal: "10",
    latestPriceDecimal: "200.00",
    latestPriceDay: "2026-06-10",
    latestSource: "twelvedata",
    daysSinceUpdate: 5,
    stale: false,
    autoAvailable: true,
    ...overrides,
  };
}

describe("Task 5: Batch Manual Valuations Model, Scope-Keyed Crypto/Metals & Route Wiring", () => {
  it("parses locale decimal inputs losslessly without floats and rejects zero, negative, or malformed strings", () => {
    expect(parseValuationDecimalInput("412,50")).toEqual({
      ok: true,
      normalized: "412.50",
    });
    expect(parseValuationDecimalInput("1 234,56")).toEqual({
      ok: true,
      normalized: "1234.56",
    });
    expect(parseValuationDecimalInput("1\u00A0234,56")).toEqual({
      ok: true,
      normalized: "1234.56",
    });
    expect(parseValuationDecimalInput("1\u202F234,56")).toEqual({
      ok: true,
      normalized: "1234.56",
    });
    expect(parseValuationDecimalInput("412.50")).toEqual({
      ok: true,
      normalized: "412.50",
    });
    expect(parseValuationDecimalInput("0.00001234")).toEqual({
      ok: true,
      normalized: "0.00001234",
    });
    expect(parseValuationDecimalInput("00412,50")).toEqual({
      ok: true,
      normalized: "412.50",
    });

    expect(parseValuationDecimalInput("")).toEqual({
      ok: false,
      reason: "empty",
    });
    expect(parseValuationDecimalInput("   \u00A0 ")).toEqual({
      ok: false,
      reason: "empty",
    });

    expect(parseValuationDecimalInput("0")).toEqual({
      ok: false,
      reason: "non_positive",
    });
    expect(parseValuationDecimalInput("0,00")).toEqual({
      ok: false,
      reason: "non_positive",
    });
    expect(parseValuationDecimalInput("-5")).toEqual({
      ok: false,
      reason: "non_positive",
    });
    expect(parseValuationDecimalInput("-5,25")).toEqual({
      ok: false,
      reason: "non_positive",
    });

    expect(parseValuationDecimalInput("abc")).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(parseValuationDecimalInput("12,3,4")).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(parseValuationDecimalInput("12.3.4")).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(parseValuationDecimalInput("1,234.56")).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(parseValuationDecimalInput("12.")).toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("detects >50% price outliers with exact rational math and clears outlier confirmation whenever draft changes", () => {
    const huge = detectPriceOutlier("412.50", "41250");
    expect(huge.isOutlier).toBe(true);
    expect(huge.percentDiff).toBe(9900);

    const normal = detectPriceOutlier("412.50", "430.00");
    expect(normal.isOutlier).toBe(false);
    expect(normal.percentDiff).not.toBeNull();
    expect(Math.abs(normal.percentDiff!)).toBeLessThan(50);

    // Boundary: exact +50% is NOT >50%, while +50.002% IS >50%
    expect(detectPriceOutlier("412.50", "618.75").isOutlier).toBe(false);
    expect(detectPriceOutlier("412.50", "618.76").isOutlier).toBe(true);

    // Downward >50% drop
    const drop = detectPriceOutlier("412.50", "100.00");
    expect(drop.isOutlier).toBe(true);
    expect(drop.percentDiff!).toBeLessThan(-50);

    // No previous quote -> never an outlier
    expect(detectPriceOutlier(null, "41250")).toEqual({
      isOutlier: false,
      percentDiff: null,
    });

    // Changing an already-confirmed outlier draft from "41250" to "42000" MUST immediately clear confirmation
    const key = "private:equity:XNAS:AAPL:USD";
    const initialDrafts = { [key]: "41250" };
    const initialConfirmed = { [key]: "41250" };
    const updated = updateValuationDraft(
      initialDrafts,
      initialConfirmed,
      key,
      "42000",
    );
    expect(updated.drafts[key]).toBe("42000");
    expect(updated.confirmedOutliers[key]).toBeUndefined();

    // Even if a stale confirmed value ("41250") lingers when draft is "42000", payload builder still blocks!
    const item = makeValuationItem({
      itemKey: key,
      latestPriceDecimal: "412.50",
    });
    const staleConfirmedResult = buildBatchValuationPayload(
      [item],
      { [key]: "42000" },
      { [key]: "41250" },
      "2026-06-15",
      "2026-06-15",
    );
    expect(staleConfirmedResult.ok).toBe(false);
    if (!staleConfirmedResult.ok) {
      expect(staleConfirmedResult.reason).toBe("unconfirmed_outliers");
      expect(staleConfirmedResult.unconfirmedOutlierKeys).toEqual([key]);
    }
  });

  it("validates future dates, malformed nonblank drafts, duplicates, outlier confirmation, blank omission, and private vs shared scope separation", () => {
    const privateAapl = makeValuationItem({
      itemKey: "private:equity:XNAS:AAPL:USD",
      visibility: "private",
      latestPriceDecimal: "200.00",
    });
    const sharedAapl = makeValuationItem({
      itemKey: "shared:equity:XNAS:AAPL:USD",
      visibility: "shared",
      latestPriceDecimal: "210.00",
    });
    const goldPl = makeValuationItem({
      itemKey: "shared:goldPL:XAU:PLN",
      visibility: "shared",
      kind: "metal",
      instrument: "goldPL:XAU",
      displayName: "Gold (NBP PLN/g)",
      symbol: "XAU",
      mic: "",
      currency: "PLN",
      unit: "gram",
      latestPriceDecimal: "350.00",
    });

    // 1. Future valuationDay rejected
    const futureRes = buildBatchValuationPayload(
      [privateAapl],
      { [privateAapl.itemKey]: "215,00" },
      {},
      "2026-06-16",
      "2026-06-15",
    );
    expect(futureRes.ok).toBe(false);
    if (!futureRes.ok) {
      expect(futureRes.reason).toBe("future_date");
    }

    // 2. Malformed nonblank draft rejected (NEVER silently dropped even when another row is valid!)
    const malformedRes = buildBatchValuationPayload(
      [privateAapl, sharedAapl],
      {
        [privateAapl.itemKey]: "215,50",
        [sharedAapl.itemKey]: "abc",
      },
      {},
      "2026-06-15",
      "2026-06-15",
    );
    expect(malformedRes.ok).toBe(false);
    if (!malformedRes.ok) {
      expect(malformedRes.reason).toBe("invalid_rows");
      expect(malformedRes.rowErrors[sharedAapl.itemKey]).toBe("invalid");
    }

    // 3. Duplicate canonical (visibility, instrument, mic, currency) entries rejected
    const dupItem = makeValuationItem({
      itemKey: "private:equity:XNAS:AAPL:USD:dup",
      visibility: "private",
      instrument: "equity:XNAS:AAPL",
      mic: "XNAS",
      currency: "USD",
    });
    const dupRes = buildBatchValuationPayload(
      [privateAapl, dupItem],
      {
        [privateAapl.itemKey]: "215.00",
        [dupItem.itemKey]: "220.00",
      },
      {},
      "2026-06-15",
      "2026-06-15",
    );
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) {
      expect(dupRes.reason).toBe("duplicate_entries");
      expect(dupRes.duplicateKeys.length).toBeGreaterThan(0);
    }

    // 4. Distinct private vs shared rows for same ticker preserved, blank rows omitted, goldPL empty mic accepted
    const validRes = buildBatchValuationPayload(
      [privateAapl, sharedAapl, goldPl],
      {
        [privateAapl.itemKey]: "205,50",
        [sharedAapl.itemKey]: "250,00",
        [goldPl.itemKey]: "   ",
      },
      {},
      "2026-06-15",
      "2026-06-15",
    );
    expect(validRes.ok).toBe(true);
    if (validRes.ok) {
      expect(validRes.payload).toEqual({
        valuationDay: "2026-06-15",
        entries: [
          {
            visibility: "private",
            kind: "equity",
            instrument: "equity:XNAS:AAPL",
            mic: "XNAS",
            currency: "USD",
            priceDecimal: "205.50",
          },
          {
            visibility: "shared",
            kind: "equity",
            instrument: "equity:XNAS:AAPL",
            mic: "XNAS",
            currency: "USD",
            priceDecimal: "250.00",
          },
        ],
      });
    }

    // 5. goldPL:XAU omits empty mic cleanly when entered
    const goldRes = buildBatchValuationPayload(
      [goldPl],
      { [goldPl.itemKey]: "362,40" },
      {},
      "2026-06-15",
      "2026-06-15",
    );
    expect(goldRes.ok).toBe(true);
    if (goldRes.ok) {
      expect(goldRes.payload.entries[0]).toEqual({
        visibility: "shared",
        kind: "metal",
        instrument: "goldPL:XAU",
        currency: "PLN",
        priceDecimal: "362.40",
      });
      expect("mic" in goldRes.payload.entries[0]!).toBe(false);
    }

    // 6. Outlier blocks until confirmed, then passes once confirmed for current normalized value
    const blockedOutlier = buildBatchValuationPayload(
      [privateAapl],
      { [privateAapl.itemKey]: "500,00" },
      {},
      "2026-06-15",
      "2026-06-15",
    );
    expect(blockedOutlier.ok).toBe(false);
    if (!blockedOutlier.ok) {
      expect(blockedOutlier.reason).toBe("unconfirmed_outliers");
      expect(blockedOutlier.unconfirmedOutlierKeys).toEqual([privateAapl.itemKey]);
    }

    const confirmedOutlier = buildBatchValuationPayload(
      [privateAapl],
      { [privateAapl.itemKey]: "500,00" },
      { [privateAapl.itemKey]: "500.00" },
      "2026-06-15",
      "2026-06-15",
    );
    expect(confirmedOutlier.ok).toBe(true);

    // 7. Error key mapping produces zero raw uppercase codes
    for (const code of [
      "FUTURE_VALUATION_DAY",
      "DUPLICATE_VALUATION_ENTRY",
      "INVALID_PRICE_DECIMAL",
      "INVALID_BATCH_SIZE",
      "INSTRUMENT_NOT_HELD",
      "MISSING_MIC",
      "FORBIDDEN",
      "TOO_MANY_REQUESTS",
      "UNKNOWN_CODE_999",
    ]) {
      const key = mapValuationErrorToKey(code);
      expect(key).toMatch(/^valuations\.errors\.[a-z][a-zA-Z0-9]+$/);
      expect(RAW_UPPER_SNAKE_RE.test(key)).toBe(false);
    }
  });

  it("Review Focus #2: preserves distinct private vs shared price cards in Crypto and scope-keyed series selection in Metals", () => {
    expect(
      cryptoPriceSeriesKey({ visibility: "private", coingeckoId: "bitcoin" }),
    ).toBe("private:bitcoin");
    expect(
      cryptoPriceSeriesKey({ visibility: "shared", coingeckoId: "bitcoin" }),
    ).toBe("shared:bitcoin");
    expect(
      cryptoPriceSeriesKey({ visibility: "private", coingeckoId: "bitcoin" }),
    ).not.toBe(
      cryptoPriceSeriesKey({ visibility: "shared", coingeckoId: "bitcoin" }),
    );

    const mockSeries = [
      { metalCode: "XAU" as const, visibility: "private" as const, spotPerDisplayUnitDecimal: "410.00" },
      { metalCode: "XAU" as const, visibility: "shared" as const, spotPerDisplayUnitDecimal: "390.00" },
      { metalCode: "XAG" as const, visibility: "shared" as const, spotPerDisplayUnitDecimal: "4.50" },
    ];
    const xauPrivate = selectActiveMetalSeries(mockSeries, "XAU", "private");
    expect(xauPrivate.matchingScopes).toEqual(["private", "shared"]);
    expect(xauPrivate.activeSeries?.visibility).toBe("private");
    expect(xauPrivate.activeSeries?.spotPerDisplayUnitDecimal).toBe("410.00");

    const xauShared = selectActiveMetalSeries(mockSeries, "XAU", "shared");
    expect(xauShared.activeSeries?.visibility).toBe("shared");
    expect(xauShared.activeSeries?.spotPerDisplayUnitDecimal).toBe("390.00");

    const xagFallback = selectActiveMetalSeries(mockSeries, "XAG", "private");
    expect(xagFallback.matchingScopes).toEqual(["shared"]);
    expect(xagFallback.activeSeries?.visibility).toBe("shared");
  });

  it("registers lazy /valuations route, Cmd+K destination, query cache invalidation prefixes, CSP/zero-storage hygiene, and contextual links", () => {
    // Route registry & alias resolution
    expect(ROUTE_META_REGISTRY.valuations).toBeDefined();
    expect(ROUTE_META_REGISTRY.valuations.path).toBe("/valuations");
    expect(ROUTE_META_REGISTRY.valuations.aliases).toEqual([
      "/wealth/valuations",
    ]);
    expect(ROUTE_META_REGISTRY.valuations.namespaces).toEqual([
      "wealth",
      "portfolio",
      "core",
    ]);
    expect(resolveRouteIdFromPath("/valuations", true)).toBe("valuations");
    expect(resolveRouteIdFromPath("/wealth/valuations", true)).toBe(
      "valuations",
    );

    // Simple mode STILL keeps exact 5 personal pillars
    const simplePersonal = buildNavigationModel({
      navMode: "simple",
      workspaceKind: "personal",
      enabledModules: [
        "budgets",
        "goals",
        "investments_net_worth",
        "household",
      ],
      onboardingCompleted: true,
    });
    expect(simplePersonal.primaryIds).toEqual([
      "dashboard",
      "transactions",
      "budgets",
      "goals",
      "wealth",
    ]);

    // Command palette includes /valuations
    const destinations = buildCommandDestinations({
      enabledModules: [],
      workspaceKind: "personal",
    });
    const valDest = destinations.find((d) => d.routeId === "valuations");
    expect(valDest).toBeDefined();
    expect(valDest!.path).toBe("/valuations");

    // Cache invalidation predicate covers all required financial domains
    for (const resource of [
      "wealth-hub-accounts",
      "wealth-hub-networth",
      "net-worth-history",
      "portfolio-overview",
      "crypto-overview",
      "metals-overview",
      "valuations-items",
    ]) {
      expect(
        shouldInvalidateValuationQueryKey([
          "financial",
          "u1",
          "w1",
          "all",
          resource,
        ]),
        `Expected ${resource} to be invalidated`,
      ).toBe(true);
    }
    expect(
      shouldInvalidateValuationQueryKey(["financial", "u1", "w1", "all", "budgets-list"]),
    ).toBe(false);

    // Static hygiene & wiring checks
    const valuationsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Valuations.tsx"),
      "utf8",
    );
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );
    const cryptoSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Crypto.tsx"),
      "utf8",
    );
    const metalsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Metals.tsx"),
      "utf8",
    );
    const wealthHubSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/WealthHub.tsx"),
      "utf8",
    );
    const portfolioSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Portfolio.tsx"),
      "utf8",
    );

    expect(valuationsSrc).not.toContain("localStorage");
    expect(valuationsSrc).not.toContain("sessionStorage");
    expect(valuationsSrc).not.toContain("indexedDB");
    expect(valuationsSrc).not.toContain("style={{");
    expect(valuationsSrc).not.toMatch(/\bstyle="/);
    expect(valuationsSrc).not.toMatch(/backdrop-blur|backdrop-filter/);
    expect(valuationsSrc).toContain("TresoAvatar");
    expect(valuationsSrc).toContain("subscribeSessionClear");
    expect(valuationsSrc).toContain("/api/v1/valuations/items");
    expect(valuationsSrc).toContain("/api/v1/valuations/batch");
    expect(valuationsSrc).toContain("/api/v1/valuations/refresh-free");
    expect(valuationsSrc).toContain("/api/v1/valuations/refresh-byok");

    // Lazy-loaded in main.tsx (zero static import)
    expect(mainSrc).not.toMatch(
      /^import\s+[^;]*from\s+["']\.\/features\/Valuations\.js["'];/m,
    );
    expect(mainSrc).toContain('import("./features/Valuations.js")');

    // Review Focus #2 wiring in Crypto & Metals
    expect(cryptoSrc).toContain("cryptoPriceSeriesKey");
    expect(cryptoSrc).toContain("/valuations");
    expect(metalsSrc).toContain("selectActiveMetalSeries");
    expect(metalsSrc).toContain("metals-series-scope-selector");
    expect(metalsSrc).toContain("/valuations");
    expect(wealthHubSrc).toContain("/valuations");
    expect(portfolioSrc).toContain("/valuations");
  });

  it("resets all in-flight mutation busy flags inside Valuations.tsx scrubEphemeralState() so offline/pagehide/session scrubs cannot lock buttons", () => {
    const valuationsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Valuations.tsx"),
      "utf8",
    );

    const scrubMatch = valuationsSrc.match(
      /const\s+scrubEphemeralState\s*=\s*React\.useCallback\(\(\)\s*=>\s*\{([\s\S]*?)\},\s*\[\]\);/,
    );
    expect(
      scrubMatch,
      "Expected scrubEphemeralState useCallback in Valuations.tsx",
    ).not.toBeNull();
    const scrubBody = scrubMatch![1]!;

    expect(scrubBody).toContain("setSavingBatch(false)");
    expect(scrubBody).toContain("setRefreshingFree(false)");
    expect(scrubBody).toContain("setRefreshingByok(false)");
    expect(scrubBody).toContain("setImportingCsv(false)");

    // Ensure both transition paths invoke scrubEphemeralState() alongside abortActiveMutations()
    expect(valuationsSrc).toMatch(
      /abortActiveMutations\(\);\s*scrubEphemeralState\(\);/,
    );
  });

  it("Final Fix Wave regressions: localized metal names, error-state free refresh banners, non-contradictory FX pending copy, exhaustive save-bar validation hints, Connections abort/editor-scrub hygiene, and mobile drawer corner clipping", () => {
    // 1. Finding #2: Localized metal display names (never raw English "Gold (NBP PLN/g)" or raw ISO metal codes)
    expect(
      resolveValuationItemDisplayNameKey({
        kind: "metal",
        instrument: "goldPL:XAU",
        symbol: "XAU",
      }),
    ).toBe("connections.free.goldTitle");
    for (const code of ["XAU", "XAG", "XPT", "XPD"] as const) {
      expect(
        resolveValuationItemDisplayNameKey({
          kind: "metal",
          instrument: `metal:${code}`,
          symbol: code,
        }),
      ).toBe(`metals.metalNames.${code}`);
    }
    expect(
      resolveValuationItemDisplayNameKey({
        kind: "equity",
        instrument: "equity:XNAS:AAPL",
        symbol: "AAPL",
      }),
    ).toBeNull();
    expect(
      resolveValuationItemDisplayNameKey({
        kind: "crypto",
        instrument: "crypto:bitcoin",
        symbol: "BTC",
      }),
    ).toBeNull();

    const plWealth = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/locales/pl/wealth.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const lookupKey = (dict: Record<string, unknown>, key: string): string => {
      const val = key
        .split(".")
        .reduce<unknown>(
          (acc, seg) =>
            acc && typeof acc === "object"
              ? (acc as Record<string, unknown>)[seg]
              : undefined,
          dict,
        );
      if (typeof val !== "string") throw new Error(`Missing key ${key}`);
      return val;
    };

    const goldLocalized = resolveValuationItemDisplayName(
      makeValuationItem({
        kind: "metal",
        instrument: "goldPL:XAU",
        symbol: "XAU",
        displayName: "Gold (NBP PLN/g)",
      }),
      (k) => lookupKey(plWealth, k),
    );
    expect(goldLocalized).toBe("Cena złota NBP (PLN/g)");
    expect(goldLocalized).not.toContain("Gold");

    const silverLocalized = resolveValuationItemDisplayName(
      makeValuationItem({
        kind: "metal",
        instrument: "metal:XAG",
        symbol: "XAG",
        displayName: "XAG",
      }),
      (k) => lookupKey(plWealth, k),
    );
    expect(silverLocalized).toBe("Srebro (XAG)");

    const equityPassthrough = resolveValuationItemDisplayName(
      makeValuationItem({ displayName: "Apple Inc." }),
      (k) => lookupKey(plWealth, k),
    );
    expect(equityPassthrough).toBe("Apple Inc.");

    // 2. Finding #5: Exhaustive save-bar error hint resolver across all blocking reasons
    const expectedSaveBarMappings = [
      ["unconfirmed_outliers", "valuations.errors.confirmOutliersFirst", "warn"],
      ["invalid_rows", "valuations.errors.invalidRows", "danger"],
      ["future_date", "valuations.errors.futureDate", "danger"],
      ["invalid_date", "valuations.errors.invalidDate", "danger"],
      ["duplicate_entries", "valuations.errors.duplicateEntries", "danger"],
      ["too_many_entries", "valuations.errors.invalidBatchSize", "danger"],
    ] as const;
    for (const [reason, expectedKey, expectedTone] of expectedSaveBarMappings) {
      const resolved = resolveBatchValidationErrorKey(reason);
      expect(resolved).toEqual({ key: expectedKey, tone: expectedTone });
      expect(lookupKey(plWealth, resolved.key).length).toBeGreaterThan(0);
    }

    // 3. Static checks across Valuations.tsx, Connections.tsx, and tokens.css
    const valuationsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Valuations.tsx"),
      "utf8",
    );
    const connectionsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Connections.tsx"),
      "utf8",
    );
    const tokensCss = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/tokens.css"),
      "utf8",
    );

    // Finding #2: Valuations.tsx uses resolveValuationItemDisplayName and never raw item.displayName
    expect(valuationsSrc).toContain("resolveValuationItemDisplayName(item, t)");
    expect(valuationsSrc).not.toContain("item.displayName");

    // Finding #3: Both screens handle overallStatus === "error" with generic error copy (not refreshedPartial)
    const valRefreshBlock = valuationsSrc.slice(
      valuationsSrc.indexOf("const handleRefreshFree"),
      valuationsSrc.indexOf("const handleRefreshByok"),
    );
    expect(valRefreshBlock).toContain('body.overallStatus === "partial"');
    expect(valRefreshBlock).toContain('t("valuations.errors.generic")');

    const connRefreshBlock = connectionsSrc.slice(
      connectionsSrc.indexOf("const handleRefreshFreeSources"),
      connectionsSrc.indexOf("const handleSaveMarketProvider"),
    );
    expect(connRefreshBlock).toContain('data.overallStatus === "partial"');
    expect(connRefreshBlock).toContain('t("connections.errors.generic")');

    // Finding #4: Both screens show fxCurrencies when !fxLatestDay && fxForeignCurrencies.length > 0
    expect(valuationsSrc).toContain("freeSummary.fxForeignCurrencies.length > 0");
    expect(valuationsSrc).toContain('t("connections.free.fxCurrencies"');
    expect(connectionsSrc).toContain("freeSummary?.fxLatestDay &&");

    // Finding #5: Bottom save bar uses resolveBatchValidationErrorKey for all non-"no_entries" errors
    expect(valuationsSrc).toContain('batchValidation.reason !== "no_entries"');
    expect(valuationsSrc).toContain("resolveBatchValidationErrorKey");

    // Finding #8: Save & Delete abort testControllerRef; selectExpandedEditor scrubs Enable Banking & market drafts; Cancel & non-200 test errors clear testResults
    const saveMarketBlock = connectionsSrc.slice(
      connectionsSrc.indexOf("const handleSaveMarketProvider"),
      connectionsSrc.indexOf("const handleTestMarketProvider"),
    );
    expect(saveMarketBlock).toContain("testControllerRef.current?.abort()");

    const deleteBlock = connectionsSrc.slice(
      connectionsSrc.indexOf("const handleConfirmDelete"),
      connectionsSrc.indexOf('if (loadState === "loading")'),
    );
    expect(deleteBlock).toContain("testControllerRef.current?.abort()");

    const testBlock = connectionsSrc.slice(
      connectionsSrc.indexOf("const handleTestMarketProvider"),
      connectionsSrc.indexOf("const handleSaveBankConfig"),
    );
    expect(testBlock).toContain("clearMarketTestResult(provider)");

    expect(connectionsSrc).toContain("const selectExpandedEditor");
    expect(connectionsSrc).toContain("clearMarketKeyDraft(prev)");
    expect(connectionsSrc).not.toContain("setExpandedEditor(provider)");
    expect(connectionsSrc).not.toContain("setExpandedEditor(focusedProvider)");

    // Finding #10: .tr-treso-drawer has overflow: hidden to preserve mobile sheet rounded top corners
    const drawerCssBlock = tokensCss.slice(
      tokensCss.indexOf(".tr-treso-drawer {"),
      tokensCss.indexOf("@media (max-width: 767px)", tokensCss.indexOf(".tr-treso-drawer {")),
    );
    expect(drawerCssBlock).toContain("overflow: hidden;");
  });
});
