import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { buildCommandDestinations } from "../../apps/web/src/lib/commandPaletteModel.js";
import { buildNavigationModel } from "../../apps/web/src/lib/navConfig.js";
import { createTresoriumQueryClient } from "../../apps/web/src/queryClient.js";
import { ROUTE_META_REGISTRY } from "../../apps/web/src/routeMeta.js";
import type { AiProposalViewDto } from "../../apps/web/src/treso/tresoChatStore.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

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

function makeProposal(
  overrides: Partial<AiProposalViewDto>,
): AiProposalViewDto {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    scopeId: "33333333-3333-4333-8333-333333333333",
    ownerUserId: "44444444-4444-4444-8444-444444444444",
    visibility: "shared",
    proposalKind: "propose_rule",
    status: "pending",
    title: "Reguła Biedronka -> Zakupy",
    rationale: "Powtarzające się zakupy spożywcze",
    affectedCount: 4,
    ruleProposal: {
      pattern: "Biedronka",
      matchField: "payee",
      categoryId: "55555555-5555-4555-8555-555555555555",
      priority: 100,
      scopeVisibility: "shared",
    },
    budgetProposal: null,
    goalProposal: null,
    createdByUserId: "44444444-4444-4444-8444-444444444444",
    decidedByUserId: null,
    decidedAt: null,
    expiresAt: "2026-12-31T23:59:59.000Z",
    appliedResourceId: null,
    createdAt: "2026-12-24T10:00:00.000Z",
    updatedAt: "2026-12-24T10:00:00.000Z",
    revision: "1",
    ...overrides,
  };
}

