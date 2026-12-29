import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ASSISTANT_ALLOWED_SCREEN_IDS } from "../../packages/contracts/src/http.js";
import {
  buildDeterministicImpactSummary,
  parseTresoLocalCommand,
} from "../../packages/core/src/index.js";
import {
  buildHistoryPayload,
  createTresoChatStore,
  sharedTresoChatStore,
} from "../../apps/web/src/treso/tresoChatStore.js";
import {
  emitSessionClear,
  emitSessionUserChange,
} from "../../apps/web/src/sessionBus.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const IDS = {
  user: "11111111-1111-4111-8111-111111111111",
  workspace: "22222222-2222-4222-8222-222222222222",
  privateScope: "33333333-3333-4333-8333-333333333333",
  sharedScope: "44444444-4444-4444-8444-444444444444",
  privateAcc: "55555555-5555-4555-8555-555555555555",
  sharedAcc: "66666666-6666-4666-8666-666666666666",
  privateCat: "77777777-7777-4777-8777-777777777777",
  sharedCat: "88888888-8888-4888-8888-888888888888",
  proposal: "99999999-9999-4999-8999-999999999999",
} as const;

const WEB_MODULES_DIR = path.join(REPO_ROOT, "apps/web/node_modules");

function createTinyPngBytes() {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
}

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
    { UiPrivacyProvider },
  ] = await Promise.all([
    import(path.join(WEB_MODULES_DIR, "react/index.js")),
    import(path.join(WEB_MODULES_DIR, "react-dom/server.node.js")),
    import(path.join(WEB_MODULES_DIR, "i18next/dist/esm/i18next.js")),
    import(path.join(WEB_MODULES_DIR, "react-i18next/dist/es/index.js")),
    import(path.join(WEB_MODULES_DIR, "@tanstack/react-query/build/modern/index.js")),
    import(path.join(REPO_ROOT, "packages/ui/src/privacy.tsx")),
  ]);

  const plCore = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "apps/web/src/locales/pl/core.json"), "utf8"),
  );
  const plAi = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "apps/web/src/locales/pl/ai.json"), "utf8"),
  );

  const createTestI18n = () => {
    const inst = i18nextMod.default.createInstance();
    void inst.init({
      lng: "pl",
      fallbackLng: "pl",
      defaultNS: "translation",
      ns: ["translation"],
      resources: {
        pl: {
          translation: { ...plCore, ...plAi },
        },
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
    UiPrivacyProvider,
    createTestI18n,
  };
}

describe("Wave T1 · Pure & UI Security, Privacy, Live Summary, Parser, Context & Guides", () => {
  it("P0-7: covers all 44 AppRouteIds in SCREEN_LABEL_KEY_BY_ID, TRESO_SCREEN_METADATA & ASSISTANT_ALLOWED_SCREEN_IDS, strips local signals from AI projection, and allowlists SPA /export while blocking /api/*", async () => {
    const [
      { ROUTE_META_REGISTRY },
      { ALLOWED_ASSISTANT_SCREEN_IDS, projectAssistantContext },
      { resolveTresoNavigationTarget, TRESO_SCREEN_METADATA },
      { isAllowlistedTresoPath, resolveTresoTipActionPath },
      { SCREEN_LABEL_KEY_BY_ID },
    ] = await Promise.all([
      loadWebModule<{ ROUTE_META_REGISTRY: Readonly<Record<string, unknown>> }>(
        "apps/web/src/routeMeta.ts",
      ),
      loadWebModule<{
        ALLOWED_ASSISTANT_SCREEN_IDS: readonly string[];
        projectAssistantContext: (ctx: Record<string, unknown>) => Record<string, unknown> | undefined;
      }>("apps/web/src/treso/context/contextProjection.ts"),
      loadWebModule<{
        resolveTresoNavigationTarget: (target: Record<string, unknown>) => string | null;
        TRESO_SCREEN_METADATA: Readonly<Record<string, unknown>>;
      }>("apps/web/src/treso/context/screenRegistry.ts"),
      loadWebModule<{
        isAllowlistedTresoPath: (raw: string) => boolean;
        resolveTresoTipActionPath: (action: Record<string, unknown>) => string | null;
      }>("apps/web/src/treso/selectTips.ts"),
      loadWebModule<{
        SCREEN_LABEL_KEY_BY_ID: Readonly<Record<string, string>>;
      }>("apps/web/src/treso/TresoChat.tsx"),
    ]);

    const allRouteIds = Object.keys(ROUTE_META_REGISTRY).sort();
    expect(allRouteIds).toHaveLength(44);

    expect(Object.keys(SCREEN_LABEL_KEY_BY_ID).sort()).toEqual(allRouteIds);
    expect(Object.keys(TRESO_SCREEN_METADATA).sort()).toEqual(allRouteIds);
    expect([...ASSISTANT_ALLOWED_SCREEN_IDS].sort()).toEqual(allRouteIds);
    expect([...ALLOWED_ASSISTANT_SCREEN_IDS].sort()).toEqual(allRouteIds);

    // Safe AI projection v2 for valuations, connections, accountant_pack — projects ONLY valid (screenId, subTab) pairs and strictly strips realSignals & entityHint!
    for (const screenId of ["valuations", "connections", "accountant_pack"] as const) {
      const projected = projectAssistantContext({
        screenId,
        view: "mine",
        periodPreset: "this_month",
        subTab: "needs_update",
        realSignals: ["missing_valuations", "jdg_negative_available"],
        entityHint: "ppk",
      });
      if (screenId === "valuations") {
        expect(projected).toEqual({
          screenId,
          subTab: "needs_update",
          periodPreset: "this_month",
          view: "mine",
        });
      } else {
        expect(projected).toEqual({
          screenId,
          periodPreset: "this_month",
          view: "mine",
        });
        expect("subTab" in (projected ?? {})).toBe(false);
      }
      expect("realSignals" in (projected ?? {})).toBe(false);
      expect("entityHint" in (projected ?? {})).toBe(false);
    }

    // Unknown/future route omits screenContext safely instead of spoofing "dashboard"
    expect(projectAssistantContext({ screenId: "unknown_future_route", view: "all" })).toBeUndefined();

    // SPA /export is allowlisted while /api/*, /auth/*, /export/* downloads, returnUrl & external URLs stay blocked
    expect(isAllowlistedTresoPath("/export")).toBe(true);
    expect(isAllowlistedTresoPath("/business/accountant")).toBe(true);
    expect(isAllowlistedTresoPath("/api/v1/export")).toBe(false);
    expect(isAllowlistedTresoPath("/api/v1/accounts")).toBe(false);
    expect(isAllowlistedTresoPath("/auth/login")).toBe(false);
    expect(isAllowlistedTresoPath("/export/download")).toBe(false);
    expect(isAllowlistedTresoPath("/transactions?returnUrl=https://evil.example")).toBe(false);
    expect(isAllowlistedTresoPath("//evil.example")).toBe(false);
    expect(isAllowlistedTresoPath("https://evil.example")).toBe(false);
    expect(isAllowlistedTresoPath("javascript:alert(1)")).toBe(false);

    // Typed navigation targets resolve safely
    expect(resolveTresoNavigationTarget({ kind: "screen", screenId: "export" })).toBe("/export");
    expect(resolveTresoNavigationTarget({ kind: "tax_tab", tab: "oki" })).toBe("/tax?tab=oki");
    expect(resolveTresoNavigationTarget({ kind: "business_tab", tab: "accountant" })).toBe("/business/accountant");
    expect(
      resolveTresoTipActionPath({
        label: "Backup",
        target: { kind: "screen", screenId: "export" },
      }),
    ).toBe("/export");
  });

  it("T1 Parser: fixes prefix currencies ('USD 15 kawa'), ambiguous single-separator '1,234', multi-word accounts, case-insensitive prepositions, and transfer 'z ... do ...'", () => {
    const opts = { today: "2026-12-27", baseCurrency: "PLN", locale: "pl" };

    expect(parseTresoLocalCommand("USD 15 kawa", opts)).toEqual({
      kind: "expense",
      amountMinor: "1500",
      currency: "USD",
      payee: "kawa",
      bookedOn: "2026-12-27",
      accountHint: null,
    });
    expect(parseTresoLocalCommand("+EUR 20 premia", opts)).toEqual({
      kind: "income",
      amountMinor: "2000",
      currency: "EUR",
      payee: "premia",
      bookedOn: "2026-12-27",
      accountHint: null,
    });
    expect(parseTresoLocalCommand("-USD 12,50 lunch", opts)).toEqual({
      kind: "expense",
      amountMinor: "1250",
      currency: "USD",
      payee: "lunch",
      bookedOn: "2026-12-27",
      accountHint: null,
    });
    // Conflicting prefix + suffix currency -> ambiguous
    expect(parseTresoLocalCommand("USD 15 EUR kawa", opts).kind).toBe("ambiguous");

    // Ambiguous single-separator 3-digit fractions in scale=2 currencies -> ambiguous (no silent 1234.00 guess)
    expect(parseTresoLocalCommand("1,234 kawa", opts).kind).toBe("ambiguous");
    expect(parseTresoLocalCommand("1.234 kawa", opts).kind).toBe("ambiguous");
    // Unambiguous formats & 0-decimal currency stay valid
    expect(parseTresoLocalCommand("1,234 JPY ramen", opts)).toMatchObject({
      kind: "expense",
      amountMinor: "1234",
      currency: "JPY",
      payee: "ramen",
    });
    expect(parseTresoLocalCommand("1,250.50 kawa", opts)).toMatchObject({
      kind: "expense",
      amountMinor: "125050",
      currency: "PLN",
    });

    // Multi-word accounts & case-insensitive prepositions
    expect(parseTresoLocalCommand("50 kawa z Konto Główne", opts)).toEqual({
      kind: "expense",
      amountMinor: "5000",
      currency: "PLN",
      payee: "kawa",
      bookedOn: "2026-12-27",
      accountHint: "Konto Główne",
    });
    expect(parseTresoLocalCommand("20 Kawa OD PKO", opts)).toEqual({
      kind: "expense",
      amountMinor: "2000",
      currency: "PLN",
      payee: "Kawa",
      bookedOn: "2026-12-27",
      accountHint: "PKO",
    });
    // Transfer strips leading "z" from source hint
    expect(parseTresoLocalCommand("przelew 20 z PKO do ING", opts)).toEqual({
      kind: "transfer",
      amountMinor: "2000",
      currency: "PLN",
      fromAccountHint: "PKO",
      toAccountHint: "ING",
      bookedOn: "2026-12-27",
    });
  });

  it("P0-4: enforces MessageDisclosure='local_only' exclusion from buildHistoryPayload and mount-independent global session reset on sharedTresoChatStore", async () => {
    const store = createTresoChatStore();
    store.bindScope({
      userId: IDS.user,
      workspaceId: IDS.workspace,
      view: "all",
      aiSettingsRevision: "1",
      providerSignature: "openai:api.openai.com:gpt-4.1:true",
    });
    store.appendMessage({
      id: "m1",
      role: "user",
      content: "Ile wydałem na kawę?",
      createdAt: "2026-12-27T10:00:00Z",
      disclosure: "assistant_allowed",
    });
    store.appendMessage({
      id: "m2",
      role: "user",
      content: "Załączono paragon: apteka-prywatna.jpg",
      createdAt: "2026-12-27T10:01:00Z",
      disclosure: "local_only",
    });
    store.appendMessage({
      id: "m3",
      role: "assistant",
      content: "Paragon przygotowany lokalnie",
      createdAt: "2026-12-27T10:01:01Z",
      disclosure: "local_only",
    });
    store.appendMessage({
      id: "m4",
      role: "assistant",
      content: "W grudniu wydałeś 120 PLN.",
      createdAt: "2026-12-27T10:02:00Z",
      disclosure: "assistant_allowed",
    });

    const history = buildHistoryPayload(store.getSnapshot().messages);
    expect(history).toEqual([
      { role: "user", content: "Ile wydałem na kawę?" },
      { role: "assistant", content: "W grudniu wydałeś 120 PLN." },
    ]);
    expect(JSON.stringify(history)).not.toContain("apteka-prywatna");

    // Mount-independent global reset via session broadcasts (ZERO mounted hooks/drawers!)
    sharedTresoChatStore.bindScope({
      userId: IDS.user,
      workspaceId: IDS.workspace,
      view: "all",
      aiSettingsRevision: "1",
      providerSignature: "openai:api.openai.com:gpt-4.1:true",
    });
    sharedTresoChatStore.appendMessage({
      id: "global-1",
      role: "user",
      content: "Poufne pytanie",
      createdAt: "2026-12-27T10:05:00Z",
    });
    expect(sharedTresoChatStore.getSnapshot().messages).toHaveLength(1);
    emitSessionClear("manual");
    expect(sharedTresoChatStore.getSnapshot().messages).toHaveLength(0);
    expect(sharedTresoChatStore.getSnapshot().scopeKey).toBeNull();

    // User switch also wipes even with zero mounted hooks
    sharedTresoChatStore.bindScope({
      userId: IDS.user,
      workspaceId: IDS.workspace,
      view: "mine",
      aiSettingsRevision: "1",
      providerSignature: "openai:api.openai.com:gpt-4.1:true",
    });
    sharedTresoChatStore.appendMessage({
      id: "global-2",
      role: "user",
      content: "Drugie pytanie",
      createdAt: "2026-12-27T10:06:00Z",
    });
    emitSessionUserChange("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(sharedTresoChatStore.getSnapshot().messages).toHaveLength(0);
    expect(sharedTresoChatStore.getSnapshot().scopeKey).toBeNull();

    // runChatReceiptAttachment with noAi=true marks messages local_only and passes aiPolicy="local_only"
    const { runChatReceiptAttachment } = await loadWebModule<{
      runChatReceiptAttachment: (p: Record<string, unknown>) => Promise<boolean>;
    }>("apps/web/src/treso/useTresoChat.ts");

    const captured: { formData: FormData | null } = { formData: null };
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/security/csrf")) {
        return new Response(JSON.stringify({ csrfToken: "csrf-t1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/v1/treso/receipt-stage")) {
        captured.formData = init?.body as FormData;
        return new Response(
          JSON.stringify({
            stagedDocumentId: IDS.proposal,
            proposal: {
              id: IDS.proposal,
              workspaceId: IDS.workspace,
              scopeId: IDS.privateScope,
              ownerUserId: IDS.user,
              visibility: "private",
              proposalKind: "propose_receipt_commit",
              status: "pending",
              title: "Receipt",
              rationale: "Local",
              affectedCount: null,
              ruleProposal: null,
              budgetProposal: null,
              goalProposal: null,
              createdByUserId: IDS.user,
              decidedByUserId: null,
              decidedAt: null,
              expiresAt: "2027-01-01T00:00:00Z",
              appliedResourceId: null,
              createdAt: "2026-12-27T10:00:00Z",
              updatedAt: "2026-12-27T10:00:00Z",
              revision: "1",
            },
            candidates: [],
            ocrUsed: false,
            ocrWarningCode: null,
            suggestedMatchCount: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const localStore = createTresoChatStore();
    localStore.bindScope({
      userId: IDS.user,
      workspaceId: IDS.workspace,
      view: "mine",
      aiSettingsRevision: "1",
      providerSignature: "openai:api.openai.com:gpt-4.1:true",
    });
    const sendSpy = vi.fn(async () => true);
    const file = new File([createTinyPngBytes()], "sekretny-paragon.png", {
      type: "image/png",
    });
    const ok = await runChatReceiptAttachment({
      file,
      prompt: "nie wysyłaj do AI",
      view: "mine",
      visibility: "private",
      noAi: true,
      modeBEligible: true,
      store: localStore,
      t: (k: string) => k,
      sendMessage: sendSpy,
      fetchFn: mockFetch as unknown as typeof fetch,
    });
    expect(ok).toBe(true);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(captured.formData?.get("aiPolicy")).toBe("local_only");
    expect(captured.formData?.get("noAi")).toBe("true");
    const localMsgs = localStore.getSnapshot().messages;
    expect(localMsgs).toHaveLength(2);
    expect(localMsgs.every((m) => m.disclosure === "local_only")).toBe(true);
    expect(buildHistoryPayload(localMsgs)).toEqual([]);
  });

  it("P0-1 & P0-2: masks monetary figures & blocks blind Confirm in Privacy Mode, and keeps deterministicSummary live-synced with edited draft", async () => {
    const rt = await getSsrRuntime();
    const {
      ActionPreviewCard,
      createInitialActionDraft,
      buildApprovalOverrides,
      detectChangedDraftFields,
      resolveLiveImpactSummary,
    } = await loadWebModule<{
      ActionPreviewCard: React.ComponentType<Record<string, unknown>>;
      createInitialActionDraft: (...args: unknown[]) => Record<string, unknown>;
      buildApprovalOverrides: (...args: unknown[]) => { ok: true; overrides: Record<string, unknown> } | { ok: false; errorKey: string };
      detectChangedDraftFields: (...args: unknown[]) => ReadonlySet<string>;
      resolveLiveImpactSummary: (p: Record<string, unknown>) => {
        summary: { headline: string; chips: readonly string[] };
        valid: boolean;
        validationErrorKey: string | null;
      };
    }>("apps/web/src/treso/ActionPreviewCard.tsx");
    const { ProposalCard } = await loadWebModule<{
      ProposalCard: React.ComponentType<Record<string, unknown>>;
    }>("apps/web/src/treso/ProposalCard.tsx");
    const { TresoChat } = await loadWebModule<{
      TresoChat: React.ComponentType<Record<string, unknown>>;
    }>("apps/web/src/treso/TresoChat.tsx");
    const { TresoLocalWorkbench } = await loadWebModule<{
      TresoLocalWorkbench: React.ComponentType<Record<string, unknown>>;
    }>("apps/web/src/treso/TresoLocalWorkbench.tsx");
    const { PrivacyModeProvider } = await loadWebModule<{
      PrivacyModeProvider: React.ComponentType<{ initialMasked?: boolean; children?: React.ReactNode }>;
    }>("apps/web/src/treso/PrivacyModeContext.tsx");

    const refData = {
      accounts: [
        { id: IDS.privateAcc, scopeId: IDS.privateScope, visibility: "private", name: "Konto Osobiste", kind: "checking", currency: "PLN" },
        { id: IDS.sharedAcc, scopeId: IDS.sharedScope, visibility: "shared", name: "Konto Wspólne", kind: "checking", currency: "PLN" },
      ],
      categories: [
        { id: IDS.privateCat, scopeId: IDS.privateScope, visibility: "private", name: "Jedzenie", kind: "expense" },
        { id: IDS.sharedCat, scopeId: IDS.sharedScope, visibility: "shared", name: "Zakupy domowe", kind: "expense" },
      ],
      tags: [],
    };

    const txProposal = {
      id: IDS.proposal,
      workspaceId: IDS.workspace,
      scopeId: IDS.privateScope,
      ownerUserId: IDS.user,
      visibility: "private",
      proposalKind: "propose_transaction",
      status: "pending",
      title: "Wydatek: 48,20 PLN Biedronka",
      rationale: "Utwórz wydatek 48,20 zł w Biedronce",
      affectedCount: null,
      ruleProposal: null,
      budgetProposal: null,
      goalProposal: null,
      createdByUserId: IDS.user,
      decidedByUserId: null,
      decidedAt: null,
      expiresAt: "2099-01-01T00:00:00Z",
      appliedResourceId: null,
      createdAt: "2026-12-27T10:00:00Z",
      updatedAt: "2026-12-27T10:00:00Z",
      revision: "1",
      allowVisibilityOverride: true,
      actionPayload: {
        kind: "expense",
        accountId: IDS.privateAcc,
        categoryId: IDS.privateCat,
        amountMinor: "4820",
        currency: "PLN",
        bookedOn: "2026-12-27",
        payee: "Biedronka",
        scopeVisibility: "private",
      },
      deterministicSummary: buildDeterministicImpactSummary(
        "propose_transaction",
        {
          kind: "expense",
          accountId: IDS.privateAcc,
          amountMinor: "4820",
          currency: "PLN",
          bookedOn: "2026-12-27",
          payee: "Biedronka",
        },
        { locale: "pl-PL", baseCurrency: "PLN" },
      ),
    };

    // P0-2: Live deterministic summary recalculates immediately on draft edits & flags invalid draft
    const initialDraft = createInitialActionDraft(txProposal, "PLN", "pl-PL", refData);
    const editedDraft = {
      ...initialDraft,
      amountDecimal: "250,00",
      payee: "Lidl",
      scopeVisibility: "shared",
      accountId: IDS.sharedAcc,
      categoryId: IDS.sharedCat,
    };
    const changed = detectChangedDraftFields("propose_transaction", initialDraft, editedDraft);
    expect(changed.has("amountDecimal")).toBe(true);
    expect(changed.has("payee")).toBe(true);
    expect(changed.has("scopeVisibility")).toBe(true);
    expect(changed.has("accountId")).toBe(true);

    const validOverrides = buildApprovalOverrides(txProposal, editedDraft, "PLN", refData, {
      view: "all",
      workspaceKind: "household",
    });
    expect(validOverrides.ok).toBe(true);

    const liveRes = resolveLiveImpactSummary({
      proposal: txProposal,
      draft: editedDraft,
      canDecide: true,
      liveValidation: validOverrides,
      baseCurrency: "PLN",
      fmtLocale: "pl-PL",
      accountNameById: new Map([[IDS.sharedAcc, "Konto Wspólne"]]),
      accountCurrencyById: new Map([[IDS.sharedAcc, "PLN"]]),
      categoryNameById: new Map([[IDS.sharedCat, "Zakupy domowe"]]),
      tagNameById: new Map(),
    });
    expect(liveRes.valid).toBe(true);
    expect(liveRes.summary.headline).toContain("250");
    expect(liveRes.summary.headline).not.toContain("48,20");
    expect(liveRes.summary.chips.join(" ")).toContain("Lidl");

    // Invalid draft -> valid: false (blocks Confirm & never displays stale amounts)
    const invalidDraft = { ...editedDraft, amountDecimal: "0" };
    const invalidOverrides = buildApprovalOverrides(txProposal, invalidDraft, "PLN", refData, {
      view: "all",
      workspaceKind: "household",
    });
    expect(invalidOverrides.ok).toBe(false);
    const invalidImpact = resolveLiveImpactSummary({
      proposal: txProposal,
      draft: invalidDraft,
      canDecide: true,
      liveValidation: invalidOverrides,
      baseCurrency: "PLN",
      fmtLocale: "pl-PL",
      accountNameById: new Map(),
      accountCurrencyById: new Map(),
      categoryNameById: new Map(),
      tagNameById: new Map(),
    });
    expect(invalidImpact.valid).toBe(false);
    expect(invalidImpact.validationErrorKey).toBe("tresoAction.validation.amountRequired");

    // P0-1: Privacy Mode SSR verification across ActionPreviewCard, LegacyProposalCard, TresoChat, TresoLocalWorkbench
    const i18n = rt.createTestI18n();
    const wrapPrivacy = (node: React.ReactNode) =>
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(PrivacyModeProvider, { initialMasked: true }, node),
      );

    // 1) ActionPreviewCard (transaction + receipt thumbnail)
    const maskedTxHtml = rt.renderToStaticMarkup(
      wrapPrivacy(
        rt.React.createElement(ActionPreviewCard, {
          proposal: txProposal,
          locale: "pl",
          baseCurrency: "PLN",
          view: "all",
          workspaceKind: "household",
          canWrite: true,
          referenceData: refData,
        }),
      ),
    );
    expect(maskedTxHtml).toContain('data-testid="proposal-privacy-gate"');
    expect(maskedTxHtml).toContain('data-testid="proposal-privacy-reveal-btn"');
    expect(maskedTxHtml).toContain('data-testid="proposal-impact-masked"');
    expect(maskedTxHtml).toContain('data-testid="proposal-masked-amount"');
    expect(maskedTxHtml).toContain('data-testid="proposal-privacy-confirm-blocked"');
    expect(maskedTxHtml).not.toContain("48,20");
    // Confirm button MUST be disabled while masked
    expect(maskedTxHtml).toMatch(/<button[^>]*disabled=""[^>]*data-testid="proposal-confirm-btn"/);

    // Receipt thumbnail masked in Privacy Mode (no <img data:image/...>)
    const receiptProposal = {
      ...txProposal,
      proposalKind: "propose_receipt_commit",
      actionPayload: {
        commitMode: "create_transaction",
        vendor: "Apteka",
        totalMinor: "9950",
        currency: "PLN",
        bookedOn: "2026-12-27",
        accountId: IDS.privateAcc,
      },
    };
    const maskedReceiptHtml = rt.renderToStaticMarkup(
      wrapPrivacy(
        rt.React.createElement(ActionPreviewCard, {
          proposal: receiptProposal,
          locale: "pl",
          baseCurrency: "PLN",
          canWrite: true,
          referenceData: refData,
          receiptMeta: {
            thumbnailDataUrl: "data:image/png;base64,iVBORw0KGgo=",
            originalFilename: "recepta-sekretna.png",
          },
        }),
      ),
    );
    expect(maskedReceiptHtml).toContain('data-testid="receipt-thumbnail-masked"');
    expect(maskedReceiptHtml).not.toContain('data-testid="receipt-thumbnail"');
    expect(maskedReceiptHtml).not.toContain("recepta-sekretna.png");
    expect(maskedReceiptHtml).not.toContain("99,50");

    // 2) LegacyProposalCard (budgetProposal without Wave 1 actionPayload/referenceData)
    const legacyBudgetProposal = {
      id: IDS.proposal,
      workspaceId: IDS.workspace,
      scopeId: IDS.privateScope,
      ownerUserId: IDS.user,
      visibility: "private",
      proposalKind: "propose_budget",
      status: "pending",
      title: "Budżet: 1500 PLN",
      rationale: "Limit 1500 PLN",
      affectedCount: null,
      ruleProposal: null,
      budgetProposal: {
        categoryId: IDS.privateCat,
        limitMinor: "150000",
        currency: "PLN",
        month: "2026-12",
        scopeVisibility: "private",
      },
      goalProposal: null,
      createdByUserId: IDS.user,
      decidedByUserId: null,
      decidedAt: null,
      expiresAt: "2099-01-01T00:00:00Z",
      appliedResourceId: null,
      createdAt: "2026-12-27T10:00:00Z",
      updatedAt: "2026-12-27T10:00:00Z",
      revision: "1",
    };
    const legacyHtml = rt.renderToStaticMarkup(
      wrapPrivacy(
        rt.React.createElement(ProposalCard, {
          proposal: legacyBudgetProposal,
          locale: "pl",
          baseCurrency: "PLN",
          canWrite: true,
        }),
      ),
    );
    expect(legacyHtml).toContain('data-testid="proposal-privacy-reveal-btn"');
    expect(legacyHtml).not.toContain("1500");
    expect(legacyHtml).not.toContain("1\u00a0500");
    expect(legacyHtml).toMatch(
      new RegExp(`<button[^>]*disabled=""[^>]*data-testid="proposal-approve-${IDS.proposal}"`),
    );

    // 3) TresoChat masks message bodies and attachment labels under Privacy Mode
    const chatHtml = rt.renderToStaticMarkup(
      wrapPrivacy(
        rt.React.createElement(TresoChat, {
          variant: "drawer",
          locale: "pl",
          baseCurrency: "PLN",
          view: "all",
          screenId: "valuations",
          messages: [
            {
              id: "c1",
              role: "assistant",
              content: "Twoje saldo wynosi 123 456,78 PLN.",
              createdAt: "2026-12-27T10:00:00Z",
              attachmentLabel: "wyciag-tajny.pdf",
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
          providerPill: { kind: "openai", host: "api.openai.com", model: "gpt-4.1", isLocal: false },
          disablingAi: false,
          onSelectSkill: () => {},
          onSendMessage: async () => true,
          onClearConversation: () => {},
          onDisableAi: async () => true,
          onOpenAiSettings: () => {},
        }),
      ),
    );
    expect(chatHtml).toContain('data-testid="treso-chat-msg-masked"');
    expect(chatHtml).not.toContain("123 456,78");
    expect(chatHtml).not.toContain("wyciag-tajny.pdf");

    // 4) TresoLocalWorkbench masks budget percentage & negative forecast warning, and shows strict Mode A local-only badge
    const wbHtml = rt.renderToStaticMarkup(
      wrapPrivacy(
        rt.React.createElement(TresoLocalWorkbench, {
          locale: "pl",
          baseCurrency: "PLN",
          view: "all",
          workspaceKind: "household",
          enabledModules: ["budgets", "receipts_invoices", "subscriptions_cards"],
          canWrite: true,
          referenceData: refData,
          initialReports: [
            {
              id: "r-budget",
              toolName: "get_budget_status",
              view: "all",
              result: {
                currency: "PLN",
                budgets: [
                  {
                    id: "b1",
                    name: "Jedzenie",
                    spentMinor: "84000",
                    effectiveLimitMinor: "100000",
                    usedPercentBps: 8400,
                  },
                ],
              },
            },
            {
              id: "r-forecast",
              toolName: "run_cashflow_forecast",
              view: "all",
              result: {
                currency: "PLN",
                closingBalanceMinor: "-50000",
                lowestBalanceMinor: "-75000",
                hasNegativeClosing: true,
              },
            },
          ],
          onNavigate: () => {},
        }),
      ),
    );
    expect(wbHtml).toContain('data-testid="treso-receipt-local-only-badge"');
    expect(wbHtml).not.toContain("84%");
    expect(wbHtml).not.toContain("840");
    expect(wbHtml).not.toContain("spada poniżej zera");
  });

  it("P0-5 & T1 static integrity: enforces zero silent cross-scope fallback, zero ?q= URL leakage from CommandPalette, and zero hardcoded signals stub in main.tsx", () => {
    const wbSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoLocalWorkbench.tsx"),
      "utf8",
    );
    expect(wbSrc).not.toContain("targetAccounts[0] ?? referenceData.accounts.find");
    expect(wbSrc).not.toContain("expenseCats[0] ?? referenceData.categories.find");
    expect(wbSrc).toContain('aiPolicy: "local_only"');
    expect(wbSrc).toContain("args: { months: 3 }");
    expect(wbSrc).toContain('data-testid="treso-scope-missing-notice"');

    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );
    expect(mainSrc).not.toContain('navigate(`/assistant${q ? `?q=');
    expect(mainSrc).not.toContain('new URLSearchParams(routeSearch).get("q")');
    expect(mainSrc).not.toContain('activeView === "retirement" ? ["missing_payroll"] : []');
    expect(mainSrc).toContain("<TresoContextProvider");
  });

  it("Part B: selectTips v2 ranks deterministically across 6 tiers, hides shortcuts on touch devices, respects Privacy Mode, and TresoDrawer Guide intent makes 0 financial/AI requests", async () => {
    const [
      { isTresoSignalId, SENSITIVE_PRIVACY_SIGNALS, TRESO_SIGNAL_IDS },
      { searchCatalogTips, selectTips },
    ] = await Promise.all([
      loadWebModule<{
        isTresoSignalId: (value: string) => boolean;
        SENSITIVE_PRIVACY_SIGNALS: ReadonlySet<string>;
        TRESO_SIGNAL_IDS: readonly string[];
      }>("apps/web/src/treso/context/signalRegistry.ts"),
      loadWebModule<{
        searchCatalogTips: (
          query: string,
          catalog: Record<string, unknown>,
          dismissed: ReadonlySet<string>,
        ) => readonly { readonly id: string }[];
        selectTips: (
          screenId: string,
          signals: ReadonlySet<string>,
          catalog: Record<string, unknown>,
          dismissed: ReadonlySet<string>,
          options?: Record<string, unknown>,
        ) => readonly { readonly id: string }[];
      }>("apps/web/src/treso/selectTips.ts"),
    ]);

    expect(TRESO_SIGNAL_IDS.length).toBeGreaterThanOrEqual(60);
    expect(isTresoSignalId("missing_payroll")).toBe(true);
    expect(isTresoSignalId("not_a_real_signal")).toBe(false);
    expect(SENSITIVE_PRIVACY_SIGNALS.has("jdg_negative_available")).toBe(true);

    const catalog = {
      locale: "pl",
      version: "2",
      tips: [
        {
          id: "global-shortcuts",
          screenIds: ["*"],
          desktopOnly: true,
          priority: 40,
          title: "Skróty klawiszowe ⌘K",
          body: "Użyj skrótów.",
        },
        {
          id: "related-tip",
          screenIds: ["investments"],
          relatedScreens: ["tax_report"],
          priority: 90,
          title: "Inwestycje powiązane",
          body: "Powiązany poradnik.",
        },
        {
          id: "tax-screen-general",
          screenIds: ["tax_report"],
          priority: 80,
          title: "Raport podatkowy",
          body: "Ogólny opis.",
        },
        {
          id: "tax-oki-subtab",
          screenIds: ["tax_report"],
          subTabs: ["oki"],
          priority: 70,
          title: "Podsumowanie OKI",
          body: "Opis zakładki OKI.",
        },
        {
          id: "tax-oki-signal",
          screenIds: ["tax_report"],
          subTabs: ["oki"],
          requiredSignals: ["oki_valuation_gap"],
          priority: 60,
          title: "Luka wycen OKI",
          body: "Uzupełnij brakujące ceny.",
        },
        {
          id: "tax-pit-only",
          screenIds: ["tax_report"],
          subTabs: ["pit38"],
          priority: 99,
          title: "Tylko PIT-38",
          body: "Opis PIT-38.",
        },
        {
          id: "jdg-negative-alert",
          screenIds: ["business"],
          requiredSignals: ["jdg_negative_available"],
          priority: 100,
          title: "Ujemna dostępna gotówka",
          body: "Rezerwy przekraczają saldo.",
        },
        {
          id: "jdg-general",
          screenIds: ["business"],
          priority: 50,
          title: "Rezerwy ZUS i księgowa",
          body: "Zarządzaj rezerwami dla księgowej.",
        },
      ],
    };

    // 6-tier ranking on tax_report + subTab=oki + signal=oki_valuation_gap + touch device
    const ranked = selectTips(
      "tax_report",
      new Set(["oki_valuation_gap"]),
      catalog,
      new Set(),
      { subTab: "oki", isTouchDevice: true },
    );
    expect(ranked.map((t) => t.id)).toEqual([
      "tax-oki-signal", // Tier 5: signal + screen + subTab
      "tax-oki-subtab", // Tier 3: screen + subTab
      "tax-screen-general", // Tier 2: screen
      "related-tip", // Tier 1: relatedScreens
      // tax-pit-only excluded (wrong subTab), global-shortcuts excluded (touch device!)
    ]);

    // Privacy Mode suppresses sensitive distress signals
    const businessPrivacy = selectTips(
      "business",
      new Set(["jdg_negative_available"]),
      catalog,
      new Set(),
      { privacyMasked: true },
    );
    expect(businessPrivacy.map((t) => t.id)).not.toContain("jdg-negative-alert");
    expect(businessPrivacy.map((t) => t.id)).toContain("jdg-general");

    // Diacritic-insensitive Polish search ("ksiegowa" matches "księgowej")
    const searched = searchCatalogTips("ksiegowa", catalog, new Set());
    expect(searched.map((t) => t.id)).toContain("jdg-general");

    // TresoDrawer opened directly with guide intent (PPK) makes ZERO financial & ZERO AI fetch calls
    const rt = await getSsrRuntime();
    const { TresoDrawer } = await loadWebModule<{
      TresoDrawer: React.ComponentType<Record<string, unknown>>;
    }>("apps/web/src/treso/TresoDrawer.tsx");
    const { PrivacyModeProvider } = await loadWebModule<{
      PrivacyModeProvider: React.ComponentType<{ children?: React.ReactNode }>;
    }>("apps/web/src/treso/PrivacyModeContext.tsx");
    const {
      TresoContextProvider,
      sanitizeSignals,
      sanitizeSafeToken,
    } = await loadWebModule<{
      TresoContextProvider: React.ComponentType<Record<string, unknown>>;
      sanitizeSignals: (
        raw: readonly string[] | undefined,
        dataState: "idle" | "loading" | "ready" | "error",
      ) => ReadonlySet<string>;
      sanitizeSafeToken: (raw: string | null | undefined) => string | null;
    }>("apps/web/src/treso/context/TresoContextProvider.tsx");

    // Defensive TresoContextProvider invariant: API != 2xx / loading / idle MUST NEVER emit false day0_no_accounts
    expect(sanitizeSignals(["day0_no_accounts"], "error").has("day0_no_accounts")).toBe(false);
    expect(sanitizeSignals(["day0_no_accounts"], "loading").has("day0_no_accounts")).toBe(false);
    expect(sanitizeSignals(["day0_no_accounts"], "idle").has("day0_no_accounts")).toBe(false);
    expect(sanitizeSignals(["day0_no_accounts"], "ready").has("day0_no_accounts")).toBe(true);
    // Rejects arbitrary amounts / PII in entityHint/subTab tokens
    expect(sanitizeSafeToken("Jan Kowalski 5000 PLN")).toBeNull();
    expect(sanitizeSafeToken("pit38")).toBe("pit38");

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const qc = new rt.QueryClient();
    const i18n = rt.createTestI18n();
    const guideHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.QueryClientProvider,
        { client: qc },
        rt.React.createElement(
          rt.I18nextProvider,
          { i18n },
          rt.React.createElement(
            PrivacyModeProvider,
            null,
            rt.React.createElement(
              TresoContextProvider,
              {
                sessionEpoch: 1,
                userId: IDS.user,
                workspaceId: IDS.workspace,
                view: "all",
                screenId: "retirement",
              },
              rt.React.createElement(TresoDrawer, {
                open: true,
                onOpenChange: () => {},
                screenId: "retirement",
                locale: "pl",
                userId: IDS.user,
                workspaceId: IDS.workspace,
                view: "all",
                baseCurrency: "PLN",
                aiAssistantEnabled: true,
                openIntent: {
                  kind: "guide",
                  requestId: 1,
                  target: { tipId: "ret-ppk-calm", screenId: "retirement" },
                },
                dismissedTipIds: [],
                muted: false,
                onDismissTip: () => {},
                onResetDismissedTips: () => {},
                onToggleMuted: () => {},
                onNavigate: () => {},
              }),
            ),
          ),
        ),
      ),
    );

    expect(guideHtml).toContain('data-testid="treso-tips-list"');
    expect(guideHtml).toContain('data-testid="treso-search-input"');
    // PPK topic MUST NOT be pasted into search input!
    expect(guideHtml).not.toContain('value="PPK"');
    // Zero financial or AI HTTP requests fired!
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
