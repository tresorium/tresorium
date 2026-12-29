import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptInvite,
  createHouseholdWorkspace,
  invite,
} from "../../apps/api/src/household.js";
import { upsertPortfolioPlan } from "../../apps/api/src/portfolioPlans.js";
import { buildServer } from "../../apps/api/src/server.js";
import {
  availableSkillContextReadonlyTools,
  executeSkillContextReadonlyTool,
} from "../../apps/api/src/treso/skillContextReadTools.js";
import { createKeyring } from "../../apps/api/src/vault.js";
import {
  ASSISTANT_ALLOWED_SCREEN_IDS,
  ASSISTANT_ALLOWED_SUB_TABS_BY_SCREEN,
  AssistantScreenContextSchema,
  isValidAssistantScreenSubTabPair,
} from "../../packages/contracts/src/http.js";
import { serializeOpenApiDocument } from "../../packages/contracts/src/openapi.js";
import {
  buildDeterministicImpactSummary,
  type Ctx,
  type Id,
  READONLY_AI_TOOL_NAMES,
  setEnabledModules,
  SKILL_CONTEXT_READONLY_TOOL_NAMES,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { parseCanonicalMarketKey } from "../../packages/providers/src/index.js";
import { listSkills } from "../../packages/skills/index.js";
import { createTestDatabase, type TestDatabase, type TestPgPool } from "../pg.js";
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

async function loadWebModule<T>(relPath: string): Promise<T> {
  return (await import(path.join(REPO_ROOT, relPath))) as T;
}

describe("Wave T3 · Complete 44/44 Guides, G17, 3-Tab Coexistence, API v2 & 14-Skill Ranking", () => {
  it("Part A: verifies 44/44 route coverage (0 global-only screens, read-only safe), G17 backup-restore, and contextual quick-action ranking", async () => {
    const [
      { selectGroupedTips },
      { INTERACTIVE_GUIDE_IDS, INTERACTIVE_GUIDES, selectInteractiveGuidesForScreen },
      { detectUnsafeCopyBoxSecrets, isSafeStaticCopyBox },
      { TRESO_FOCUS_TARGETS },
      { rankModeAQuickActions },
    ] = await Promise.all([
      loadWebModule<{
        selectGroupedTips: (
          screenId: string,
          signals: ReadonlySet<string>,
          catalog: unknown,
          dismissed: ReadonlySet<string>,
          opts?: {
            readonly subTab?: string | null;
            readonly canWrite?: boolean;
            readonly country?: string;
            readonly workspaceKind?: "personal" | "household" | "business";
            readonly privacyMasked?: boolean;
          },
        ) => {
          readonly activeSignals: readonly { id: string; screenIds: readonly string[] }[];
          readonly forScreen: readonly { id: string; screenIds: readonly string[] }[];
          readonly general: readonly { id: string; screenIds: readonly string[] }[];
          readonly all: readonly { id: string; screenIds: readonly string[] }[];
        };
      }>("apps/web/src/treso/selectTips.ts"),
      loadWebModule<{
        INTERACTIVE_GUIDE_IDS: readonly string[];
        INTERACTIVE_GUIDES: Record<
          string,
          {
            id: string;
            code: string;
            screenIds: readonly string[];
            stepIds: readonly string[];
            primaryFocusTarget: string;
            copyBoxes: ReadonlyArray<{ id: string; kind: string; literalContent?: string }>;
            conditionalWarnings?: ReadonlyArray<{ id: string; alwaysHighlighted?: boolean }>;
          }
        >;
        selectInteractiveGuidesForScreen: (
          screenId: string,
          opts?: { country?: string | null; subTab?: string | null },
        ) => ReadonlyArray<{ id: string }>;
      }>("apps/web/src/treso/guides/guideRegistry.ts"),
      loadWebModule<{
        detectUnsafeCopyBoxSecrets: (text: string) => readonly string[];
        isSafeStaticCopyBox: (text: string) => boolean;
      }>("apps/web/src/treso/guides/guideSafety.ts"),
      loadWebModule<{
        TRESO_FOCUS_TARGETS: Record<string, { screenId: string; fallbackSelectors: readonly string[] }>;
      }>("apps/web/src/treso/context/focusRegistry.ts"),
      loadWebModule<{
        rankModeAQuickActions: (input: {
          readonly screenId: string;
          readonly realSignals?: readonly string[];
          readonly enabledModules: readonly string[];
          readonly canWrite: boolean;
          readonly privacyMasked?: boolean;
        }) => {
          readonly suppressFinancialPromotion: boolean;
          readonly writeActions: readonly { id: string; promoted: boolean }[];
          readonly reportActions: readonly { id: string; promoted: boolean }[];
        };
      }>("apps/web/src/treso/ranking/rankActions.ts"),
    ]);

    // 1. All 44 feature screens call useTresoScreen
    const featureFiles = fs
      .readdirSync(path.join(REPO_ROOT, "apps/web/src/features"))
      .filter((f) => f.endsWith(".tsx"));
    const wiredFeatureFiles = featureFiles.filter((f) =>
      fs
        .readFileSync(path.join(REPO_ROOT, "apps/web/src/features", f), "utf8")
        .includes("useTresoScreen("),
    );
    expect(wiredFeatureFiles.length).toBeGreaterThanOrEqual(44);

    // 2. 44/44 route coverage in PL & EN catalogs — ZERO routes fall back solely to global tips
    const {
      TRESO_CATALOG_DOMAINS,
      TIP_METADATA_LIST,
      TIP_IDS_BY_DOMAIN,
      hydrateLocalizedTip,
    } = await loadWebModule<{
      TRESO_CATALOG_DOMAINS: readonly string[];
      TIP_METADATA_LIST: readonly { id: string; domain: string }[];
      TIP_IDS_BY_DOMAIN: Readonly<Record<string, readonly string[]>>;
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

    expect(ASSISTANT_ALLOWED_SCREEN_IDS).toHaveLength(44);
    for (const loc of ["pl", "en"] as const) {
      const catalog = buildHydratedCatalog(loc);
      for (const screenId of ASSISTANT_ALLOWED_SCREEN_IDS) {
        const grouped = selectGroupedTips(
          screenId,
          new Set(),
          catalog,
          new Set(),
          { canWrite: false, country: "PL", workspaceKind: "personal" },
        );
        expect(
          grouped.forScreen.length,
          `${loc} route "${screenId}" must have >= 1 dedicated non-global tip even for read-only users`,
        ).toBeGreaterThanOrEqual(1);
      }
    }

    // 3. All 22 locale domain-split catalogs & per-guide bundles have 100% ID parity (122 tips & 17 interactive guides)
    expect(TIP_METADATA_LIST.length).toBeGreaterThanOrEqual(118);

    for (const loc of ALL_22_LOCALES) {
      for (const dom of TRESO_CATALOG_DOMAINS) {
        const domJson = JSON.parse(
          fs.readFileSync(
            path.join(
              REPO_ROOT,
              `apps/web/src/treso/catalog/strings/${loc}/${dom}.json`,
            ),
            "utf8",
          ),
        ) as Record<string, unknown>;
        expect(
          Object.keys(domJson).sort(),
          `Catalog domain parity for ${loc}/${dom}`,
        ).toEqual([...TIP_IDS_BY_DOMAIN[dom]!].sort());
      }

      const guidesIndex = JSON.parse(
        fs.readFileSync(
          path.join(
            REPO_ROOT,
            `apps/web/src/treso/catalog/strings/${loc}/guides/index.json`,
          ),
          "utf8",
        ),
      ) as Record<string, unknown>;
      expect(
        Object.keys(guidesIndex).sort(),
        `Guides index parity for ${loc}`,
      ).toEqual([...INTERACTIVE_GUIDE_IDS].sort());

      const g17Loc = JSON.parse(
        fs.readFileSync(
          path.join(
            REPO_ROOT,
            `apps/web/src/treso/catalog/strings/${loc}/guides/items/backup-restore.json`,
          ),
          "utf8",
        ),
      ) as {
        title: string;
        steps: Record<string, { title: string; body: string }>;
        copyBoxes?: Record<string, { label: string; content?: string }>;
      };
      expect(Object.keys(g17Loc.steps).sort()).toEqual(
        [...INTERACTIVE_GUIDES["backup-restore"]!.stepIds].sort(),
      );
      for (const box of Object.values(g17Loc.copyBoxes ?? {})) {
        if (box.content) {
          expect(detectUnsafeCopyBoxSecrets(box.content)).toEqual([]);
          expect(isSafeStaticCopyBox(box.content)).toBe(true);
        }
      }
    }

    // 4. G17 backup-restore registry & focus target export.restore
    const g17 = INTERACTIVE_GUIDES["backup-restore"]!;
    expect(g17.code).toBe("G17");
    expect(g17.screenIds).toEqual(["export", "security"]);
    expect(g17.primaryFocusTarget).toBe("export.restore");
    expect(TRESO_FOCUS_TARGETS["export.restore"]?.screenId).toBe("export");
    expect(
      selectInteractiveGuidesForScreen("export").map((g) => g.id),
    ).toContain("backup-restore");
    expect(
      selectInteractiveGuidesForScreen("security").map((g) => g.id),
    ).toContain("backup-restore");

    // 5. Contextual Mode A Quick Action prioritization (Paczka B §8.2)
    const allModules = [
      "budgets",
      "goals",
      "subscriptions_cards",
      "receipts_invoices",
      "investments_net_worth",
    ];
    const secActions = rankModeAQuickActions({
      screenId: "security",
      enabledModules: allModules,
      canWrite: true,
    });
    expect(secActions.suppressFinancialPromotion).toBe(true);
    expect(secActions.writeActions.every((a) => !a.promoted)).toBe(true);

    const emergencyActions = rankModeAQuickActions({
      screenId: "emergency_vault",
      enabledModules: allModules,
      canWrite: true,
    });
    expect(emergencyActions.suppressFinancialPromotion).toBe(true);

    const captureActions = rankModeAQuickActions({
      screenId: "capture",
      enabledModules: allModules,
      canWrite: true,
    });
    expect(captureActions.writeActions[0]?.id).toBe("attach_receipt");

    const budgetsActions = rankModeAQuickActions({
      screenId: "budgets",
      enabledModules: allModules,
      canWrite: true,
    });
    expect(budgetsActions.reportActions[0]?.id).toBe("report_budgets");
    expect(budgetsActions.writeActions[0]?.id).toBe("new_budget");

    const valuationsActions = rankModeAQuickActions({
      screenId: "valuations",
      enabledModules: allModules,
      canWrite: true,
    });
    expect(valuationsActions.writeActions[0]?.id).toBe("refresh_free_quotes");

    const viewerActions = rankModeAQuickActions({
      screenId: "dashboard",
      enabledModules: allModules,
      canWrite: false,
    });
    expect(viewerActions.writeActions).toHaveLength(0);
    expect(viewerActions.reportActions.length).toBeGreaterThan(0);
  });

  it("Part B: verifies [Akcje | Poradnik | Czat AI], atomic [Edytuj] draft handoff, applying recovery UI, Privacy Shield, and localized PL copy", async () => {
    const [
      React,
      { renderToStaticMarkup },
      i18nextMod,
      reactI18next,
      { QueryClient, QueryClientProvider },
      { PrivacyModeProvider },
      { ActionPreviewCard, buildProposalWithDraftEdits, createInitialActionDraft },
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
      loadWebModule<{
        ActionPreviewCard: unknown;
        buildProposalWithDraftEdits: (
          proposal: AiProposalViewDto,
          draft: unknown,
          baseCurrency: string,
        ) => AiProposalViewDto;
        createInitialActionDraft: (
          proposal: AiProposalViewDto,
          baseCurrency: string,
          fmtLocale: string,
          referenceData?: unknown,
        ) => Record<string, unknown>;
      }>("apps/web/src/treso/ActionPreviewCard.tsx"),
    ]);

    // 1. Atomic [Edytuj] handoff preserves inline draft edits across rule, budget, and goal proposals
    const baseBudgetProposal: AiProposalViewDto = {
      id: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      scopeId: "33333333-3333-4333-8333-333333333333",
      ownerUserId: "44444444-4444-4444-8444-444444444444",
      visibility: "shared",
      proposalKind: "propose_budget",
      status: "pending",
      title: "Budżet: Zakupy",
      rationale: "Limit miesięczny",
      affectedCount: null,
      ruleProposal: null,
      budgetProposal: {
        categoryId: "55555555-5555-4555-8555-555555555555",
        limitMinor: "150000",
        currency: "PLN",
        month: "2026-12",
        scopeVisibility: "shared",
      },
      goalProposal: null,
      createdByUserId: "44444444-4444-4444-8444-444444444444",
      decidedByUserId: null,
      decidedAt: null,
      appliedResourceId: null,
      createdAt: "2026-12-27T10:00:00Z",
      updatedAt: "2026-12-27T10:00:00Z",
      expiresAt: "2027-01-03T10:00:00Z",
      revision: "1",
    };
    const draftBudget = createInitialActionDraft(
      baseBudgetProposal,
      "PLN",
      "pl-PL",
    );
    const mergedBudget = buildProposalWithDraftEdits(
      baseBudgetProposal,
      { ...draftBudget, limitDecimal: "2450,50", scopeVisibility: "private" },
      "PLN",
    );
    expect(mergedBudget.budgetProposal?.limitMinor).toBe("245050");
    expect(mergedBudget.visibility).toBe("private");

    // 2. Deterministic rule impact summary localizes matchField ("payee" -> "Odbiorca" in PL)
    const ruleSummaryPl = buildDeterministicImpactSummary(
      "propose_rule",
      {
        pattern: "Biedronka",
        matchField: "payee",
        categoryId: "55555555-5555-4555-8555-555555555555",
        scopeVisibility: "shared",
      },
      {
        locale: "pl-PL",
        baseCurrency: "PLN",
        categoryNames: new Map([
          ["55555555-5555-4555-8555-555555555555", "Zakupy spożywcze"],
        ]),
      },
    );
    expect(ruleSummaryPl.chips).toContain("Odbiorca");
    expect(ruleSummaryPl.chips).not.toContain("payee");

    // 3. SSR of ActionPreviewCard in `applying` status renders intermediate status + refresh CTA
    const plCore = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/locales/pl/core.json"),
        "utf8",
      ),
    );
    const plAi = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "apps/web/src/locales/pl/ai.json"),
        "utf8",
      ),
    );
    const i18n = i18nextMod.default.createInstance();
    await i18n.init({
      lng: "pl",
      fallbackLng: "pl",
      resources: { pl: { translation: { ...plCore, ...plAi } } },
      interpolation: { escapeValue: false },
    });
    const qc = new QueryClient();
    const applyingProposal: AiProposalViewDto = {
      ...baseBudgetProposal,
      status: "applying",
    };
    const applyingHtml = renderToStaticMarkup(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(
          reactI18next.I18nextProvider,
          { i18n },
          React.createElement(
            PrivacyModeProvider as React.ComponentType<{
              children?: React.ReactNode;
            }>,
            null,
            React.createElement(ActionPreviewCard as React.ComponentType<any>, {
              proposal: applyingProposal,
              locale: "pl",
              baseCurrency: "PLN",
              canWrite: true,
              onRefresh: () => undefined,
            }),
          ),
        ),
      ),
    );
    expect(applyingHtml).toContain(
      `proposal-applying-banner-${applyingProposal.id}`,
    );
    expect(applyingHtml).toContain(
      `proposal-applying-refresh-${applyingProposal.id}`,
    );
    expect(applyingHtml).toContain("Odśwież status");

    // 4. PL copy dictionary & Privacy Shield & 3-tab drawer / deduplicated /assistant checks
    expect(plAi.tresoChat.tabGuide).toBe("Poradnik");
    expect(plAi.suggestions.subtitle).not.toContain("Deterministyczne reguły M1");
    expect(plAi.assistant.skillsTitle).not.toMatch(/skille/i);
    expect(plAi.tresoChat.privacyShieldDisableAi).toContain("wszystkie funkcje AI");
    expect(plAi.tresoChat.privacyShieldMaskNote).toContain("Ukrywanie kwot");

    const drawerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoDrawer.tsx"),
      "utf8",
    );
    expect(drawerSrc).toContain('data-testid="treso-tab-workbench"');
    expect(drawerSrc).toContain('data-testid="treso-tab-guide"');
    expect(drawerSrc).toContain('data-testid="treso-tab-chat"');
    expect(drawerSrc).toContain('data-testid="treso-pending-review-counter"');
    expect(drawerSrc).toContain('data-testid="treso-guide-module-disabled-fallback"');
    expect(drawerSrc).toContain('data-testid="treso-guide-readonly-fallback"');

    const assistantSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Assistant.tsx"),
      "utf8",
    );
    expect(assistantSrc).toContain("onAttachReceipt={chat.attachReceiptInChat}");
    expect(assistantSrc).toContain("assistant-chat-proposal-ref-");
    expect(assistantSrc).toContain("assistant-jump-proposal-");

    const suggestionsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Suggestions.tsx"),
      "utf8",
    );
    expect(suggestionsSrc).toContain("suggestions-empty-capture-cta");
    expect(suggestionsSrc).toContain("suggestions-empty-transactions-cta");
    expect(suggestionsSrc).toContain("suggestions-empty-assistant-cta");
  });

  it("Part C: validates API v2 screenContext for all 44 routes + typed (screenId, subTab) pairs + projection privacy + OpenAPI parity", async () => {
    const { projectAssistantContext } = await loadWebModule<{
      projectAssistantContext: (input: {
        readonly screenId: string;
        readonly subTab?: string | null;
        readonly periodPreset?: string;
        readonly view: "mine" | "ours" | "all";
        readonly realSignals?: readonly string[];
        readonly entityHint?: string | null;
      }) => {
        readonly screenId: string;
        readonly subTab?: string;
        readonly periodPreset?: string;
        readonly view: string;
      };
    }>("apps/web/src/treso/context/contextProjection.ts");

    // 1. All 44 screens accepted by AssistantScreenContextSchema and contextProjection
    expect(ASSISTANT_ALLOWED_SCREEN_IDS).toHaveLength(44);
    expect(ASSISTANT_ALLOWED_SCREEN_IDS).toContain("valuations");
    expect(ASSISTANT_ALLOWED_SCREEN_IDS).toContain("connections");
    expect(ASSISTANT_ALLOWED_SCREEN_IDS).toContain("accountant_pack");

    for (const screenId of ASSISTANT_ALLOWED_SCREEN_IDS) {
      const allowedTabs = ASSISTANT_ALLOWED_SUB_TABS_BY_SCREEN[screenId];
      expect(AssistantScreenContextSchema.safeParse({ screenId }).success).toBe(
        true,
      );
      for (const subTab of allowedTabs) {
        expect(isValidAssistantScreenSubTabPair(screenId, subTab)).toBe(true);
        expect(
          AssistantScreenContextSchema.safeParse({ screenId, subTab }).success,
        ).toBe(true);
        const projected = projectAssistantContext({
          screenId,
          subTab,
          view: "all",
          realSignals: ["budgets_over_limit", "jdg_negative_available"],
          entityHint: "sensitive_secret_123",
        });
        expect(projected.screenId).toBe(screenId);
        expect(projected.subTab).toBe(subTab);
        expect("realSignals" in projected).toBe(false);
        expect("entityHint" in projected).toBe(false);
      }
    }

    // 2. Cross-screen subTab mismatches MUST fail both schema and client projection
    expect(
      AssistantScreenContextSchema.safeParse({
        screenId: "tax_report",
        subTab: "vehicle_tco",
      }).success,
    ).toBe(false);
    expect(
      AssistantScreenContextSchema.safeParse({
        screenId: "export",
        subTab: "oki",
      }).success,
    ).toBe(false);
    expect(
      AssistantScreenContextSchema.safeParse({
        screenId: "cashflow",
        subTab: "not_a_real_tab",
      }).success,
    ).toBe(false);

    const strippedMismatch = projectAssistantContext({
      screenId: "export",
      subTab: "oki",
      view: "mine",
    });
    expect(strippedMismatch.subTab).toBeUndefined();

    // 3. Committed OpenAPI document matches generated OpenAPI document byte-for-byte
    const committedOpenApi = fs.readFileSync(
      path.join(REPO_ROOT, "packages/contracts/openapi.json"),
      "utf8",
    );
    expect(committedOpenApi).toBe(serializeOpenApiDocument());
  });

  it("Part D (Ranking): deterministically ranks all 14 skills by screenId, subTab, workspaceKind, country, and enabledModules before slicing", async () => {
    const { rankAndFilterSkills } = await loadWebModule<{
      rankAndFilterSkills: (
        skills: readonly {
          readonly name: string;
          readonly title: string;
          readonly description: string;
          readonly readOnly: boolean;
          readonly allowedTools: readonly string[];
        }[],
        input: {
          readonly screenId: string;
          readonly subTab?: string | null;
          readonly realSignals?: readonly string[];
          readonly workspaceKind?: "personal" | "household" | "business";
          readonly country?: string | null;
          readonly enabledModules?: readonly string[];
          readonly privacyMasked?: boolean;
        },
      ) => readonly { readonly skill: { readonly name: string }; readonly score: number }[];
    }>("apps/web/src/treso/ranking/rankSkills.ts");

    const allSkills = listSkills().map((s) => ({
      name: s.name,
      title: s.title,
      description: s.description,
      readOnly: s.readOnly,
      allowedTools: s.allowedTools,
    }));
    expect(allSkills).toHaveLength(14);
    for (const roSkill of [
      "vehicle-tco",
      "rental-performance",
      "contribution-rebalance",
      "financial-independence",
      "pl-oki-year-end",
      "accountant-checklist",
    ]) {
      const def = allSkills.find((s) => s.name === roSkill);
      expect(def?.readOnly, `Skill ${roSkill} must remain readOnly`).toBe(true);
    }
    expect(
      allSkills.find((s) => s.name === "vehicle-tco")?.allowedTools,
    ).toContain("list_tracked_assets");
    expect(
      allSkills.find((s) => s.name === "rental-performance")?.allowedTools,
    ).toContain("list_tracked_assets");
    expect(
      allSkills.find((s) => s.name === "contribution-rebalance")?.allowedTools,
    ).toContain("get_portfolio_rebalance_context");
    expect(
      allSkills.find((s) => s.name === "financial-independence")?.allowedTools,
    ).toContain("get_fire_planning_context");

    // 1. Business workspace in PL -> accountant-checklist #1; in DE -> hidden (Wave T5a country gating!)
    const accSkillMeta = listSkills().find(
      (s) => s.name === "accountant-checklist",
    );
    expect(accSkillMeta?.countries).toEqual(["PL"]);

    const bizRanked = rankAndFilterSkills(allSkills, {
      screenId: "dashboard",
      workspaceKind: "business",
      country: "PL",
      enabledModules: ["business", "receipts_invoices", "budgets", "goals"],
    });
    expect(bizRanked[0]?.skill.name).toBe("accountant-checklist");

    const bizDeRanked = rankAndFilterSkills(allSkills, {
      screenId: "dashboard",
      workspaceKind: "business",
      country: "DE",
      enabledModules: ["business", "receipts_invoices", "budgets", "goals"],
    });
    expect(
      bizDeRanked.some((r) => r.skill.name === "accountant-checklist"),
    ).toBe(false);

    // 2. Personal workspace -> accountant-checklist hidden
    const personalRanked = rankAndFilterSkills(allSkills, {
      screenId: "dashboard",
      workspaceKind: "personal",
      country: "PL",
      enabledModules: ["budgets", "goals", "subscriptions_cards"],
    });
    expect(
      personalRanked.some((r) => r.skill.name === "accountant-checklist"),
    ).toBe(false);

    // 3. tax_report/oki in PL -> pl-oki-year-end #1; outside PL -> all pl-* hidden!
    const okiPl = rankAndFilterSkills(allSkills, {
      screenId: "tax_report",
      subTab: "oki",
      workspaceKind: "personal",
      country: "PL",
      enabledModules: [
        "investments_net_worth",
        "country_packs",
        "portfolio_planning",
      ],
    });
    expect(okiPl[0]?.skill.name).toBe("pl-oki-year-end");

    const okiDe = rankAndFilterSkills(allSkills, {
      screenId: "tax_report",
      subTab: "oki",
      workspaceKind: "personal",
      country: "DE",
      enabledModules: [
        "investments_net_worth",
        "country_packs",
        "portfolio_planning",
      ],
    });
    expect(okiDe.some((r) => r.skill.name.startsWith("pl-"))).toBe(false);

    // 4. Property subTabs -> vehicle-tco / rental-performance #1
    const vehicleRanked = rankAndFilterSkills(allSkills, {
      screenId: "property",
      subTab: "vehicle_tco",
      workspaceKind: "personal",
      country: "PL",
      enabledModules: ["investments_net_worth", "asset_costs"],
    });
    expect(vehicleRanked[0]?.skill.name).toBe("vehicle-tco");

    const rentalRanked = rankAndFilterSkills(allSkills, {
      screenId: "property",
      subTab: "rental",
      workspaceKind: "personal",
      country: "PL",
      enabledModules: ["investments_net_worth", "asset_costs"],
    });
    expect(rentalRanked[0]?.skill.name).toBe("rental-performance");

    // 5. Net worth FIRE subTab -> financial-independence #1; investments/planning -> contribution-rebalance #1
    const fireRanked = rankAndFilterSkills(allSkills, {
      screenId: "net_worth",
      subTab: "fire",
      workspaceKind: "personal",
      country: "PL",
      enabledModules: ["investments_net_worth", "portfolio_planning"],
    });
    expect(fireRanked[0]?.skill.name).toBe("financial-independence");

    const rebalanceRanked = rankAndFilterSkills(allSkills, {
      screenId: "investments",
      subTab: "planning",
      workspaceKind: "personal",
      country: "PL",
      enabledModules: ["investments_net_worth", "portfolio_planning"],
    });
    expect(rebalanceRanked[0]?.skill.name).toBe("contribution-rebalance");
  });
});