describe("Task 24: Inline Interactive Proposal Cards, [Edytuj] Handoff & Sidebar Consolidation", () => {
  it("maps proposals into prefill payloads, approves + invalidates TanStack Query caches, and supersedes raw pending proposals on manual save without mutating ai_proposals directly", async () => {
    const {
      approveProposalAndInvalidate,
      buildBudgetPrefillFromProposal,
      buildGoalPrefillFromProposal,
      buildRulePrefillFromProposal,
      invalidateProposalDomainCaches,
      resolveProposalEditorRoute,
      supersedeProposalAfterManualSave,
    } = await import("../../apps/web/src/treso/proposalHandoff.js");

    // 1. Rule prefill (payee & both)
    const ruleProposal = makeProposal({});
    const rulePrefill = buildRulePrefillFromProposal(ruleProposal);
    expect(rulePrefill).toEqual({
      proposalId: ruleProposal.id,
      name: "Reguła Biedronka -> Zakupy",
      priority: 100,
      visibility: "shared",
      categoryId: "55555555-5555-4555-8555-555555555555",
      filterPayee: "Biedronka",
      filterTitle: "",
      filterRegex: "",
      filterRegexField: "both",
    });
    expect(resolveProposalEditorRoute("propose_rule")).toBe("/rules");

    const bothRulePrefill = buildRulePrefillFromProposal(
      makeProposal({
        ruleProposal: {
          pattern: "PKP Intercity (Warszawa)",
          matchField: "both",
          categoryId: "55555555-5555-4555-8555-555555555555",
          priority: 90,
          scopeVisibility: "private",
        },
      }),
    );
    expect(bothRulePrefill?.filterPayee).toBe("");
    expect(bothRulePrefill?.filterRegex).toBe("PKP Intercity \\(Warszawa\\)");
    expect(bothRulePrefill?.filterRegexField).toBe("both");

    // 2. Budget prefill (affectedCount: null)
    const budgetProposal = makeProposal({
      proposalKind: "propose_budget",
      title: "Budżet na zakupy",
      affectedCount: null,
      ruleProposal: null,
      budgetProposal: {
        categoryId: "55555555-5555-4555-8555-555555555555",
        limitMinor: "150000",
        currency: "PLN",
        month: "2027-01",
        scopeVisibility: "shared",
      },
    });
    const budgetPrefill = buildBudgetPrefillFromProposal(budgetProposal, "PLN");
    expect(budgetPrefill).toEqual({
      proposalId: budgetProposal.id,
      name: "Budżet na zakupy",
      visibility: "shared",
      limitDecimal: "1500.00",
      startsOn: "2027-01-01",
      categoryId: "55555555-5555-4555-8555-555555555555",
    });
    expect(resolveProposalEditorRoute("propose_budget")).toBe("/budgets");

    // 3. Goal prefill (affectedCount: null)
    const goalProposal = makeProposal({
      proposalKind: "propose_goal",
      title: "Poduszka finansowa",
      affectedCount: null,
      ruleProposal: null,
      goalProposal: {
        name: "Poduszka 2027",
        targetMinor: "2500050",
        currency: "PLN",
        targetOn: "2027-12-31",
        scopeVisibility: "private",
        notes: "Rezerwa na 6 miesięcy",
      },
    });
    const goalPrefill = buildGoalPrefillFromProposal(goalProposal, "PLN");
    expect(goalPrefill).toEqual({
      proposalId: goalProposal.id,
      name: "Poduszka 2027",
      visibility: "private",
      targetDecimal: "25000.50",
      currency: "PLN",
      targetOn: "2027-12-31",
      notes: "Rezerwa na 6 miesięcy",
    });
    expect(resolveProposalEditorRoute("propose_goal")).toBe("/goals");

    // 4. Approve calls approve endpoint & invalidates TanStack Query caches for rules/budgets/goals/dashboard
    const qc = createTresoriumQueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    qc.setQueryData(["financial", "ws-1", "all", "dashboard-summary"], { ok: true });
    qc.setQueryData(["financial", "u-1", "ws-1", "all", "budgets"], { ok: true });
    qc.setQueryData(["financial", "u-1", "ws-1", "all", "rules"], { ok: true });

    const approvedDto = makeProposal({
      ...budgetProposal,
      status: "approved",
      appliedResourceId: "99999999-9999-4999-8999-999999999999",
    });
    const calls: Array<{ url: string; method: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url === "/api/security/csrf") {
        return new Response(JSON.stringify({ csrfToken: "csrf-123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/approve")) {
        return new Response(
          JSON.stringify({
            proposal: approvedDto,
            appliedResourceId: approvedDto.appliedResourceId,
            appliedResourceKind: "budget",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/reject")) {
        return new Response(
          JSON.stringify({
            proposal: makeProposal({ ...budgetProposal, status: "rejected" }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const approveResult = await approveProposalAndInvalidate(budgetProposal, {
      fetchFn: mockFetch,
      client: qc,
    });
    expect(approveResult.ok).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.url === `/api/v1/assistant/proposals/${budgetProposal.id}/approve`,
      ),
    ).toBe(true);
    expect(invalidateSpy).toHaveBeenCalled();

    // Direct cache invalidation marks dashboard-summary & target domain stale
    await invalidateProposalDomainCaches("propose_rule", qc);
    expect(
      qc.getQueryState(["financial", "ws-1", "all", "dashboard-summary"])
        ?.isInvalidated,
    ).toBe(true);
    expect(
      qc.getQueryState(["financial", "u-1", "ws-1", "all", "rules"])
        ?.isInvalidated,
    ).toBe(true);

    // 5. Superseding after manual edit save calls /reject (ai_proposals stays immutable; never PATCHes ai_proposals)
    calls.length = 0;
    const superseded = await supersedeProposalAfterManualSave(
      budgetProposal.id,
      { fetchFn: mockFetch, client: qc, proposalKind: "propose_budget" },
    );
    expect(superseded).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.url === `/api/v1/assistant/proposals/${budgetProposal.id}/reject`,
      ),
    ).toBe(true);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("renders inline ProposalCard cleanly (omits affectedCount when null, celebrates on approve, hands off [Edytuj]) and wires Rules/Budgets/Goals editors", () => {
    const cardSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/ProposalCard.tsx"),
      "utf8",
    );
    expect(cardSrc).not.toContain("style={{");
    expect(cardSrc).not.toContain("localStorage");
    expect(cardSrc).toContain("proposal-affected-count");
    expect(cardSrc).toContain("proposal.affectedCount !== null");
    expect(cardSrc).toContain("CoinGlintBurst");
    expect(cardSrc).toContain("approveProposalAndInvalidate");
    expect(cardSrc).toContain("proposal-approve-");
    expect(cardSrc).toContain("proposal-edit-");
    expect(cardSrc).toContain("proposal-reject-");

    const drawerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoDrawer.tsx"),
      "utf8",
    );
    expect(drawerSrc).toContain("ProposalCard");
    expect(drawerSrc).toContain("renderProposalCard");

    const assistantSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/Assistant.tsx"),
      "utf8",
    );
    expect(assistantSrc).toContain("ProposalCard");
    expect(assistantSrc).toContain("renderProposalCard");

    for (const file of [
      "apps/web/src/features/Rules.tsx",
      "apps/web/src/features/Budgets.tsx",
      "apps/web/src/features/Goals.tsx",
    ]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(src, `${file} should accept prefillProposal`).toContain(
        "prefillProposal",
      );
      expect(src, `${file} should supersede pending proposal on save`).toContain(
        "supersedeProposalAfterManualSave",
      );
    }
  });

  it("consolidates sidebar navigation (removes separate Asystent AI & Sugestie sidebar items) while preserving /assistant & /suggestions deep links and Cmd+K entries", () => {
    const simpleNav = buildNavigationModel({
      navMode: "simple",
      workspaceKind: "personal",
      enabledModules: ["budgets", "goals", "investments_net_worth", "ai_assistant"],
      onboardingCompleted: true,
    });
    expect(simpleNav.allItemIds).not.toContain("assistant");
    expect(simpleNav.allItemIds).not.toContain("suggestions");

    const fullNav = buildNavigationModel({
      navMode: "full",
      workspaceKind: "personal",
      enabledModules: ["budgets", "goals", "investments_net_worth", "ai_assistant"],
      onboardingCompleted: true,
    });
    expect(fullNav.allItemIds).not.toContain("assistant");
    expect(fullNav.allItemIds).not.toContain("suggestions");

    // Deep links still registered cleanly
    expect(ROUTE_META_REGISTRY.assistant.path).toBe("/assistant");
    expect(ROUTE_META_REGISTRY.suggestions.path).toBe("/suggestions");

    // Command Palette (Cmd+K) still exposes both /assistant and /suggestions
    const cmdDests = buildCommandDestinations({
      enabledModules: ["ai_assistant"],
      workspaceKind: "personal",
    });
    expect(cmdDests.some((d) => d.routeId === "assistant")).toBe(true);
    expect(cmdDests.some((d) => d.routeId === "suggestions")).toBe(true);
  });

  it("synchronizes inline ProposalCard translation keys across all 22 locales", () => {
    const requiredKeys = [
      "affectedCount",
      "approveAction",
      "editAction",
      "rejectAction",
      "approvedTitle",
      "rejectedTitle",
      "editingHintBanner",
    ] as const;

    for (const locale of ALL_22_LOCALES) {
      const jsonPath = path.join(
        REPO_ROOT,
        `apps/web/src/locales/${locale}/ai.json`,
      );
      const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8")) as {
        tresoProposal?: Record<string, unknown>;
      };
      expect(
        parsed.tresoProposal,
        `Missing tresoProposal section in ${locale}/ai.json`,
      ).toBeDefined();
      for (const key of requiredKeys) {
        const val = parsed.tresoProposal?.[key];
        expect(
          typeof val === "string" && val.trim().length > 0,
          `Missing tresoProposal.${key} in ${locale}/ai.json`,
        ).toBe(true);
      }
    }
  });
});
