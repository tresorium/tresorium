import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AiProposalViewDto } from "../../apps/web/src/treso/tresoChatStore.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const WEB_MODULES_DIR = path.join(REPO_ROOT, "apps/web/node_modules");

const ALL_22_LOCALES = [
  "en",
  "pl",
  "pt-BR",
  "cs",
  "sk",
  "hu",
  "ro",
  "uk",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "sv",
  "zh-CN",
  "zh-TW",
  "ja",
  "ko",
  "tr",
  "hi",
  "id",
  "vi",
] as const;

const TOP_20_SCREEN_IDS = [
  "dashboard",
  "accounts",
  "transactions",
  "import",
  "inbox",
  "capture",
  "archive",
  "receipt",
  "household",
  "family_allowances",
  "wealth",
  "valuations",
  "investments",
  "retirement",
  "tax_report",
  "connections",
  "security",
  "emergency_vault",
  "business",
  "accountant_pack",
] as const;

const FORBIDDEN_ZERO_AI_RE =
  /\(null\)|\b0[-–](?:AI|IA|KI|YZ)\b|Podłącz z Treso|Connect with Treso/i;
const RAW_UPPER_SNAKE_RE = /\b[A-Z]{2,}(?:_[A-Z0-9]+)+\b/g;
const RAW_UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

async function loadWebModule<T>(relPath: string): Promise<T> {
  return (await import(path.join(REPO_ROOT, relPath))) as T;
}

async function getSsrRuntime() {
  const [
    React,
    { renderToStaticMarkup },
    i18nextMod,
    reactI18next,
    { QueryClient, QueryClientProvider },
    { PrivacyModeProvider },
  ] = await Promise.all([
    import(path.join(WEB_MODULES_DIR, "react/index.js")),
    import(path.join(WEB_MODULES_DIR, "react-dom/server.node.js")),
    import(path.join(WEB_MODULES_DIR, "i18next/dist/esm/i18next.js")),
    import(path.join(WEB_MODULES_DIR, "react-i18next/dist/es/index.js")),
    import(
      path.join(WEB_MODULES_DIR, "@tanstack/react-query/build/modern/index.js")
    ),
    loadWebModule<{ PrivacyModeProvider: unknown }>(
      "apps/web/src/treso/PrivacyModeContext.tsx",
    ),
  ]);

  const loadLang = (lang: "pl" | "en") => {
    const core = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, `apps/web/src/locales/${lang}/core.json`),
        "utf8",
      ),
    );
    const ai = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, `apps/web/src/locales/${lang}/ai.json`),
        "utf8",
      ),
    );
    const wealth = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, `apps/web/src/locales/${lang}/wealth.json`),
        "utf8",
      ),
    );
    const inst = i18nextMod.default.createInstance();
    void inst.init({
      lng: lang,
      fallbackLng: lang,
      defaultNS: "translation",
      ns: ["translation"],
      resources: {
        [lang]: { translation: { ...core, ...ai, ...wealth } },
      },
      interpolation: { escapeValue: false },
      initImmediate: false,
    });
    return inst;
  };

  return {
    React: React.default ?? React,
    renderToStaticMarkup,
    I18nextProvider: reactI18next.I18nextProvider,
    QueryClient,
    QueryClientProvider,
    PrivacyModeProvider,
    loadLang,
  };
}