describe("Wave T3 · Part D Read-Only Skill Context Tools (Real Postgres RLS & View Isolation)", () => {
  let db: TestDatabase;
  let appPool: TestPgPool;
  let workerPool: TestPgPool;
  let authPool: TestPgPool;
  let bootstrapPool: TestPgPool;
  let auditPool: TestPgPool;
  let app: Awaited<ReturnType<typeof buildServer>>;

  let workspaceId: Id;
  let ownerUserId: Id;
  let memberUserId: Id;
  let ownerCookie: string;
  let ownerCsrf: string;
  let ownerCtx: Ctx;
  let memberCtx: Ctx;
  let ownerPrivateScopeId: Id;
  let sharedScopeId: Id;
  let sharedPortfolioId: Id;
  let ownerPrivatePortfolioId: Id;
  const origin = "http://localhost:3199";

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });
    appPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_app"]),
      { max: 10 },
    );
    workerPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_worker"]),
      { max: 4 },
    );
    authPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_auth"]),
    );
    bootstrapPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_bootstrap"]),
    );
    auditPool = db.createPool(
      await db.createRestrictedLoginUrl(["tresorium_audit"]),
    );

    const keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      scopePool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      keyring,
      authOptions: {
        baseURL: origin,
        trustedOrigins: [origin],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        freshAgeSeconds: 300,
        rateLimitEnabled: false,
      },
    });

    const extractJar = (raw: string | string[] | undefined): Map<string, string> => {
      const m = new Map<string, string>();
      if (!raw) return m;
      for (const entry of Array.isArray(raw) ? raw : [raw]) {
        const first = entry.split(";")[0]?.trim();
        if (!first) continue;
        const eq = first.indexOf("=");
        if (eq > 0) m.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
      }
      return m;
    };
    const jarHeader = (m: Map<string, string>): string =>
      [...m.entries()]
        .filter(([, v]) => v.length > 0)
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");

    // Sign up Owner (User A) and Member (User B)
    const ownerEmail = `w3-owner-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const memberEmail = `w3-member-${crypto.randomBytes(4).toString("hex")}@example.test`;
    const ownerRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: {
        email: ownerEmail,
        password: "StrongWave3Password!2026",
        name: "Owner A",
      },
    });
    expect(ownerRes.statusCode).toBe(200);
    ownerUserId = (ownerRes.json() as { user: { id: Id } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [ownerUserId],
    );
    const ownerJar = extractJar(ownerRes.headers["set-cookie"]);
    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: jarHeader(ownerJar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractJar(csrfRes.headers["set-cookie"])) {
      ownerJar.set(k, v);
    }
    ownerCookie = jarHeader(ownerJar);
    ownerCsrf = (csrfRes.json() as { csrfToken: string }).csrfToken;

    const memberRes = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin, "content-type": "application/json" },
      payload: {
        email: memberEmail,
        password: "StrongWave3Password!2026",
        name: "Member B",
      },
    });
    expect(memberRes.statusCode).toBe(200);
    memberUserId = (memberRes.json() as { user: { id: Id } }).user.id;
    await authPool.query(
      'UPDATE auth."user" SET "emailVerified" = true WHERE id = $1::uuid',
      [memberUserId],
    );

    // Create shared household workspace and invite Member B
    const hh = await createHouseholdWorkspace(
      ownerUserId,
      {
        name: "Wave T3 RLS Household",
        country: "PL",
        baseCurrency: "PLN",
        timezone: "Europe/Warsaw",
      },
      { bootstrapDb: bootstrapPool, auditDb: auditPool },
    );
    workspaceId = hh.workspace.id;
    ownerCtx = hh.ctx;

    const invToken = await invite(ownerCtx, memberEmail, "member", {
      pool: appPool,
      auditDb: auditPool,
    });
    const accepted = await acceptInvite(memberUserId, invToken, {
      authPool,
      bootstrapDb: bootstrapPool,
      auditDb: auditPool,
    });
    memberCtx = {
      workspace_id: accepted.workspaceId,
      user_id: memberUserId,
      role: accepted.role,
    };

    // Enable investments_net_worth, asset_costs, portfolio_planning, ai_assistant
    await withScope(
      ownerCtx,
      async (tx) => {
        const scopesRes = await tx.client.query<{ id: Id; visibility: string }>(
          `SELECT id, visibility FROM public.scopes
           WHERE workspace_id = app_rls.ctx_workspace_id()`,
        );
        ownerPrivateScopeId = scopesRes.rows.find(
          (r) => r.visibility === "private",
        )!.id;
        sharedScopeId = scopesRes.rows.find(
          (r) => r.visibility === "shared",
        )!.id;

        await setEnabledModules(tx, [
          "household",
          "investments_net_worth",
          "asset_costs",
          "portfolio_planning",
          "ai_assistant",
        ]);

        // Seed Owner A private vehicle + shared rental real_estate
        await tx.client.query(
          `INSERT INTO public.properties (
             workspace_id, scope_id, owner_user_id, visibility,
             asset_kind, name, currency, acquired_on, acquisition_cost_minor
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', 'vehicle', 'Owner Private Car', 'PLN', '2025-01-10', 8500000),
             ($1::uuid, $4::uuid, $3::uuid, 'shared', 'real_estate', 'Shared Rental Flat', 'PLN', '2024-06-01', 62000000)`,
          [workspaceId, ownerPrivateScopeId, ownerUserId, sharedScopeId],
        );

        // Seed Owner A private portfolio + shared portfolio
        const portRes = await tx.client.query<{ id: Id; visibility: string }>(
          `INSERT INTO public.portfolios (
             workspace_id, scope_id, owner_user_id, visibility,
             name, tax_wrapper, asset_class, currency
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', 'Owner Secret IKE', 'ike', 'etf', 'PLN'),
             ($1::uuid, $4::uuid, $3::uuid, 'shared', 'Shared Family Portfolio', 'taxable', 'etf', 'USD')
           RETURNING id, visibility`,
          [workspaceId, ownerPrivateScopeId, ownerUserId, sharedScopeId],
        );
        ownerPrivatePortfolioId = portRes.rows.find(
          (r) => r.visibility === "private",
        )!.id;
        sharedPortfolioId = portRes.rows.find(
          (r) => r.visibility === "shared",
        )!.id;

        // Seed Owner A private bank account + shared PLN account + shared SEK account (missing FX)
        await tx.client.query(
          `INSERT INTO public.accounts (
             workspace_id, scope_id, owner_user_id, visibility,
             name, kind, currency, opening_balance_minor, opening_balance_on
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'private', 'Owner Private Cash', 'checking', 'PLN', 1000000, '2025-01-01'),
             ($1::uuid, $4::uuid, $3::uuid, 'shared', 'Shared Family Checking', 'checking', 'PLN', 500000, '2025-01-01'),
             ($1::uuid, $4::uuid, $3::uuid, 'shared', 'Shared SEK Account', 'savings', 'SEK', 50000, '2025-01-01')`,
          [workspaceId, ownerPrivateScopeId, ownerUserId, sharedScopeId],
        );

        // Seed Owner A private retail bond (must NEVER leak into view='ours')
        const bondTerms = await tx.client.query<{ series: string }>(
          `SELECT series FROM public.issue_terms ORDER BY series ASC LIMIT 1`,
        );
        const privateBondSeries = bondTerms.rows[0]?.series ?? "EDO0636";
        await tx.client.query(
          `INSERT INTO public.bond_positions (
             workspace_id, scope_id, owner_user_id, visibility,
             series, units, bought_on
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::text, 25, '2025-06-01'::date)`,
          [workspaceId, ownerPrivateScopeId, ownerUserId, privateBondSeries],
        );

        // Seed multi-currency ETF (USD) in Shared Family Portfolio:
        // BUY 10 units @ $100 ($1,000) -> PROFITABLE PARTIAL SELL 4 units @ $300 ($1,200).
        // Naive gross_minor sum would yield 1000 - 1200 = -200 -> clamped to 0!
        // True market valuation: 6 open units * $300 spot * 4.00 USD/PLN = 7,200.00 PLN (720000 minor).
        const instRes = await tx.client.query<{ id: Id; symbol: string }>(
          `INSERT INTO public.instruments (symbol, mic, name, kind, currency, scale)
           VALUES
             ('VTIQ', 'XNAS', 'VTIQ Test USD ETF', 'etf', 'USD', 6),
             ('UNPRICEDX', 'XETR', 'Unpriced EUR Equity', 'equity', 'EUR', 6)
           RETURNING id, symbol`,
        );
        const vtiqId = instRes.rows.find((r) => r.symbol === "VTIQ")!.id;
        const unpricedId = instRes.rows.find((r) => r.symbol === "UNPRICEDX")!.id;

        await tx.client.query(
          `INSERT INTO public.trades (
             workspace_id, scope_id, owner_user_id, visibility,
             portfolio_id, instrument_id, kind, occurred_at, sequence, tax_day,
             qty_atoms, qty_scale, gross_minor, gross_currency, fee_minor, fee_currency
           ) VALUES
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'buy', '2025-02-01T10:00:00Z', 0, '2025-02-01', 10000000, 6, 100000, 'USD', 0, NULL),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $5::uuid, 'sell', '2025-08-01T10:00:00Z', 0, '2025-08-01', 4000000, 6, 120000, 'USD', 0, NULL),
             ($1::uuid, $2::uuid, $3::uuid, 'shared', $4::uuid, $6::uuid, 'buy', '2025-03-01T10:00:00Z', 0, '2025-03-01', 2000000, 6, 20000, 'EUR', 0, NULL)`,
          [
            workspaceId,
            sharedScopeId,
            ownerUserId,
            sharedPortfolioId,
            vtiqId,
            unpricedId,
          ],
        );

        // Seed Owner A private & shared rebalance plans
        await upsertPortfolioPlan(tx, ownerCtx, crypto.randomUUID(), {
          name: "Owner Private Plan",
          visibility: "private",
          currency: "PLN",
          objective: "squared",
          axis: "asset_class",
          portfolioIds: [ownerPrivatePortfolioId],
          assumptions: { withdrawalBps: 350, secretNote: "should_be_stripped" },
          targets: [{ targetKey: "etf", label: "Global ETF", targetBps: 10000 }],
        });
        await upsertPortfolioPlan(tx, ownerCtx, crypto.randomUUID(), {
          name: "Shared Family Plan",
          visibility: "shared",
          currency: "PLN",
          objective: "squared",
          axis: "asset_class",
          portfolioIds: [sharedPortfolioId],
          assumptions: { withdrawalBps: 400, secretNote: "should_be_stripped" },
          targets: [
            { targetKey: "etf", label: "Global ETF", targetBps: 7000 },
            { targetKey: "equity", label: "Direct Equity", targetBps: 3000 },
          ],
        });
      },
      { pool: appPool },
    );

    // Seed spot quote ($300.00 USD for VTIQ:XNAS) and FX quote (USD/PLN = 4.0000) via worker role
    const canonicalVtiq = parseCanonicalMarketKey("VTIQ", "equity", "XNAS");
    await workerPool.query(
      `INSERT INTO public.market_quotes (
         source, license_tier, instrument, mic, currency,
         effective_day, quoted_at, basis, interval, value_n, value_d, is_current
       ) VALUES
         ('manual_test', 'public', $1::text, $2::text, 'USD', '2026-01-15', '2026-01-15T16:00:00Z', 'raw', '1day', 300, 1, true),
         ('nbp_a', 'public', 'USD/PLN', '', 'PLN', '2026-01-15', '2026-01-15T12:00:00Z', 'fixing', '1day', 4, 1, true)`,
      [canonicalVtiq.canonicalInstrument, canonicalVtiq.mic],
    );
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await workerPool?.end();
    await authPool?.end();
    await bootstrapPool?.end();
    await auditPool?.end();
    await db?.cleanup();
  });

  it("enforces strict RLS & view isolation on list_tracked_assets, get_portfolio_rebalance_context, and get_fire_planning_context while keeping MCP at 21 tools and rejecting invalid screenContext pairs over HTTP", async () => {
    // External MCP surface invariant untouched at 21 tools
    expect(READONLY_AI_TOOL_NAMES).toHaveLength(21);
    expect(SKILL_CONTEXT_READONLY_TOOL_NAMES).toEqual([
      "list_tracked_assets",
      "get_portfolio_rebalance_context",
      "get_fire_planning_context",
    ]);

    // 0. Server-side HTTP rejection of cross-screen (screenId, subTab) mismatch
    const badContextRes = await app.inject({
      method: "POST",
      url: "/api/v1/assistant/query",
      headers: {
        origin,
        cookie: ownerCookie,
        "x-csrf-token": ownerCsrf,
        "x-workspace-id": workspaceId,
        "content-type": "application/json",
      },
      payload: {
        question: "Jak przywrócić kopię?",
        screenContext: { screenId: "export", subTab: "oki" },
      },
    });
    expect(badContextRes.statusCode).toBe(422);

    // 1. Owner sees both private & shared assets in view=all, only private in view=mine
    const ownerAssetsAll = (await executeSkillContextReadonlyTool(
      appPool,
      ownerCtx,
      "list_tracked_assets",
      {},
      { pinnedView: "all" },
    )) as { assets: Array<{ name: string; visibility: string }> };
    expect(ownerAssetsAll.assets.map((a) => a.name).sort()).toEqual([
      "Owner Private Car",
      "Shared Rental Flat",
    ]);

    // 2. Member B NEVER sees Owner A's private vehicle in view=all, view=ours, OR view=mine!
    for (const pinnedView of ["all", "ours", "mine"] as const) {
      const memberAssets = (await executeSkillContextReadonlyTool(
        appPool,
        memberCtx,
        "list_tracked_assets",
        { view: "all" },
        { pinnedView },
      )) as { assets: Array<{ name: string }> };
      expect(
        memberAssets.assets.some((a) => a.name === "Owner Private Car"),
        `Member must NEVER see Owner private asset in view=${pinnedView}`,
      ).toBe(false);
      if (pinnedView === "mine") {
        expect(memberAssets.assets).toHaveLength(0);
      } else {
        expect(memberAssets.assets.map((a) => a.name)).toEqual([
          "Shared Rental Flat",
        ]);
      }
    }

    // 3. Rebalance context: Member B sees ONLY Shared Family Plan & Shared Family Portfolio
    //    AND verifies real multi-currency market valuation (6 open USD units * $300 * 4 PLN/USD = 720000 PLN,
    //    NOT zeroed out by the profitable partial sell!) + explicit missingPrices flag for UNPRICEDX.
    const memberRebalance = (await executeSkillContextReadonlyTool(
      appPool,
      memberCtx,
      "get_portfolio_rebalance_context",
      {},
      { pinnedView: "all" },
    )) as {
      baseCurrency: string;
      incompleteValuation: boolean;
      missingPrices: Array<{ symbol: string; reason: string }>;
      plans: Array<{
        name: string;
        incompleteValuation: boolean;
        rebalanceTargets: Array<{
          id: string;
          current: string;
          currency: string;
          valuationStatus: string;
        }>;
      }>;
      portfolios: Array<{
        name: string;
        marketValueBaseMinor: string | null;
        valuationStatus: string;
      }>;
    };
    expect(memberRebalance.baseCurrency).toBe("PLN");
    expect(memberRebalance.incompleteValuation).toBe(true);
    expect(
      memberRebalance.missingPrices.some(
        (m) => m.symbol === "UNPRICEDX" && m.reason === "missing_quote",
      ),
    ).toBe(true);
    expect(memberRebalance.plans.map((p) => p.name)).toEqual([
      "Shared Family Plan",
    ]);
    const etfTarget = memberRebalance.plans[0]!.rebalanceTargets.find(
      (t) => t.id === "etf",
    );
    expect(etfTarget?.current).toBe("720000");
    expect(etfTarget?.currency).toBe("PLN");
    expect(etfTarget?.valuationStatus).toBe("market");
    const eqTarget = memberRebalance.plans[0]!.rebalanceTargets.find(
      (t) => t.id === "equity",
    );
    expect(eqTarget?.valuationStatus).toBe("missing_valuation");
    expect(
      memberRebalance.portfolios.some((p) => p.name === "Owner Secret IKE"),
    ).toBe(false);
    expect(memberRebalance.portfolios.map((p) => p.name)).toEqual([
      "Shared Family Portfolio",
    ]);
    expect(memberRebalance.portfolios[0]?.marketValueBaseMinor).toBe("720000");
    expect(memberRebalance.portfolios[0]?.valuationStatus).toBe("partial");

    // 4. FIRE planning context: Member B NEVER sees Owner A's private IKE portfolio; savedAssumptions allowlisted;
    //    multi-currency market value (720000 PLN) + missing SEK/PLN FX + missing UNPRICEDX price explicitly flagged.
    const memberFire = (await executeSkillContextReadonlyTool(
      appPool,
      memberCtx,
      "get_fire_planning_context",
      {},
      { pinnedView: "all" },
    )) as {
      ownerOccupiedHomeExcluded: boolean;
      incompleteValuation: boolean;
      missingPrices: Array<{ symbol: string; reason: string }>;
      missingFxCurrencies: string[];
      savedAssumptions: Record<string, unknown>;
      fireAccounts: Array<{
        label: string;
        kind: string;
        source: string;
        valueMinor: string | null;
        currency: string;
        valuationStatus: string;
      }>;
    };
    expect(memberFire.ownerOccupiedHomeExcluded).toBe(true);
    expect(memberFire.incompleteValuation).toBe(true);
    expect(memberFire.missingFxCurrencies).toContain("SEK/PLN");
    expect(
      memberFire.missingPrices.some((m) => m.symbol === "UNPRICEDX"),
    ).toBe(true);
    expect(memberFire.savedAssumptions).toEqual({ withdrawalBps: 400 });
    expect("secretNote" in memberFire.savedAssumptions).toBe(false);
    expect(
      memberFire.fireAccounts.some((a) => a.label === "Owner Secret IKE"),
    ).toBe(false);
    const sharedPortFire = memberFire.fireAccounts.find(
      (a) => a.label === "Shared Family Portfolio",
    );
    expect(sharedPortFire?.valueMinor).toBe("720000");
    expect(sharedPortFire?.currency).toBe("PLN");
    expect(sharedPortFire?.valuationStatus).toBe("partial");
    const sekBankFire = memberFire.fireAccounts.find(
      (a) => a.label === "Shared SEK Account",
    );
    expect(sekBankFire?.valueMinor).toBeNull();
    expect(sekBankFire?.valuationStatus).toBe("missing_fx");

    // 4b (Wave T5a RLS/View Isolation): Owner A in pinnedView='ours' MUST NOT receive ANY of Owner A's own
    // private accounts, private portfolios, private bonds, private properties, or private FIRE assumptions!
    const ownerOursAssets = (await executeSkillContextReadonlyTool(
      appPool,
      ownerCtx,
      "list_tracked_assets",
      { view: "all" }, // even if model requests view='all', pinnedView='ours' must win!
      { pinnedView: "ours" },
    )) as { assets: Array<{ name: string; visibility: string }> };
    expect(ownerOursAssets.assets.map((a) => a.name)).toEqual([
      "Shared Rental Flat",
    ]);
    expect(
      ownerOursAssets.assets.some((a) => a.visibility === "private"),
    ).toBe(false);

    const ownerOursRebalance = (await executeSkillContextReadonlyTool(
      appPool,
      ownerCtx,
      "get_portfolio_rebalance_context",
      { view: "all" },
      { pinnedView: "ours" },
    )) as {
      plans: Array<{ name: string; visibility: string }>;
      portfolios: Array<{ name: string; visibility: string }>;
    };
    expect(ownerOursRebalance.plans.map((p) => p.name)).toEqual([
      "Shared Family Plan",
    ]);
    expect(ownerOursRebalance.portfolios.map((p) => p.name)).toEqual([
      "Shared Family Portfolio",
    ]);
    expect(
      ownerOursRebalance.portfolios.some((p) => p.name === "Owner Secret IKE"),
    ).toBe(false);

    const ownerOursFire = (await executeSkillContextReadonlyTool(
      appPool,
      ownerCtx,
      "get_fire_planning_context",
      { view: "all" },
      { pinnedView: "ours" },
    )) as {
      savedAssumptions: Record<string, unknown>;
      fireAccounts: Array<{ label: string; source: string; visibility: string }>;
    };
    expect(ownerOursFire.savedAssumptions).toEqual({ withdrawalBps: 400 });
    expect(
      ownerOursFire.fireAccounts.some((a) => a.label === "Owner Private Cash"),
    ).toBe(false);
    expect(
      ownerOursFire.fireAccounts.some((a) => a.label === "Owner Secret IKE"),
    ).toBe(false);
    expect(
      ownerOursFire.fireAccounts.some((a) => a.source === "treasury_bonds"),
    ).toBe(false);
    expect(
      ownerOursFire.fireAccounts.some((a) => a.visibility === "private"),
    ).toBe(false);

    // 5. Module gating: disabling asset_costs hides list_tracked_assets cleanly
    await withScope(
      ownerCtx,
      async (tx) => {
        await setEnabledModules(tx, [
          "household",
          "investments_net_worth",
          "portfolio_planning",
          "ai_assistant",
        ]);
        const avail = await availableSkillContextReadonlyTools(tx, ownerCtx);
        expect(avail).not.toContain("list_tracked_assets");
        expect(avail).toContain("get_portfolio_rebalance_context");
        expect(avail).toContain("get_fire_planning_context");
      },
      { pool: appPool },
    );

    await expect(
      executeSkillContextReadonlyTool(
        appPool,
        ownerCtx,
        "list_tracked_assets",
        {},
        { pinnedView: "all" },
      ),
    ).rejects.toThrow();
  });
});