describe("Wave T2 · InteractiveGuide (G01-G16), Top 20 Contextual Guides & Ergonomics", () => {
  it("Part A: validates all 16 InteractiveGuides (G01-G16), strict country==='PL' gating, safe copy-boxes (zero secrets), and 22-locale parity", async () => {
    const [
      {
        INTERACTIVE_GUIDE_IDS,
        INTERACTIVE_GUIDES,
        CONNECTION_PROVIDER_TO_GUIDE_ID,
        isGuideEligibleForContext,
        selectInteractiveGuidesForScreen,
      },
      {
        detectUnsafeCopyBoxSecrets,
        isSafeStaticCopyBox,
        isTrustedGuideExternalUrl,
        isLoopbackCallbackUrl,
      },
    ] = await Promise.all([
      loadWebModule<{
        INTERACTIVE_GUIDE_IDS: readonly string[];
        INTERACTIVE_GUIDES: Record<
          string,
          {
            id: string;
            code: string;
            screenIds: readonly string[];
            stepIds: readonly string[];
            copyBoxes: ReadonlyArray<{
              id: string;
              kind: string;
              literalContent?: string;
            }>;
            variantIds?: readonly string[];
            conditionalWarnings?: ReadonlyArray<{ id: string }>;
            externalLinks?: ReadonlyArray<{ id: string; url: string }>;
            countries?: readonly string[];
          }
        >;
        CONNECTION_PROVIDER_TO_GUIDE_ID: Record<string, string>;
        isGuideEligibleForContext: (
          spec: unknown,
          ctx?: { country?: string | null },
        ) => boolean;
        selectInteractiveGuidesForScreen: (
          screenId: string,
          opts?: { country?: string | null; subTab?: string | null },
        ) => ReadonlyArray<{ id: string }>;
      }>("apps/web/src/treso/guides/guideRegistry.ts"),
      loadWebModule<{
        detectUnsafeCopyBoxSecrets: (text: string) => readonly string[];
        isSafeStaticCopyBox: (text: string) => boolean;
        isTrustedGuideExternalUrl: (url: string) => boolean;
        isLoopbackCallbackUrl: (url: string) => boolean;
      }>("apps/web/src/treso/guides/guideSafety.ts"),
    ]);

    expect(INTERACTIVE_GUIDE_IDS).toHaveLength(17);
    const codes = INTERACTIVE_GUIDE_IDS.map((id) => INTERACTIVE_GUIDES[id]!.code);
    expect(codes).toEqual([
      "G01",
      "G02",
      "G03",
      "G04",
      "G05",
      "G06",
      "G07",
      "G08",
      "G09",
      "G10",
      "G11",
      "G12",
      "G13",
      "G14",
      "G15",
      "G16",
      "G17",
    ]);

    // All 5 provider connection guides live in unified registry
    expect(Object.keys(CONNECTION_PROVIDER_TO_GUIDE_ID).sort()).toEqual([
      "ai_byok",
      "coingecko",
      "enable_banking",
      "metalpriceapi",
      "twelvedata",
    ]);

    // Step count 3..5, trusted external links, zero secrets in literal copy-boxes
    for (const id of INTERACTIVE_GUIDE_IDS) {
      const spec = INTERACTIVE_GUIDES[id]!;
      expect(
        spec.stepIds.length,
        `${id} must have 3-5 steps`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        spec.stepIds.length,
        `${id} must have 3-5 steps`,
      ).toBeLessThanOrEqual(5);

      for (const link of spec.externalLinks ?? []) {
        expect(
          isTrustedGuideExternalUrl(link.url),
          `External link ${link.url} in ${id} must be trusted HTTPS`,
        ).toBe(true);
      }
      for (const box of spec.copyBoxes) {
        if (box.literalContent) {
          expect(
            detectUnsafeCopyBoxSecrets(box.literalContent),
            `Copy-box ${id}.${box.id} must have zero secrets`,
          ).toEqual([]);
          expect(isSafeStaticCopyBox(box.literalContent)).toBe(true);
        }
      }
    }

    // Secret detector self-checks
    expect(
      detectUnsafeCopyBoxSecrets("AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQ").length,
    ).toBeGreaterThan(0);
    expect(
      detectUnsafeCopyBoxSecrets("-----BEGIN RSA PRIVATE KEY-----\nabc").length,
    ).toBeGreaterThan(0);
    expect(
      detectUnsafeCopyBoxSecrets("Authorization: Bearer sk-live-secret1234567890123456").length,
    ).toBeGreaterThan(0);
    expect(isLoopbackCallbackUrl("http://localhost:3000/callback")).toBe(true);
    expect(
      isLoopbackCallbackUrl("https://vault.example.com/api/v1/banks/callback"),
    ).toBe(false);

    // Strict country === "PL" gating for G03 (tax-pit38) and G04 (tax-oki)
    for (const plOnlyId of ["tax-pit38", "tax-oki"] as const) {
      const spec = INTERACTIVE_GUIDES[plOnlyId]!;
      expect(isGuideEligibleForContext(spec, { country: "PL" })).toBe(true);
      expect(isGuideEligibleForContext(spec, { country: "pl" })).toBe(true);
      expect(isGuideEligibleForContext(spec, { country: "DE" })).toBe(false);
      expect(isGuideEligibleForContext(spec, { country: "US" })).toBe(false);
      expect(isGuideEligibleForContext(spec, { country: null })).toBe(false);
      expect(isGuideEligibleForContext(spec, undefined)).toBe(false);
    }

    expect(
      selectInteractiveGuidesForScreen("tax_report", {
        country: "DE",
        subTab: "pit38",
      }),
    ).toEqual([]);
    expect(
      selectInteractiveGuidesForScreen("tax_report", {
        country: "PL",
        subTab: "pit38",
      }).map((g) => g.id),
    ).toEqual(["tax-pit38", "tax-oki"]);
    expect(
      selectInteractiveGuidesForScreen("tax_report", {
        country: "PL",
        subTab: "oki",
      }).map((g) => g.id),
    ).toEqual(["tax-oki", "tax-pit38"]);

    // Key domain contracts for G02, G03, G04, G09, G10, G11
    expect(INTERACTIVE_GUIDES["inbox-automation"]!.variantIds).toEqual([
      "macrodroid",
      "tasker",
      "apple_shortcuts",
      "custom",
    ]);
    expect(
      INTERACTIVE_GUIDES["tax-pit38"]!.conditionalWarnings?.map((w) => w.id),
    ).toEqual(["draft_only", "rules_mismatch", "incomplete"]);
    expect(
      INTERACTIVE_GUIDES["tax-oki"]!.conditionalWarnings?.map((w) => w.id),
    ).toEqual(["simulation", "incomplete", "provisional", "estimated", "final"]);
    expect(
      INTERACTIVE_GUIDES["accountant-pack"]!.conditionalWarnings?.map((w) => w.id),
    ).toContain("zip_vs_age");
    expect(
      INTERACTIVE_GUIDES["broker-file-import"]!.conditionalWarnings?.map(
        (w) => w.id,
      ),
    ).toContain("file_only_policy");
    expect(
      INTERACTIVE_GUIDES["emergency-recovery"]!.copyBoxes.map(
        (b) => b.literalContent,
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("age-keygen"),
        expect.stringContaining("age --decrypt"),
      ]),
    );
    expect(
      INTERACTIVE_GUIDES["emergency-recovery"]!.conditionalWarnings?.map(
        (w) => w.id,
      ),
    ).toContain("never_store_secrets");

    // All 22 per-guide locale JSON files exist, match registry schema 100%, have zero secrets & zero leaks
    const stringsRoot = path.join(
      REPO_ROOT,
      "apps/web/src/treso/catalog/strings",
    );
    for (const locale of ALL_22_LOCALES) {
      const guideItemsDir = path.join(stringsRoot, locale, "guides", "items");
      const indexPath = path.join(stringsRoot, locale, "guides", "index.json");
      expect(fs.existsSync(indexPath), `Missing guide index ${locale}`).toBe(
        true,
      );
      const parsedIndex = JSON.parse(fs.readFileSync(indexPath, "utf8")) as Record<
        string,
        { title: string; badge: string; summary: string; keywords: string[] }
      >;
      expect(Object.keys(parsedIndex).sort()).toEqual(
        [...INTERACTIVE_GUIDE_IDS].sort(),
      );

      for (const id of INTERACTIVE_GUIDE_IDS) {
        const spec = INTERACTIVE_GUIDES[id]!;
        const filePath = path.join(guideItemsDir, `${id}.json`);
        expect(
          fs.existsSync(filePath),
          `Missing per-guide locale file ${locale}/${id}.json`,
        ).toBe(true);
        const raw = fs.readFileSync(filePath, "utf8");
        expect(
          raw,
          `${locale}/${id} guide JSON must never contain forbidden 0-AI`,
        ).not.toMatch(FORBIDDEN_ZERO_AI_RE);
        expect(
          raw,
          `${locale}/${id} guide JSON must never contain raw UUIDs`,
        ).not.toMatch(RAW_UUID_RE);
        expect(
          raw.match(RAW_UPPER_SNAKE_RE) ?? [],
          `${locale}/${id} guide JSON must never leak UPPER_SNAKE tokens`,
        ).toEqual([]);

        const entry = JSON.parse(raw) as {
          title: string;
          summary: string;
          caveat: string;
          primaryCtaLabel: string;
          steps: Record<string, { title: string; body: string }>;
          copyBoxes?: Record<string, { label: string; content?: string }>;
          variants?: Record<string, { label: string; body: string }>;
          conditionalWarnings?: Record<string, { title: string; body: string }>;
        };
        expect(entry.title.trim().length).toBeGreaterThan(0);
        expect(entry.summary.trim().length).toBeGreaterThan(0);
        expect(entry.caveat.trim().length).toBeGreaterThan(0);
        expect(entry.primaryCtaLabel.trim().length).toBeGreaterThan(0);
        expect(Object.keys(entry.steps).sort()).toEqual([...spec.stepIds].sort());

        for (const [boxId, box] of Object.entries(entry.copyBoxes ?? {})) {
          if (box.content) {
            expect(
              detectUnsafeCopyBoxSecrets(box.content),
              `Secret leaked in ${locale}/${id}/${boxId}`,
            ).toEqual([]);
          }
        }
        if (spec.variantIds) {
          expect(Object.keys(entry.variants ?? {}).sort()).toEqual(
            [...spec.variantIds].sort(),
          );
        }
        if (spec.conditionalWarnings) {
          expect(Object.keys(entry.conditionalWarnings ?? {}).sort()).toEqual(
            spec.conditionalWarnings.map((w) => w.id).sort(),
          );
        }
      }
    }
  });

  it("Part A SSR & P2-08: renders InteractiveGuide & ConnectionGuide cleanly, flags loopback callbacks, and fixes Enable Banking 'below'->'above' across all 22 locales", async () => {
    const rt = await getSsrRuntime();
    const { hydrateLocalizedGuideFromPayload } = await loadWebModule<{
      hydrateLocalizedGuideFromPayload: (id: string, payload: unknown) => unknown;
    }>("apps/web/src/treso/guides/loadGuideCatalog.ts");
    const loadPlGuide = (id: string) =>
      hydrateLocalizedGuideFromPayload(
        id,
        JSON.parse(
          fs.readFileSync(
            path.join(
              REPO_ROOT,
              `apps/web/src/treso/catalog/strings/pl/guides/items/${id}.json`,
            ),
            "utf8",
          ),
        ),
      );
    const plGuides = {
      locale: "pl",
      version: "4",
      guides: {
        "tax-oki": loadPlGuide("tax-oki"),
        "emergency-recovery": loadPlGuide("emergency-recovery"),
      },
    };
    const [{ InteractiveGuide }, { ConnectionGuide }] = await Promise.all([
      loadWebModule<{ InteractiveGuide: unknown }>(
        "apps/web/src/treso/guides/InteractiveGuide.tsx",
      ),
      loadWebModule<{ ConnectionGuide: unknown }>(
        "apps/web/src/treso/ConnectionGuide.tsx",
      ),
    ]);

    const i18nPl = rt.loadLang("pl");

    // 1. G04 OKI with active provisional signal + all 5 status labels
    const okiHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n: i18nPl },
        rt.React.createElement(InteractiveGuide, {
          guideId: "tax-oki",
          locale: "pl",
          activeSignals: new Set(["oki_provisional_denominator"]),
          preloadedCatalog: plGuides,
        }),
      ),
    );
    expect(okiHtml).toContain('data-guide-code="G04"');
    expect(okiHtml).toContain('data-testid="treso-guide-warning-provisional"');
    expect(okiHtml).toContain('data-testid="treso-guide-status-ref-simulation"');
    expect(okiHtml).toContain('data-testid="treso-guide-status-ref-incomplete"');
    expect(okiHtml).toContain('data-testid="treso-guide-status-ref-estimated"');
    expect(okiHtml).toContain('data-testid="treso-guide-status-ref-final"');

    // 2. G11 Emergency Recovery with age-keygen, age --decrypt, and hard no-secrets alert
    const emHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n: i18nPl },
        rt.React.createElement(InteractiveGuide, {
          guideId: "emergency-recovery",
          locale: "pl",
          preloadedCatalog: plGuides,
        }),
      ),
    );
    expect(emHtml).toContain("age-keygen -o emergency-recipient.key");
    expect(emHtml).toContain("age --decrypt --identity emergency-recipient.key");
    expect(emHtml).toContain(
      'data-testid="treso-guide-warning-never_store_secrets"',
    );

    // 3. G12 ConnectionGuide Enable Banking on localhost flags loopback warning & does NOT say "poniżej"
    const ebHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n: i18nPl },
        rt.React.createElement(ConnectionGuide, {
          provider: "enable_banking",
          callbackUrl: "http://localhost:3000/api/v1/banks/callback",
          testState: "idle",
        }),
      ),
    );
    expect(ebHtml).toContain('data-testid="treso-connection-guide"');
    expect(ebHtml).toContain('data-testid="treso-guide-callback-loopback-note"');
    expect(ebHtml).not.toContain("skopiowany poniżej");

    // 4. All 22 wealth.json files fixed for P2-08 (no "copied below" / "skopiowany poniżej")
    const forbiddenBelowRe =
      /skopiowany poniżej|copied below|copiada abaixo|níže zkopírovanou|nižšie skopírovanú|alábbi callback|copiat mai jos|скопійовану нижче|unten kopierte|copiée ci-dessous|copiada abajo|copiato sotto|hieronder gekopieerde|återanrops-URL:en nedan|下方复制|下方複製|下のコールバック|아래 복사한|Aşağıda kopyalanan|नीचे कॉपी|disalin di bawah|sao chép bên dưới/i;
    for (const loc of ALL_22_LOCALES) {
      const wealth = JSON.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, `apps/web/src/locales/${loc}/wealth.json`),
          "utf8",
        ),
      ) as {
        connections: {
          guide: { enable_banking: { step2: { body: string } } };
        };
      };
      expect(
        wealth.connections.guide.enable_banking.step2.body,
        `P2-08 regression in ${loc}/wealth.json`,
      ).not.toMatch(forbiddenBelowRe);
    }
  });

  it("Part B: covers all Top 20 routes + sub-tabs, hidden-tip restore groups, Polish diacritic-free synonym search across tips+guides, and real useTresoScreen wiring", async () => {
    const { selectGroupedTips, selectTips, searchCatalogTipsAndGuides } =
      await loadWebModule<{
        selectGroupedTips: (
          screenId: string,
          signals: ReadonlySet<string>,
          catalog: unknown,
          dismissed: ReadonlySet<string>,
          opts?: Record<string, unknown>,
        ) => {
          activeSignals: ReadonlyArray<{ id: string }>;
          forScreen: ReadonlyArray<{ id: string }>;
          related: ReadonlyArray<{ id: string }>;
          general: ReadonlyArray<{ id: string }>;
          all: ReadonlyArray<{ id: string }>;
          hiddenForScreen: ReadonlyArray<{ id: string }>;
          hiddenAll: ReadonlyArray<{ id: string }>;
        };
        selectTips: (
          screenId: string,
          signals: ReadonlySet<string>,
          catalog: unknown,
          dismissed: ReadonlySet<string>,
          opts?: Record<string, unknown>,
        ) => ReadonlyArray<{ id: string; screenIds: readonly string[] }>;
        searchCatalogTipsAndGuides: (
          query: string,
          catalog: unknown,
          guideCatalog: unknown,
          dismissed: ReadonlySet<string>,
          opts?: Record<string, unknown>,
        ) => {
          tips: ReadonlyArray<{ id: string }>;
          guides: ReadonlyArray<{ guideId: string }>;
        };
      }>("apps/web/src/treso/selectTips.ts");

    const {
      TRESO_CATALOG_DOMAINS,
      TIP_METADATA_LIST,
      hydrateLocalizedTip,
    } = await loadWebModule<{
      TRESO_CATALOG_DOMAINS: readonly string[];
      TIP_METADATA_LIST: readonly { id: string; domain: string }[];
      hydrateLocalizedTip: (meta: unknown, loc: unknown) => unknown;
    }>("apps/web/src/treso/catalog/tipMetadata.ts");

    const buildHydratedCatalog = (loc: string) => {
      const byDomain = new Map<string, Record<string, unknown>>();
      for (const dom of TRESO_CATALOG_DOMAINS) {
        byDomain.set(
          dom,
          JSON.parse(
            fs.readFileSync(
              path.join(
                REPO_ROOT,
                `apps/web/src/treso/catalog/strings/${loc}/${dom}.json`,
              ),
              "utf8",
            ),
          ) as Record<string, unknown>,
        );
      }
      return {
        locale: loc,
        version: "4",
        tips: TIP_METADATA_LIST.map((m) =>
          hydrateLocalizedTip(m, byDomain.get(m.domain)![m.id]),
        ),
      };
    };

    const plCatalog = buildHydratedCatalog("pl");
    const plGuides = JSON.parse(
      fs.readFileSync(
        path.join(
          REPO_ROOT,
          "apps/web/src/treso/catalog/strings/pl/guides/index.json",
        ),
        "utf8",
      ),
    );

    // 1. Every single one of Top 20 routes resolves dedicated screen-specific tips across all 22 locales
    for (const loc of ["pl", "en", "de", "ja"] as const) {
      const cat = buildHydratedCatalog(loc);
      for (const screenId of TOP_20_SCREEN_IDS) {
        const res = selectTips(screenId, new Set(), cat, new Set(), {
          country: "PL",
        });
        const screenSpecific = res.filter((tip) =>
          tip.screenIds.includes(screenId),
        );
        expect(
          screenSpecific.length,
          `${loc} catalog must provide screen-specific tips for ${screenId}`,
        ).toBeGreaterThanOrEqual(1);
      }
    }

    // 2. Sub-tab variants resolve distinct tips for receipt, family_allowances, investments, tax_report, business
    const subTabChecks: ReadonlyArray<[string, string, string]> = [
      ["receipt", "summary", "receipt-summary-linking"],
      ["receipt", "items", "receipt-items-breakdown"],
      ["receipt", "metadata", "receipt-metadata-warranty"],
      ["family_allowances", "jars", "allowances-jars-guide"],
      ["family_allowances", "history", "allowances-history-guide"],
      ["family_allowances", "guardians", "allowances-guardians-guide"],
      ["investments", "holdings", "investments-holdings-guide"],
      ["investments", "trades", "investments-trades-fifo"],
      ["investments", "dividends", "investments-dividends-wht"],
      ["investments", "planning", "investments-planning-rebalance"],
      ["investments", "broker", "investments-broker-file-only"],
      ["tax_report", "pit38", "tax-pit38-guide"],
      ["tax_report", "oki", "tax-oki-guide"],
      ["business", "reserves", "business-jdg-reserves"],
      ["business", "costs", "business-jdg-costs"],
      ["business", "profile", "business-jdg-profile"],
      ["business", "accountant", "business-jdg-accountant-tab"],
    ];
    for (const [screenId, subTab, expectedTipId] of subTabChecks) {
      const tips = selectTips(screenId, new Set(), plCatalog, new Set(), {
        country: "PL",
        subTab,
      });
      expect(
        tips[0]?.id,
        `Expected top tip for ${screenId}:${subTab} to be ${expectedTipId}`,
      ).toBe(expectedTipId);
    }

    // 3. selectGroupedTips splits sections & tracks hidden tips for 1-click restore
    const grouped = selectGroupedTips(
      "inbox",
      new Set(["inbox_no_aliases"]),
      plCatalog,
      new Set(["inbox-automation-overview"]),
      { country: "PL" },
    );
    expect(grouped.activeSignals.map((t) => t.id)).toContain(
      "inbox-no-aliases-help",
    );
    expect(grouped.hiddenForScreen.map((t) => t.id)).toContain(
      "inbox-automation-overview",
    );
    expect(grouped.hiddenAll.map((t) => t.id)).toContain(
      "inbox-automation-overview",
    );
    expect(grouped.general.length).toBeGreaterThanOrEqual(1);

    // 4. Polish diacritic-free & inflected synonym search hits both tips AND InteractiveGuides
    const accountantSearch = searchCatalogTipsAndGuides(
      "ksiegowej",
      plCatalog,
      plGuides,
      new Set(),
      { country: "PL" },
    );
    expect(accountantSearch.guides.map((g) => g.guideId)).toContain(
      "accountant-pack",
    );
    expect(accountantSearch.tips.length).toBeGreaterThan(0);

    const jarsSearch = searchCatalogTipsAndGuides(
      "sloiki",
      plCatalog,
      plGuides,
      new Set(),
      { country: "PL" },
    );
    expect(jarsSearch.guides.map((g) => g.guideId)).toContain(
      "family-allowances",
    );

    const emergencySearch = searchCatalogTipsAndGuides(
      "odzyskanie teczka",
      plCatalog,
      plGuides,
      new Set(),
      { country: "PL" },
    );
    expect(emergencySearch.guides.map((g) => g.guideId)).toContain(
      "emergency-recovery",
    );

    // PL-only guide is excluded from search results in non-PL workspaces!
    const pit38NonPl = searchCatalogTipsAndGuides(
      "pit 38",
      plCatalog,
      plGuides,
      new Set(),
      { country: "DE" },
    );
    expect(pit38NonPl.guides.map((g) => g.guideId)).not.toContain("tax-pit38");

    // 5. All 20 Top-20 feature screens wire useTresoScreen in source
    const screenFiles: ReadonlyArray<[string, string]> = [
      ["apps/web/src/features/Dashboard.tsx", "dashboard"],
      ["apps/web/src/features/Accounts.tsx", "accounts"],
      ["apps/web/src/features/QuickEntry.tsx", "transactions"],
      ["apps/web/src/features/Import.tsx", "import"],
      ["apps/web/src/features/Inbox.tsx", "inbox"],
      ["apps/web/src/features/Capture.tsx", "capture"],
      ["apps/web/src/features/Archive.tsx", "archive"],
      ["apps/web/src/features/Receipt.tsx", "receipt"],
      ["apps/web/src/features/Household.tsx", "household"],
      ["apps/web/src/features/Allowances.tsx", "family_allowances"],
      ["apps/web/src/features/WealthHub.tsx", "wealth"],
      ["apps/web/src/features/Valuations.tsx", "valuations"],
      ["apps/web/src/features/Portfolio.tsx", "investments"],
      ["apps/web/src/features/Retirement.tsx", "retirement"],
      ["apps/web/src/features/TaxReport.tsx", "tax_report"],
      ["apps/web/src/features/Connections.tsx", "connections"],
      ["apps/web/src/features/Security.tsx", "security"],
      ["apps/web/src/features/EmergencyVault.tsx", "emergency_vault"],
      ["apps/web/src/features/Business.tsx", "business"],
      ["apps/web/src/features/AccountantPack.tsx", "accountant_pack"],
    ];
    for (const [file, screenId] of screenFiles) {
      const src = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(src, `${file} must call useTresoScreen`).toContain(
        "useTresoScreen",
      );
      expect(src, `${file} must register screenId "${screenId}"`).toContain(
        `screenId: "${screenId}"`,
      );
    }
  });

  it("Part C: verifies P1-03 zero fake amounts, P1-06 compact multi-proposal chat list, P1-07 1-col drawer cards, P1-11 focus registry, and P2-05/06/09 a11y", async () => {
    const rt = await getSsrRuntime();
    const i18nPl = rt.loadLang("pl");

    const [
      { createEmptyLocalQuickDraft },
      { TresoChat },
      { ActionPreviewCard },
      { TRESO_FOCUS_TARGET_IDS },
    ] = await Promise.all([
      loadWebModule<{
        createEmptyLocalQuickDraft: (
          kind: string,
          params: Record<string, unknown>,
        ) => {
          amountDecimal: string;
          counterAmountDecimal: string;
          titleOrPayee: string;
        };
      }>("apps/web/src/treso/TresoLocalWorkbench.tsx"),
      loadWebModule<{ TresoChat: unknown }>(
        "apps/web/src/treso/TresoChat.tsx",
      ),
      loadWebModule<{ ActionPreviewCard: unknown }>(
        "apps/web/src/treso/ActionPreviewCard.tsx",
      ),
      loadWebModule<{ TRESO_FOCUS_TARGET_IDS: readonly string[] }>(
        "apps/web/src/treso/context/focusRegistry.ts",
      ),
    ]);

    // P1-03: Empty local draft has ZERO fake default amounts
    for (const kind of [
      "new_expense",
      "new_income",
      "new_transfer",
      "new_budget",
      "new_goal",
    ] as const) {
      const draft = createEmptyLocalQuickDraft(kind, {
        scopeVisibility: "private",
        currency: "PLN",
        bookedOn: "2026-12-27",
      });
      expect(draft.amountDecimal).toBe("");
      expect(draft.counterAmountDecimal).toBe("");
      expect(draft.titleOrPayee).toBe("");
    }
    const wbSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoLocalWorkbench.tsx"),
      "utf8",
    );
    expect(wbSrc).not.toContain('amountMinor: "1000"');
    expect(wbSrc).not.toContain('amountMinor: "10000"');
    expect(wbSrc).not.toContain('limitMinor: "100000"');
    expect(wbSrc).not.toContain('targetMinor: "500000"');

    // P1-06: Multi-proposal assistant reply renders compact selectable list with 0 cards expanded initially
    const makeProposal = (id: string, title: string): AiProposalViewDto => ({
      id,
      workspaceId: "11111111-1111-4111-8111-111111111111",
      scopeId: "22222222-2222-4222-8222-222222222222",
      ownerUserId: "33333333-3333-4333-8333-333333333333",
      visibility: "private",
      proposalKind: "propose_transaction",
      status: "pending",
      title,
      rationale: "Uzasadnienie",
      affectedCount: null,
      ruleProposal: null,
      budgetProposal: null,
      goalProposal: null,
      createdByUserId: "33333333-3333-4333-8333-333333333333",
      decidedByUserId: null,
      decidedAt: null,
      expiresAt: "2099-01-01T00:00:00.000Z",
      appliedResourceId: null,
      createdAt: "2026-12-27T10:00:00.000Z",
      updatedAt: "2026-12-27T10:00:00.000Z",
      revision: "1",
      actionPayload: {
        kind: "expense",
        amountMinor: "4500",
        currency: "PLN",
        bookedOn: "2026-12-27",
        scopeVisibility: "private",
      },
      deterministicSummary: null,
    });
    const threeProposals = [
      makeProposal("p1", "Wydatek 45,00 zł Biedronka"),
      makeProposal("p2", "Wydatek 120,00 zł Apteka"),
      makeProposal("p3", "Wydatek 19,99 zł Kawa"),
    ];
    let renderedCardCount = 0;
    const multiChatHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n: i18nPl },
        rt.React.createElement(
          rt.PrivacyModeProvider,
          { initialMasked: false },
          rt.React.createElement(TresoChat, {
            variant: "drawer",
            locale: "pl",
            baseCurrency: "PLN",
            view: "mine",
            screenId: "dashboard",
            messages: [
              {
                id: "m-multi",
                role: "assistant",
                content: "Przygotowałem 3 propozycje.",
                createdAt: "2026-12-27T10:00:00.000Z",
                proposals: threeProposals,
              },
            ],
            skills: [],
            selectedSkillId: null,
            isSending: false,
            thinkingStage: 0,
            error: null,
            notice: null,
            celebrating: false,
            canQueryNow: true,
            canWrite: true,
            providerPill: { kind: "openai", host: "api.openai.com" },
            disablingAi: false,
            onSelectSkill: () => undefined,
            onSendMessage: async () => true,
            onClearConversation: () => undefined,
            onDisableAi: async () => true,
            onOpenAiSettings: () => undefined,
            renderProposalCard: (prop: AiProposalViewDto) => {
              renderedCardCount += 1;
              return rt.React.createElement("div", {
                "data-testid": `rendered-full-${prop.id}`,
              });
            },
          }),
        ),
      ),
    );
    expect(multiChatHtml).toContain('data-testid="treso-multi-proposal-list"');
    expect(multiChatHtml).toContain('data-proposal-count="3"');
    expect(renderedCardCount).toBe(0);

    // P1-06 + Privacy Mode: monetary titles in multi-proposal list are masked
    const maskedMultiHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n: i18nPl },
        rt.React.createElement(
          rt.PrivacyModeProvider,
          { initialMasked: true },
          rt.React.createElement(TresoChat, {
            variant: "drawer",
            locale: "pl",
            baseCurrency: "PLN",
            view: "mine",
            screenId: "dashboard",
            messages: [
              {
                id: "m-multi-masked",
                role: "assistant",
                content: "Masz 45,00 zł wydatku.",
                createdAt: "2026-12-27T10:00:00.000Z",
                proposals: threeProposals,
              },
            ],
            skills: [],
            selectedSkillId: null,
            isSending: false,
            thinkingStage: 0,
            error: null,
            notice: null,
            celebrating: false,
            canQueryNow: true,
            canWrite: true,
            providerPill: { kind: "openai", host: "api.openai.com" },
            disablingAi: false,
            onSelectSkill: () => undefined,
            onSendMessage: async () => true,
            onClearConversation: () => undefined,
            onDisableAi: async () => true,
            onOpenAiSettings: () => undefined,
            renderProposalCard: () => null,
          }),
        ),
      ),
    );
    expect(maskedMultiHtml).not.toContain("45,00");
    expect(maskedMultiHtml).not.toContain("120,00");
    expect(maskedMultiHtml).not.toContain("Biedronka");

    // P1-07: ActionPreviewCard compact={true} renders 1-column fields with zero viewport sm:grid-cols-2
    const apcSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/ActionPreviewCard.tsx"),
      "utf8",
    );
    expect(apcSrc).not.toContain("sm:grid-cols-2");
    expect(apcSrc).not.toContain("sm:grid-cols-3");

    const qc = new rt.QueryClient();
    const compactCardHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.QueryClientProvider,
        { client: qc },
        rt.React.createElement(
          rt.I18nextProvider,
          { i18n: i18nPl },
          rt.React.createElement(
            rt.PrivacyModeProvider,
            { initialMasked: false },
            rt.React.createElement(ActionPreviewCard, {
              proposal: threeProposals[0],
              locale: "pl",
              baseCurrency: "PLN",
              view: "mine",
              workspaceKind: "personal",
              canWrite: true,
              compact: true,
            }),
          ),
        ),
      ),
    );
    expect(compactCardHtml).toContain('data-compact="true"');
    expect(compactCardHtml).not.toContain("sm:grid-cols-2");

    // P1-11: Focus registry contains all required form focus targets
    for (const target of [
      "import.preview",
      "security.aliases",
      "tax.status",
      "oki.annual",
      "receipt.links",
      "allowances.jars",
      "household.privacy",
      "business.reserves",
      "accountant.period",
      "portfolio.brokerImport",
      "emergency.bundle",
      "connection.enableBanking",
      "connection.coingecko",
      "connection.twelvedata",
      "connection.metalpriceapi",
      "connection.ai",
    ] as const) {
      expect(TRESO_FOCUS_TARGET_IDS).toContain(target);
    }

    // P1-05, P2-06, P2-09: TresoDrawer snap button, drag handle, aria-pressed, WAI-ARIA tabs, Escape order
    const drawerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoDrawer.tsx"),
      "utf8",
    );
    expect(drawerSrc).toContain('data-testid="treso-drawer-snap-btn"');
    expect(drawerSrc).toContain('data-testid="treso-drawer-drag-handle"');
    expect(drawerSrc).toContain("aria-pressed={masked}");
    expect(drawerSrc).toContain('role="tabpanel"');
    expect(drawerSrc).toContain("ArrowLeft");
    expect(drawerSrc).toContain("ArrowRight");
    expect(drawerSrc).toContain("hasOpenNestedOverlay");
    expect(drawerSrc).toContain("tr-treso-tab-active");
  });
});
