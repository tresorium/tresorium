import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createTresoriumQueryClient } from "../../apps/web/src/queryClient.js";
import {
  approveProposalAndInvalidate,
  executeTresoCommand,
  executeTresoReport,
  fetchStagedDocumentDataUrl,
} from "../../apps/web/src/treso/proposalHandoff.js";
import type { AiProposalViewDto } from "../../apps/web/src/treso/tresoChatStore.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/**
 * Loads web-workspace ESM/TSX modules dynamically so Vitest executes live React SSR
 * (`renderToStaticMarkup`) while keeping root `tsc --noEmit` (Node-only, no `--jsx`) clean.
 */
async function loadWebModule<T = Record<string, unknown>>(
  repoRelativePath: string,
): Promise<T> {
  const absPath = path.join(REPO_ROOT, repoRelativePath);
  return (await import(absPath)) as T;
}

interface SsrRuntime {
  readonly React: {
    readonly createElement: (
      type: unknown,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ) => unknown;
  };
  readonly renderToStaticMarkup: (element: unknown) => string;
  readonly QueryClientProvider: unknown;
  readonly I18nextProvider: unknown;
  readonly PrivacyModeProvider: unknown;
  readonly createTestI18n: (lang?: "pl" | "en") => {
    readonly t: (key: string, opts?: Record<string, unknown>) => string;
  };
}

let cachedRuntime: SsrRuntime | null = null;

async function getSsrRuntime(): Promise<SsrRuntime> {
  if (cachedRuntime) return cachedRuntime;
  const [reactMod, reactDomServerMod, reactQueryMod, reactI18nMod, i18nMod, privacyMod] =
    await Promise.all([
      loadWebModule<{ default: SsrRuntime["React"] }>(
        "apps/web/node_modules/react/index.js",
      ),
      loadWebModule<{ renderToStaticMarkup: (el: unknown) => string }>(
        "apps/web/node_modules/react-dom/server.js",
      ),
      loadWebModule<{ QueryClientProvider: unknown }>(
        "apps/web/node_modules/@tanstack/react-query/build/modern/index.js",
      ),
      loadWebModule<{ I18nextProvider: unknown }>(
        "apps/web/node_modules/react-i18next/dist/es/index.js",
      ),
      loadWebModule<{
        default: {
          createInstance: () => {
            init: (opts: Record<string, unknown>) => unknown;
            t: (key: string, opts?: Record<string, unknown>) => string;
          };
        };
      }>("apps/web/node_modules/i18next/dist/esm/i18next.js"),
      loadWebModule<{ PrivacyModeProvider: unknown }>(
        "apps/web/src/treso/PrivacyModeContext.tsx",
      ),
    ]);

  const createTestI18n = (lang: "pl" | "en" = "pl") => {
    const coreJson = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, `apps/web/src/locales/${lang}/core.json`),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const aiJson = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, `apps/web/src/locales/${lang}/ai.json`),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const instance = i18nMod.default.createInstance();
    void instance.init({
      lng: lang,
      fallbackLng: lang,
      initImmediate: false,
      resources: {
        [lang]: {
          translation: {
            ...coreJson,
            ...aiJson,
          },
        },
      },
      interpolation: { escapeValue: false },
    });
    return instance;
  };

  cachedRuntime = {
    React: reactMod.default,
    renderToStaticMarkup: reactDomServerMod.renderToStaticMarkup,
    QueryClientProvider: reactQueryMod.QueryClientProvider,
    I18nextProvider: reactI18nMod.I18nextProvider,
    PrivacyModeProvider: privacyMod.PrivacyModeProvider,
    createTestI18n,
  };
  return cachedRuntime;
}

const RAW_UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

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

const IDS = {
  workspace: "11111111-1111-4111-8111-111111111111",
  user: "22222222-2222-4222-8222-222222222222",
  privateScope: "33333333-3333-4333-8333-333333333333",
  sharedScope: "44444444-4444-4444-8444-444444444444",
  privateAccount: "55555555-5555-4555-8555-555555555555",
  sharedAccount: "66666666-6666-4666-8666-666666666666",
  sharedAccount2: "66666666-6666-4666-8666-666666666667",
  privateCategory: "77777777-7777-4777-8777-777777777777",
  sharedCategory: "88888888-8888-4888-8888-888888888888",
  privateTag: "99999999-9999-4999-8999-999999999991",
  sharedTag: "99999999-9999-4999-8999-999999999992",
  stagedDoc: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  existingTx: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  proposalTx: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
  proposalUpdate: "cccccccc-cccc-4ccc-8ccc-ccccccccccc2",
  proposalReceipt: "cccccccc-cccc-4ccc-8ccc-ccccccccccc3",
  proposalRefresh: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4",
} as const;

const SAMPLE_REFERENCE_DATA = {
  accounts: [
    {
      id: IDS.privateAccount,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      name: "Moje konto mBank",
      kind: "checking",
      currency: "PLN",
      archivedAt: null,
    },
    {
      id: IDS.sharedAccount,
      scopeId: IDS.sharedScope,
      visibility: "shared" as const,
      name: "Wspólne konto PKO",
      kind: "checking",
      currency: "PLN",
      archivedAt: null,
    },
    {
      id: IDS.sharedAccount2,
      scopeId: IDS.sharedScope,
      visibility: "shared" as const,
      name: "Wspólne oszczędnościowe",
      kind: "savings",
      currency: "PLN",
      archivedAt: null,
    },
  ],
  categories: [
    {
      id: IDS.privateCategory,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      name: "Kawa prywatna",
      kind: "expense" as const,
      archivedAt: null,
    },
    {
      id: IDS.sharedCategory,
      scopeId: IDS.sharedScope,
      visibility: "shared" as const,
      name: "Zakupy domowe",
      kind: "expense" as const,
      archivedAt: null,
    },
  ],
  tags: [
    {
      id: IDS.privateTag,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      name: "PrywatnyTag",
      color: "emerald",
    },
    {
      id: IDS.sharedTag,
      scopeId: IDS.sharedScope,
      visibility: "shared" as const,
      name: "DomowyTag",
      color: "sky",
    },
  ],
};

interface ActionPreviewCardModule {
  readonly ActionPreviewCard: unknown;
  readonly createInitialActionDraft: (
    proposal: AiProposalViewDto,
    baseCurrency: string,
    fmtLocale: string,
    referenceData?: {
      readonly accounts: ReadonlyArray<{
        readonly id: string;
        readonly scopeId: string;
        readonly visibility: "private" | "shared";
        readonly name: string;
        readonly kind: string;
        readonly currency: string;
        readonly archivedAt?: string | null;
      }>;
      readonly categories: typeof SAMPLE_REFERENCE_DATA.categories;
      readonly tags: typeof SAMPLE_REFERENCE_DATA.tags;
    },
  ) => Record<string, unknown>;
  readonly applyScopeVisibilityToggle: (
    draft: Record<string, unknown>,
    nextVisibility: "private" | "shared",
    referenceData: typeof SAMPLE_REFERENCE_DATA,
  ) => Record<string, unknown>;
  readonly applyTransactionKindChange: (
    draft: Record<string, unknown>,
    nextKind: "expense" | "income" | "transfer",
  ) => Record<string, unknown>;
  readonly isVisibilityOverrideAllowed: (
    proposal: AiProposalViewDto,
    view: "all" | "mine" | "shared",
    workspaceKind: "personal" | "household",
  ) => boolean;
  readonly filterAccountsByScope: (
    accounts: typeof SAMPLE_REFERENCE_DATA.accounts,
    scopeVisibility: "private" | "shared",
  ) => Array<{ readonly id: string; readonly visibility: string }>;
  readonly filterCategoriesByScope: (
    categories: typeof SAMPLE_REFERENCE_DATA.categories,
    scopeVisibility: "private" | "shared",
    kind?: "expense" | "income" | "transfer",
  ) => Array<{ readonly id: string; readonly visibility: string }>;
  readonly filterTagsByScope: (
    tags: typeof SAMPLE_REFERENCE_DATA.tags,
    scopeVisibility: "private" | "shared",
  ) => Array<{ readonly id: string; readonly visibility: string }>;
  readonly buildApprovalOverrides: (
    proposal: AiProposalViewDto,
    draft: Record<string, unknown>,
    baseCurrency: string,
    referenceData: {
      readonly accounts: ReadonlyArray<{
        readonly id: string;
        readonly scopeId: string;
        readonly visibility: "private" | "shared";
        readonly name: string;
        readonly kind: string;
        readonly currency: string;
        readonly archivedAt?: string | null;
      }>;
      readonly categories: typeof SAMPLE_REFERENCE_DATA.categories;
      readonly tags: typeof SAMPLE_REFERENCE_DATA.tags;
    },
    context?: {
      readonly view?: "all" | "mine" | "shared";
      readonly workspaceKind?: "personal" | "household";
    },
  ) =>
    | { readonly ok: true; readonly overrides: Record<string, unknown> }
    | { readonly ok: false; readonly errorKey: string };
  readonly sanitizeSafeImageDataUrl: (raw: string | null | undefined) => string | null;
  readonly mapProposalActionError: (
    result: {
      readonly ok: boolean;
      readonly statusCode?: number;
      readonly errorCode?: string | null;
      readonly retryAfterSeconds?: number | null;
    },
    t: (key: string, opts?: Record<string, unknown>) => string,
  ) => { readonly kind: "conflict" | "cooldown" | "error"; readonly message: string };
}

function makeWave1Proposal(
  overrides: Partial<AiProposalViewDto>,
): AiProposalViewDto {
  return {
    id: IDS.proposalTx,
    workspaceId: IDS.workspace,
    scopeId: IDS.privateScope,
    ownerUserId: IDS.user,
    visibility: "private",
    proposalKind: "propose_transaction",
    status: "pending",
    sourceMode: "local_command",
    title: "Wydatek: Biedronka",
    rationale: "LLM rationale note should sit below the deterministic impact.",
    affectedCount: null,
    ruleProposal: null,
    budgetProposal: null,
    goalProposal: null,
    actionPayload: {
      kind: "expense",
      accountId: IDS.privateAccount,
      amountMinor: "4820",
      currency: "PLN",
      bookedOn: "2026-12-25",
      payee: "Biedronka",
      categoryId: IDS.privateCategory,
      tagIds: [IDS.privateTag],
      scopeVisibility: "private",
      targetVisibility: "private",
      allowVisibilityOverride: true,
    },
    deterministicSummary: {
      headline: "Wydatek: -48,20 zł",
      chips: [
        "Moje konto mBank",
        "Kawa prywatna",
        "Biedronka",
        "2026-12-25",
        "Prywatne",
      ],
      cautionLevel: "normal",
    },
    reviewPath: "/transactions",
    allowVisibilityOverride: true,
    destructiveHint: false,
    highImpact: false,
    createdByUserId: IDS.user,
    decidedByUserId: null,
    decidedAt: null,
    expiresAt: "2027-12-31T23:59:59.000Z",
    appliedResourceId: null,
    createdAt: "2026-12-25T10:00:00.000Z",
    updatedAt: "2026-12-25T10:00:00.000Z",
    revision: "1",
    ...overrides,
  };
}

function stripTestIdsAndAttributes(html: string): string {
  return html
    .replace(/data-testid="[^"]*"/g, "")
    .replace(/value="[^"]*"/g, "")
    .replace(/id="[^"]*"/g, "")
    .replace(/<[^>]+>/g, " ");
}

describe("Task 6: Frontend Hybrid TresoDrawer, Inline-Editable ActionPreviewCard & 22-Locale Parity", () => {
  it("ActionPreviewCard renders deterministicSummary ABOVE LLM rationale, shows zero raw UUIDs, sends { view, overrides } on Confirm, and routes propose_refresh_free_quotes to /api/v1/treso/proposals/:id/apply-refresh", async () => {
    const rt = await getSsrRuntime();
    const {
      ActionPreviewCard,
      buildApprovalOverrides,
      createInitialActionDraft,
    } = await loadWebModule<ActionPreviewCardModule>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );

    const i18n = rt.createTestI18n("pl");
    const proposal = makeWave1Proposal({ highImpact: true });

    const html = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(
          rt.PrivacyModeProvider,
          null,
          rt.React.createElement(ActionPreviewCard, {
            proposal,
            locale: "pl",
            baseCurrency: "PLN",
            view: "all",
            workspaceKind: "household",
            canWrite: true,
            referenceData: SAMPLE_REFERENCE_DATA,
          }),
        ),
      ),
    );

    // 1. OWASP ASI09: deterministicSummary rendered strictly ABOVE LLM rationale + caution banner
    expect(html).toContain(`data-testid="proposal-card-${proposal.id}"`);
    expect(html).toContain('data-testid="proposal-deterministic-impact"');
    expect(html).toContain('data-testid="proposal-caution-banner"');
    expect(html).toContain('data-testid="proposal-confirm-btn"');
    expect(html).toContain('data-testid="proposal-reject-btn"');
    const impactIdx = html.indexOf('data-testid="proposal-deterministic-impact"');
    const rationaleIdx = html.indexOf(proposal.rationale);
    expect(impactIdx).toBeGreaterThan(-1);
    expect(rationaleIdx).toBeGreaterThan(impactIdx);

    // 2. Zero raw UUIDs anywhere in visible rendered text!
    const visibleText = stripTestIdsAndAttributes(html);
    expect(visibleText.match(RAW_UUID_RE)).toBeNull();
    expect(visibleText).toContain("Moje konto mBank");
    expect(visibleText).toContain("Kawa prywatna");

    // 3. Exact decimal -> minor conversion (zero float drift) + { view, overrides } sent on Confirm
    const draft = createInitialActionDraft(proposal, "PLN", "pl-PL");
    const editedDraft = {
      ...draft,
      amountDecimal: "19,99",
      payee: "Lidl",
    };
    const built = buildApprovalOverrides(
      proposal,
      editedDraft,
      "PLN",
      SAMPLE_REFERENCE_DATA,
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.overrides.amountMinor).toBe("1999");
      expect(built.overrides.payee).toBe("Lidl");
      expect(built.overrides.accountId).toBe(IDS.privateAccount);
    }

    const recordedCalls: Array<{
      url: string;
      method: string;
      body: Record<string, unknown> | null;
    }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const parsedBody =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      recordedCalls.push({ url, method, body: parsedBody });
      if (url === "/api/security/csrf") {
        return new Response(JSON.stringify({ csrfToken: "csrf-ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/approve")) {
        return new Response(
          JSON.stringify({
            proposal: {
              ...proposal,
              status: "approved",
              appliedResourceId: IDS.existingTx,
            },
            appliedResourceId: IDS.existingTx,
            appliedResourceKind: "transaction",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/apply-refresh")) {
        return new Response(
          JSON.stringify({
            proposal: {
              ...proposal,
              id: IDS.proposalRefresh,
              proposalKind: "propose_refresh_free_quotes",
              status: "approved",
              appliedResourceId: null,
              appliedResourceKind: "market_refresh",
              appliedSummary: { overallStatus: "ok", fxQuotesSaved: 18 },
            },
            appliedResourceId: null,
            appliedResourceKind: "market_refresh",
            appliedSummary: { overallStatus: "ok", fxQuotesSaved: 18 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const qc = createTresoriumQueryClient();
    const approveRes = await approveProposalAndInvalidate(proposal, {
      view: "all",
      overrides: built.ok ? built.overrides : undefined,
      fetchFn: mockFetch,
      client: qc,
    });
    expect(approveRes.ok).toBe(true);
    const approveCall = recordedCalls.find((c) => c.url.endsWith("/approve"));
    expect(approveCall?.url).toBe(
      `/api/v1/assistant/proposals/${proposal.id}/approve`,
    );
    expect(approveCall?.body).toMatchObject({
      view: "all",
      overrides: {
        amountMinor: "1999",
        payee: "Lidl",
      },
    });

    // 4. propose_refresh_free_quotes routes strictly to /api/v1/treso/proposals/:id/apply-refresh
    recordedCalls.length = 0;
    const refreshProposal = makeWave1Proposal({
      id: IDS.proposalRefresh,
      proposalKind: "propose_refresh_free_quotes",
      title: "Odśwież darmowe kursy",
      allowVisibilityOverride: false,
      actionPayload: {},
      deterministicSummary: {
        headline: "Odśwież darmowe kursy (NBP, złoto, obligacje PL)",
        chips: ["NBP FX", "Złoto", "Obligacje PL"],
        cautionLevel: "normal",
      },
      reviewPath: "/wealth",
    });

    const refreshRes = await approveProposalAndInvalidate(refreshProposal, {
      view: "all",
      fetchFn: mockFetch,
      client: qc,
    });
    expect(refreshRes.ok).toBe(true);
    expect(
      recordedCalls.some(
        (c) =>
          c.method === "POST" &&
          c.url ===
            `/api/v1/treso/proposals/${IDS.proposalRefresh}/apply-refresh`,
      ),
    ).toBe(true);
    expect(recordedCalls.some((c) => c.url.endsWith("/approve"))).toBe(false);
  });

  it("Review Focus #1: switching scope pill (Moje -> Nasze) on a propose_transaction card clears stale private accountId/categoryId/tagIds and filters dropdown options strictly to shared", async () => {
    const {
      applyScopeVisibilityToggle,
      createInitialActionDraft,
      filterAccountsByScope,
      filterCategoriesByScope,
      filterTagsByScope,
    } = await loadWebModule<ActionPreviewCardModule>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );

    const proposal = makeWave1Proposal({});
    const initialDraft = createInitialActionDraft(proposal, "PLN", "pl-PL");
    expect(initialDraft.scopeVisibility).toBe("private");
    expect(initialDraft.accountId).toBe(IDS.privateAccount);
    expect(initialDraft.categoryId).toBe(IDS.privateCategory);
    expect(initialDraft.tagIds).toEqual([IDS.privateTag]);

    // Switch Moje ("private") -> Nasze ("shared")
    const switched = applyScopeVisibilityToggle(
      initialDraft,
      "shared",
      SAMPLE_REFERENCE_DATA,
    );
    expect(switched.scopeVisibility).toBe("shared");
    // Stale private FKs MUST be immediately cleared!
    expect(switched.accountId).toBe("");
    expect(switched.counterAccountId).toBe("");
    expect(switched.categoryId).toBe("");
    expect(switched.tagIds).toEqual([]);

    // Dropdown pickers MUST strictly filter to shared scope
    const sharedAccounts = filterAccountsByScope(
      SAMPLE_REFERENCE_DATA.accounts,
      "shared",
    );
    expect(sharedAccounts.map((a) => a.id)).toEqual([
      IDS.sharedAccount,
      IDS.sharedAccount2,
    ]);
    expect(sharedAccounts.every((a) => a.visibility === "shared")).toBe(true);

    const sharedCategories = filterCategoriesByScope(
      SAMPLE_REFERENCE_DATA.categories,
      "shared",
      "expense",
    );
    expect(sharedCategories.map((c) => c.id)).toEqual([IDS.sharedCategory]);

    const sharedTags = filterTagsByScope(SAMPLE_REFERENCE_DATA.tags, "shared");
    expect(sharedTags.map((tg) => tg.id)).toEqual([IDS.sharedTag]);
  });

  it("propose_receipt_commit renders thumbnail strictly from data: URL (never blob:), toggles between create_transaction / link_existing / archive_only, and sends selected overrides on Confirm", async () => {
    const rt = await getSsrRuntime();
    const {
      ActionPreviewCard,
      buildApprovalOverrides,
      createInitialActionDraft,
      sanitizeSafeImageDataUrl,
    } = await loadWebModule<ActionPreviewCardModule>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );

    // Strict CSP guard: accepts data:image/... and rejects blob: / http: / javascript:
    const tinyPngDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    expect(sanitizeSafeImageDataUrl(tinyPngDataUrl)).toBe(tinyPngDataUrl);
    expect(sanitizeSafeImageDataUrl("blob:https://app.local/1234")).toBeNull();
    expect(sanitizeSafeImageDataUrl("https://evil.example/a.png")).toBeNull();
    expect(sanitizeSafeImageDataUrl("javascript:alert(1)")).toBeNull();

    const receiptProposal = makeWave1Proposal({
      id: IDS.proposalReceipt,
      visibility: "shared",
      scopeId: IDS.sharedScope,
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      title: "Paragon: Apteka",
      allowVisibilityOverride: false,
      stagedDocumentId: IDS.stagedDoc,
      actionPayload: {
        stagedDocumentId: IDS.stagedDoc,
        commitMode: "create_transaction",
        vendor: "Apteka",
        totalMinor: "6490",
        currency: "PLN",
        bookedOn: "2026-12-25",
        accountId: IDS.sharedAccount,
        categoryId: IDS.sharedCategory,
        linkTransactionId: null,
        docType: "receipt",
        vatMinor: "520",
        warrantyMonths: 24,
        ocrUsed: true,
        ocrWarningCode: null,
        items: [
          {
            label: "Witamina D3",
            totalMinor: "6490",
            categoryId: IDS.sharedCategory,
          },
        ],
      },
      deterministicSummary: {
        headline: "Wydatek + Archiwum: 64,90 zł",
        chips: ["Apteka", "Wspólne konto PKO", "Zakupy domowe", "2026-12-25"],
        cautionLevel: "normal",
      },
      reviewPath: "/archive",
    });

    const i18n = rt.createTestI18n("pl");
    const html = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(
          rt.PrivacyModeProvider,
          null,
          rt.React.createElement(ActionPreviewCard, {
            proposal: receiptProposal,
            locale: "pl",
            baseCurrency: "PLN",
            view: "all",
            workspaceKind: "household",
            canWrite: true,
            referenceData: SAMPLE_REFERENCE_DATA,
            receiptMeta: {
              thumbnailDataUrl: tinyPngDataUrl,
              mimeType: "image/png",
              originalFilename: "apteka.png",
              ocrUsed: true,
              ocrWarningCode: null,
              candidates: [
                {
                  transactionId: IDS.existingTx,
                  accountId: IDS.sharedAccount,
                  bookedOn: "2026-12-25",
                  occurredOn: null,
                  amountMinor: "-6490",
                  currency: "PLN",
                  payee: "Apteka",
                  title: "Płatność kartą",
                  dayDistance: 0,
                  allocatedMinor: "0",
                  remainingUnallocatedMinor: "6490",
                  alreadyLinkedToDocument: false,
                },
              ],
            },
          }),
        ),
      ),
    );

    // Must render <img data-testid="receipt-thumbnail" src="data:..." /> and NEVER blob:
    expect(html).toContain('data-testid="receipt-thumbnail"');
    const imgMatch = html.match(/<img[^>]*data-testid="receipt-thumbnail"[^>]*>/i);
    expect(imgMatch).not.toBeNull();
    const srcMatch = imgMatch?.[0].match(/src="([^"]+)"/i);
    expect(srcMatch?.[1]?.startsWith("data:")).toBe(true);
    expect(html).not.toContain("blob:");

    // All 3 commit mode toggle buttons rendered
    expect(html).toContain('data-testid="receipt-commit-mode-create_transaction"');
    expect(html).toContain('data-testid="receipt-commit-mode-link_existing"');
    expect(html).toContain('data-testid="receipt-commit-mode-archive_only"');

    // Collapsible items rendered with zero raw UUIDs
    expect(html).toContain("Witamina D3");
    const visibleText = stripTestIdsAndAttributes(html);
    expect(visibleText.match(RAW_UUID_RE)).toBeNull();

    // Toggling commit modes produces exact schema-valid overrides
    const draft = createInitialActionDraft(receiptProposal, "PLN", "pl-PL");
    const linkOverrides = buildApprovalOverrides(
      receiptProposal,
      {
        ...draft,
        commitMode: "link_existing",
        linkTransactionId: IDS.existingTx,
      },
      "PLN",
      SAMPLE_REFERENCE_DATA,
    );
    expect(linkOverrides.ok).toBe(true);
    if (linkOverrides.ok) {
      expect(linkOverrides.overrides.commitMode).toBe("link_existing");
      expect(linkOverrides.overrides.linkTransactionId).toBe(IDS.existingTx);
    }

    const archiveOverrides = buildApprovalOverrides(
      receiptProposal,
      {
        ...draft,
        commitMode: "archive_only",
        vendor: "Apteka Gemini",
        totalDecimal: "65,00",
      },
      "PLN",
      SAMPLE_REFERENCE_DATA,
    );
    expect(archiveOverrides.ok).toBe(true);
    if (archiveOverrides.ok) {
      expect(archiveOverrides.overrides.commitMode).toBe("archive_only");
      expect(archiveOverrides.overrides.vendor).toBe("Apteka Gemini");
      expect(archiveOverrides.overrides.totalMinor).toBe("6500");
    }

    // PDF receipt renders clean PDF badge and zero <img> elements
    const pdfHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(
          rt.PrivacyModeProvider,
          null,
          rt.React.createElement(ActionPreviewCard, {
            proposal: receiptProposal,
            locale: "pl",
            baseCurrency: "PLN",
            view: "all",
            workspaceKind: "household",
            canWrite: true,
            referenceData: SAMPLE_REFERENCE_DATA,
            receiptMeta: {
              thumbnailDataUrl: null,
              mimeType: "application/pdf",
              originalFilename: "faktura.pdf",
              ocrUsed: false,
              ocrWarningCode: "OCR_UNSUPPORTED",
            },
          }),
        ),
      ),
    );
    expect(pdfHtml).toContain('data-testid="receipt-pdf-badge"');
    expect(pdfHtml).not.toContain("<img");
    expect(pdfHtml).toContain('data-testid="receipt-ocr-fallback-banner"');
    expect(pdfHtml).not.toContain("OCR_UNSUPPORTED");

    // Authenticated same-origin ticket + download helper handles PDF & image Blobs cleanly without blob: URLs
    const pdfFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/security/csrf") {
        return new Response(JSON.stringify({ csrfToken: "csrf-doc" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/ticket")) {
        return new Response(JSON.stringify({ ticket: "jws-ticket-123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/download")) {
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        });
      }
      return new Response("{}", { status: 404 });
    };
    const pdfPreview = await fetchStagedDocumentDataUrl(IDS.stagedDoc, {
      fetchFn: pdfFetch,
    });
    expect(pdfPreview).toEqual({ kind: "pdf", dataUrl: null });
  });

  it("handles 409 REVISION_CONFLICT and 429 cooldown gracefully with localized banners and renders before -> after diff table for propose_transaction_update", async () => {
    const rt = await getSsrRuntime();
    const { ActionPreviewCard, mapProposalActionError } =
      await loadWebModule<ActionPreviewCardModule>(
        "apps/web/src/treso/ActionPreviewCard.tsx",
      );

    const i18n = rt.createTestI18n("pl");
    const t = i18n.t.bind(i18n);

    const updateProposal = makeWave1Proposal({
      id: IDS.proposalUpdate,
      proposalKind: "propose_transaction_update",
      allowVisibilityOverride: false,
      title: "Popraw kategorię transakcji",
      actionPayload: {
        transactionId: IDS.existingTx,
        expectedRevision: "3",
        payee: "Biedronka Market",
        categoryId: IDS.privateCategory,
        before: {
          payee: "BIEDRONKA 1234",
          categoryId: null,
          bookedOn: "2026-12-24",
        },
      },
      deterministicSummary: {
        headline: "Aktualizacja transakcji",
        chips: ["Zmian: 2"],
        diffRows: [
          {
            field: "payee",
            label: "Odbiorca",
            before: "BIEDRONKA 1234",
            after: "Biedronka Market",
          },
          {
            field: "categoryId",
            label: "Kategoria",
            before: "—",
            after: "Kawa prywatna",
          },
        ],
        cautionLevel: "normal",
      },
    });

    const conflictFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/security/csrf") {
        return new Response(JSON.stringify({ csrfToken: "csrf-409" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          code: "REVISION_CONFLICT",
          message: "Transaction was modified elsewhere",
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    };

    const res409 = await approveProposalAndInvalidate(updateProposal, {
      view: "all",
      fetchFn: conflictFetch,
      client: createTresoriumQueryClient(),
    });
    expect(res409.ok).toBe(false);
    expect(res409.statusCode).toBe(409);
    expect(res409.errorCode).toBe("REVISION_CONFLICT");

    const mapped409 = mapProposalActionError(res409, t);
    expect(mapped409.kind).toBe("conflict");
    expect(mapped409.message.length).toBeGreaterThan(10);
    expect(mapped409.message).not.toContain("REVISION_CONFLICT");

    const mapped429 = mapProposalActionError(
      {
        ok: false,
        statusCode: 429,
        errorCode: "REFRESH_COOLDOWN",
        retryAfterSeconds: 45,
      },
      t,
    );
    expect(mapped429.kind).toBe("cooldown");
    expect(mapped429.message).toContain("45");
    expect(mapped429.message).not.toContain("REFRESH_COOLDOWN");

    const html = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(
          rt.PrivacyModeProvider,
          null,
          rt.React.createElement(ActionPreviewCard, {
            proposal: updateProposal,
            locale: "pl",
            baseCurrency: "PLN",
            view: "all",
            workspaceKind: "household",
            canWrite: true,
            referenceData: SAMPLE_REFERENCE_DATA,
            initialErrorState: mapped409,
          }),
        ),
      ),
    );
    expect(html).toContain(`data-testid="proposal-card-${updateProposal.id}"`);
    expect(html).toContain('data-testid="proposal-conflict-banner"');
    expect(html).toContain('data-testid="proposal-diff-table"');
    expect(html).toContain("BIEDRONKA 1234");
    expect(html).toContain("Biedronka Market");
    expect(html).not.toContain("REVISION_CONFLICT");
  });

  it("Mode A TresoDrawer renders Command + Receipt bar and Quick Action chips even when aiAssistantEnabled === false, with ZERO calls to /api/v1/assistant/query", async () => {
    const rt = await getSsrRuntime();
    const { TresoDrawer } = await loadWebModule<{ TresoDrawer: unknown }>(
      "apps/web/src/treso/TresoDrawer.tsx",
    );
    const { TresoLocalWorkbench } = await loadWebModule<{
      TresoLocalWorkbench: unknown;
    }>("apps/web/src/treso/TresoLocalWorkbench.tsx");

    const fetchSpy = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/security/csrf") {
        return new Response(JSON.stringify({ csrfToken: "csrf-local" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "/api/v1/treso/command") {
        return new Response(
          JSON.stringify({
            kind: "report",
            toolName: "get_spending_breakdown",
            view: "all",
            result: { totalOutflowMinor: "125000", currency: "PLN" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "/api/v1/treso/report/get_spending_breakdown") {
        return new Response(
          JSON.stringify({
            toolName: "get_spending_breakdown",
            view: "all",
            result: { totalOutflowMinor: "125000", currency: "PLN" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const i18n = rt.createTestI18n("pl");
    const qc = createTresoriumQueryClient();

    // Before permissions load, TresoDrawer MUST fail closed (canWrite = false: write quick actions hidden, read-only reports visible)
    const unloadedDrawerHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.QueryClientProvider,
        { client: qc },
        rt.React.createElement(
          rt.I18nextProvider,
          { i18n },
          rt.React.createElement(
            rt.PrivacyModeProvider,
            null,
            rt.React.createElement(TresoDrawer, {
              open: true,
              onOpenChange: () => {},
              screenId: "dashboard",
              locale: "pl",
              userId: IDS.user,
              workspaceId: IDS.workspace,
              view: "all",
              baseCurrency: "PLN",
              aiAssistantEnabled: false,
              enabledModules: ["budgets", "goals", "receipts_invoices"],
              workspaceKind: "household",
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
    );
    expect(unloadedDrawerHtml).not.toContain(
      'data-testid="treso-quick-action-new_expense"',
    );
    expect(unloadedDrawerHtml).toContain(
      'data-testid="treso-quick-action-report_spending"',
    );

    // Once permissions resolve with canWrite: true, write quick actions appear
    qc.setQueryData(
      [
        "financial",
        IDS.user,
        IDS.workspace,
        "all",
        "assistantProposals",
        { status: "active" },
      ],
      { canWrite: true, proposals: [] },
    );

    const drawerHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.QueryClientProvider,
        { client: qc },
        rt.React.createElement(
          rt.I18nextProvider,
          { i18n },
          rt.React.createElement(
            rt.PrivacyModeProvider,
            null,
            rt.React.createElement(TresoDrawer, {
              open: true,
              onOpenChange: () => {},
              screenId: "dashboard",
              locale: "pl",
              userId: IDS.user,
              workspaceId: IDS.workspace,
              view: "all",
              baseCurrency: "PLN",
              aiAssistantEnabled: false,
              enabledModules: ["budgets", "goals", "receipts_invoices"],
              workspaceKind: "household",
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
    );

    expect(drawerHtml).toContain('data-testid="treso-drawer"');
    expect(drawerHtml).toContain('data-mode="mode-a"');
    expect(drawerHtml).toContain('data-testid="treso-command-input"');
    expect(drawerHtml).toContain('data-testid="treso-command-submit"');
    expect(drawerHtml).toContain('data-testid="treso-receipt-input"');
    expect(drawerHtml).toContain('data-testid="treso-receipt-scope-pill"');
    expect(drawerHtml).toContain('data-testid="treso-quick-action-new_expense"');
    expect(drawerHtml).toContain(
      'data-testid="treso-quick-action-report_spending"',
    );
    expect(drawerHtml).toContain('data-testid="treso-upgrade-card"');

    // Execute Mode A command & instant report -> strictly 0 calls to /api/v1/assistant/query
    const cmdRes = await executeTresoCommand({
      text: "wydatki",
      view: "all",
      fetchFn: fetchSpy,
    });
    expect(cmdRes.ok).toBe(true);

    const repRes = await executeTresoReport({
      toolName: "get_spending_breakdown",
      view: "all",
      fetchFn: fetchSpy,
    });
    expect(repRes.ok).toBe(true);

    const calledUrls = fetchSpy.mock.calls.map(([input]) =>
      typeof input === "string" ? input : input.toString(),
    );
    expect(calledUrls.some((u) => u.includes("/api/v1/assistant/query"))).toBe(
      false,
    );

    // Instant 0-LLM report card renders cleanly inside TresoLocalWorkbench
    const workbenchWithReportHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(
          rt.PrivacyModeProvider,
          null,
          rt.React.createElement(TresoLocalWorkbench, {
            locale: "pl",
            baseCurrency: "PLN",
            view: "all",
            workspaceKind: "household",
            enabledModules: ["budgets", "goals", "receipts_invoices"],
            canWrite: true,
            referenceData: SAMPLE_REFERENCE_DATA,
            initialReports: [
              {
                id: "rep-1",
                toolName: "get_spending_breakdown",
                view: "all",
                result: {
                  baseCurrency: "PLN",
                  expenseMinor: "125000",
                  incomeMinor: "500000",
                  netMinor: "375000",
                },
              },
            ],
            onNavigate: () => {},
          }),
        ),
      ),
    );
    expect(workbenchWithReportHtml).toContain('data-testid="treso-report-card"');
    expect(workbenchWithReportHtml).toContain("1");
  });

  it("enforces strict CSP (zero blob:/createObjectURL, zero inline style={{), zero web storage, and 22-locale parity for all Wave 1 Treso UI files", () => {
    const tresoFiles = [
      "apps/web/src/treso/ActionPreviewCard.tsx",
      "apps/web/src/treso/TresoLocalWorkbench.tsx",
      "apps/web/src/treso/ProposalCard.tsx",
      "apps/web/src/treso/TresoChat.tsx",
      "apps/web/src/treso/TresoDrawer.tsx",
      "apps/web/src/treso/proposalHandoff.ts",
      "apps/web/src/treso/tresoChatStore.ts",
      "apps/web/src/treso/useTresoChat.ts",
    ];
    for (const rel of tresoFiles) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      expect(src, `${rel} must never use URL.createObjectURL`).not.toContain(
        "createObjectURL",
      );
      expect(src, `${rel} must never use inline style={{`).not.toContain(
        "style={{",
      );
      expect(src, `${rel} must never touch localStorage`).not.toContain(
        "localStorage",
      );
      expect(src, `${rel} must never touch sessionStorage`).not.toContain(
        "sessionStorage",
      );
    }

    // Main.tsx keeps TresoDrawer lazy and passes enabledModules + workspaceKind without eager Treso imports
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/main.tsx"),
      "utf8",
    );
    expect(mainSrc).toContain("enabledModules={prefs.enabledModules}");
    expect(mainSrc).toContain("workspaceKind={prefs.workspaceKind");
    expect(mainSrc).not.toContain("./treso/ActionPreviewCard");
    expect(mainSrc).not.toContain("./treso/TresoLocalWorkbench");

    // All 22 locales define required Wave 1 keys in ai.json
    const requiredActionKeys = [
      "deterministicImpactLabel",
      "cautionBanner",
      "confirmAction",
      "reviewInApp",
      "conflictBanner",
      "cooldownBanner",
    ] as const;
    const requiredWorkbenchKeys = [
      "tabWorkbench",
      "commandPlaceholder",
      "commandSubmit",
      "attachReceipt",
      "noAiToggle",
      "receiptsDisabledNotice",
    ] as const;

    for (const locale of ALL_22_LOCALES) {
      const aiJson = JSON.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, `apps/web/src/locales/${locale}/ai.json`),
          "utf8",
        ),
      ) as {
        tresoAction?: Record<string, unknown>;
        tresoWorkbench?: Record<string, unknown>;
      };
      for (const key of requiredActionKeys) {
        expect(
          typeof aiJson.tresoAction?.[key] === "string" &&
            String(aiJson.tresoAction[key]).trim().length > 0,
          `Missing tresoAction.${key} in ${locale}/ai.json`,
        ).toBe(true);
      }
      for (const key of requiredWorkbenchKeys) {
        expect(
          typeof aiJson.tresoWorkbench?.[key] === "string" &&
            String(aiJson.tresoWorkbench[key]).trim().length > 0,
          `Missing tresoWorkbench.${key} in ${locale}/ai.json`,
        ).toBe(true);
      }
    }
  });

  it("Fix Round 1 Critical #1: strictly gates scope toggle and scopeVisibility override to household view=all on private proposals and maps SCOPE_OVERRIDE_FORBIDDEN cleanly", async () => {
    const rt = await getSsrRuntime();
    const {
      ActionPreviewCard,
      buildApprovalOverrides,
      createInitialActionDraft,
      isVisibilityOverrideAllowed,
      mapProposalActionError,
    } = await loadWebModule<ActionPreviewCardModule>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );

    const i18n = rt.createTestI18n("pl");
    const t = i18n.t.bind(i18n);
    const privateProposal = makeWave1Proposal({
      visibility: "private",
      allowVisibilityOverride: true,
    });

    const renderWith = (
      view: "all" | "mine" | "shared",
      workspaceKind: "personal" | "household",
    ) =>
      rt.renderToStaticMarkup(
        rt.React.createElement(
          rt.I18nextProvider,
          { i18n },
          rt.React.createElement(
            rt.PrivacyModeProvider,
            null,
            rt.React.createElement(ActionPreviewCard, {
              proposal: privateProposal,
              locale: "pl",
              baseCurrency: "PLN",
              view,
              workspaceKind,
              canWrite: true,
              referenceData: SAMPLE_REFERENCE_DATA,
            }),
          ),
        ),
      );

    // Allowed ONLY on household + view="all" + private + allowVisibilityOverride
    expect(isVisibilityOverrideAllowed(privateProposal, "all", "household")).toBe(
      true,
    );
    expect(renderWith("all", "household")).toContain(
      'data-testid="proposal-scope-toggle"',
    );

    // Strictly hidden on household + view="mine"
    expect(isVisibilityOverrideAllowed(privateProposal, "mine", "household")).toBe(
      false,
    );
    expect(renderWith("mine", "household")).not.toContain(
      'data-testid="proposal-scope-toggle"',
    );

    // Strictly hidden on personal + view="all"
    expect(isVisibilityOverrideAllowed(privateProposal, "all", "personal")).toBe(
      false,
    );
    expect(renderWith("all", "personal")).not.toContain(
      'data-testid="proposal-scope-toggle"',
    );

    // buildApprovalOverrides omits scopeVisibility outside household+view="all"
    const draft = createInitialActionDraft(
      privateProposal,
      "PLN",
      "pl-PL",
      SAMPLE_REFERENCE_DATA,
    );
    const mineOverrides = buildApprovalOverrides(
      privateProposal,
      draft,
      "PLN",
      SAMPLE_REFERENCE_DATA,
      { view: "mine", workspaceKind: "household" },
    );
    expect(mineOverrides.ok).toBe(true);
    if (mineOverrides.ok) {
      expect("scopeVisibility" in mineOverrides.overrides).toBe(false);
    }

    const personalOverrides = buildApprovalOverrides(
      privateProposal,
      draft,
      "PLN",
      SAMPLE_REFERENCE_DATA,
      { view: "all", workspaceKind: "personal" },
    );
    expect(personalOverrides.ok).toBe(true);
    if (personalOverrides.ok) {
      expect("scopeVisibility" in personalOverrides.overrides).toBe(false);
    }

    const householdAllOverrides = buildApprovalOverrides(
      privateProposal,
      draft,
      "PLN",
      SAMPLE_REFERENCE_DATA,
      { view: "all", workspaceKind: "household" },
    );
    expect(householdAllOverrides.ok).toBe(true);
    if (householdAllOverrides.ok) {
      expect(householdAllOverrides.overrides.scopeVisibility).toBe("private");
    }

    // SCOPE_OVERRIDE_FORBIDDEN maps cleanly with zero raw error code leakage
    const mapped = mapProposalActionError(
      { ok: false, statusCode: 422, errorCode: "SCOPE_OVERRIDE_FORBIDDEN" },
      t,
    );
    expect(mapped.kind).toBe("error");
    expect(mapped.message.length).toBeGreaterThan(5);
    expect(mapped.message).not.toContain("SCOPE_OVERRIDE_FORBIDDEN");
  });

  it("Fix Round 1 Critical #2 & Important #10/#11: isolates TresoLocalWorkbench/TresoChat state across scope & session clears, eliminates transient Guide flash, and skips duplicate categories fetch", () => {
    const drawerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoDrawer.tsx"),
      "utf8",
    );
    const workbenchSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoLocalWorkbench.tsx"),
      "utf8",
    );
    const chatHookSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/useTresoChat.ts"),
      "utf8",
    );

    // Critical #2: key both workbench & chat by userId:workspaceId:view + wipe local workbench on session clear
    expect(drawerSrc).toMatch(
      /<TresoLocalWorkbench[\s\S]*?key=\{\`\$\{userId\}:\$\{workspaceId\}:\$\{view\}\`\}/,
    );
    expect(drawerSrc).toMatch(
      /<TresoChat[\s\S]*?key=\{\`\$\{userId\}:\$\{workspaceId\}:\$\{view\}\`\}/,
    );
    expect(workbenchSrc).toContain("subscribeSessionClear");
    expect(workbenchSrc).toContain("subscribeSessionUserChange");

    // Important #10 + Wave T3 P1-01/A2-15: 3-tab coexistence [Akcje | Poradnik | Czat AI] with no transient Guide flash when entering Mode B
    expect(drawerSrc).toContain(
      'const showingChat = !anyStepGuideActive && modeBActive && activeTab === "chat";',
    );
    expect(drawerSrc).toContain('aria-selected={activeTab === "workbench"}');
    expect(drawerSrc).toContain('aria-selected={activeTab === "guide"}');
    expect(drawerSrc).toContain('aria-selected={activeTab === "chat"}');

    // Important #11: skip duplicate /api/v1/categories request when externalCategories is passed
    expect(drawerSrc).toContain("externalCategories: categoryNameById");
    expect(chatHookSrc).toContain("hasExternalCategories");
    expect(chatHookSrc).toContain("? Promise.resolve(null)");
  });

  it("Fix Round 1 Critical #3: 'Bez AI' (noAi: true) stages receipt locally and NEVER calls /api/v1/assistant/query even with a non-empty prompt", async () => {
    const rt = await getSsrRuntime();
    const { runChatReceiptAttachment, shouldFollowUpReceiptWithAssistant } =
      await loadWebModule<{
        runChatReceiptAttachment: (params: Record<string, unknown>) => Promise<boolean>;
        shouldFollowUpReceiptWithAssistant: (params: {
          prompt: string;
          modeBEligible: boolean;
          noAi: boolean;
        }) => boolean;
      }>("apps/web/src/treso/useTresoChat.ts");
    const { sharedTresoChatStore } = await loadWebModule<{
      sharedTresoChatStore: {
        bindScope: (userId: string, workspaceId: string, view: "all" | "mine" | "shared") => void;
        clearConversation: () => void;
      };
    }>("apps/web/src/treso/tresoChatStore.ts");

    expect(
      shouldFollowUpReceiptWithAssistant({
        prompt: "rozbij paragon",
        modeBEligible: true,
        noAi: true,
      }),
    ).toBe(false);
    expect(
      shouldFollowUpReceiptWithAssistant({
        prompt: "rozbij paragon",
        modeBEligible: true,
        noAi: false,
      }),
    ).toBe(true);

    sharedTresoChatStore.bindScope(IDS.user, IDS.workspace, "all");
    const i18n = rt.createTestI18n("pl");
    const t = i18n.t.bind(i18n);

    const stagedProposal = makeWave1Proposal({
      id: IDS.proposalReceipt,
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: IDS.stagedDoc,
      allowVisibilityOverride: false,
    });

    const recordedStageFlags: Array<{ url: string; noAiField: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/security/csrf") {
        return new Response(JSON.stringify({ csrfToken: "csrf-noai" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "/api/v1/treso/receipt-stage") {
        const fd = init?.body instanceof FormData ? init.body : null;
        recordedStageFlags.push({
          url,
          noAiField: fd ? String(fd.get("noAi") ?? "") : null,
        });
        return new Response(
          JSON.stringify({
            proposal: stagedProposal,
            stagedDocumentId: IDS.stagedDoc,
            document: {
              id: IDS.stagedDoc,
              mimeType: "image/png",
              originalFilename: "paragon.png",
            },
            candidates: [],
            ocrUsed: false,
            ocrWarningCode: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const sendMessageSpy = vi.fn(async () => true);
    const fakePng = new File([new Uint8Array([137, 80, 78, 71])], "paragon.png", {
      type: "image/png",
    });

    const noAiOk = await runChatReceiptAttachment({
      file: fakePng,
      prompt: "rozbij na dwie pozycje",
      view: "all",
      visibility: "shared",
      noAi: true,
      previewDataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      modeBEligible: true,
      t,
      sendMessage: sendMessageSpy,
      fetchFn: mockFetch,
    });

    expect(noAiOk).toBe(true);
    expect(recordedStageFlags).toEqual([
      { url: "/api/v1/treso/receipt-stage", noAiField: "true" },
    ]);
    // MUST NOT invoke /api/v1/assistant/query when noAi: true!
    expect(sendMessageSpy).not.toHaveBeenCalled();

    // Conversely, when noAi: false with a non-empty prompt in Mode B, follow-up DOES run with stagedDocumentId
    const withAiOk = await runChatReceiptAttachment({
      file: fakePng,
      prompt: "rozbij na dwie pozycje",
      view: "all",
      visibility: "shared",
      noAi: false,
      previewDataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      modeBEligible: true,
      t,
      sendMessage: sendMessageSpy,
      fetchFn: mockFetch,
    });
    expect(withAiOk).toBe(true);
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);
    expect(sendMessageSpy).toHaveBeenCalledWith(
      "rozbij na dwie pozycje",
      undefined,
      { stagedDocumentId: IDS.stagedDoc, skipUserEcho: true },
    );

    sharedTresoChatStore.clearConversation();
  });

  it("Fix Round 1 Critical #4: payee-only propose_transaction_update omits untouched categoryId/bookedOn/tagIds from overrides and renders inline tag pills", async () => {
    const rt = await getSsrRuntime();
    const {
      ActionPreviewCard,
      buildApprovalOverrides,
      createInitialActionDraft,
    } = await loadWebModule<ActionPreviewCardModule>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );

    const payeeOnlyProposal = makeWave1Proposal({
      id: IDS.proposalUpdate,
      proposalKind: "propose_transaction_update",
      allowVisibilityOverride: false,
      actionPayload: {
        transactionId: IDS.existingTx,
        expectedRevision: "4",
        payee: "Biedronka Market",
        before: {
          payee: "BIEDRONKA 1234",
          categoryId: IDS.privateCategory,
          bookedOn: "2026-12-20",
          tagIds: [IDS.privateTag],
        },
      },
    });

    const initialDraft = createInitialActionDraft(
      payeeOnlyProposal,
      "PLN",
      "pl-PL",
      SAMPLE_REFERENCE_DATA,
    );
    const sparseRes = buildApprovalOverrides(
      payeeOnlyProposal,
      initialDraft,
      "PLN",
      SAMPLE_REFERENCE_DATA,
    );
    expect(sparseRes.ok).toBe(true);
    if (sparseRes.ok) {
      expect(sparseRes.overrides).toEqual({ payee: "Biedronka Market" });
      expect("categoryId" in sparseRes.overrides).toBe(false);
      expect("bookedOn" in sparseRes.overrides).toBe(false);
      expect("tagIds" in sparseRes.overrides).toBe(false);
      expect("transactionTitle" in sparseRes.overrides).toBe(false);
    }

    // Explicitly toggling tags includes tagIds in overrides without touching categoryId/bookedOn
    const tagEditedRes = buildApprovalOverrides(
      payeeOnlyProposal,
      { ...initialDraft, tagIds: [] },
      "PLN",
      SAMPLE_REFERENCE_DATA,
    );
    expect(tagEditedRes.ok).toBe(true);
    if (tagEditedRes.ok) {
      expect(tagEditedRes.overrides).toEqual({
        payee: "Biedronka Market",
        tagIds: [],
      });
      expect("categoryId" in tagEditedRes.overrides).toBe(false);
      expect("bookedOn" in tagEditedRes.overrides).toBe(false);
    }

    // Inline scoped tag toggle pills render on propose_transaction_update card
    const i18n = rt.createTestI18n("pl");
    const html = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(
          rt.PrivacyModeProvider,
          null,
          rt.React.createElement(ActionPreviewCard, {
            proposal: payeeOnlyProposal,
            locale: "pl",
            baseCurrency: "PLN",
            view: "all",
            workspaceKind: "household",
            canWrite: true,
            referenceData: SAMPLE_REFERENCE_DATA,
          }),
        ),
      ),
    );
    expect(html).toContain('data-testid="proposal-update-tags"');
    expect(html).toContain("PrywatnyTag");
  });

  it("Fix Round 1 Important #5-#9: zero undefined CSS tokens, spending breakdown renders real formatted amountMinor, txKind switch clears categoryId, and cross-currency -> same-currency transfer clears counterAmountMinor", async () => {
    // Important #5: ZERO undefined --tr-* CSS tokens across all files in apps/web/src/treso/
    const tokensCss = fs.readFileSync(
      path.join(REPO_ROOT, "packages/ui/src/tokens.css"),
      "utf8",
    );
    const definedTokens = new Set(
      [...tokensCss.matchAll(/(--tr-[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
    );
    const tresoDir = path.join(REPO_ROOT, "apps/web/src/treso");
    const undefinedUsages: Array<{ file: string; token: string }> = [];
    for (const entry of fs.readdirSync(tresoDir)) {
      if (!entry.endsWith(".ts") && !entry.endsWith(".tsx")) continue;
      const src = fs.readFileSync(path.join(tresoDir, entry), "utf8");
      for (const match of src.matchAll(/var\((--tr-[a-z0-9-]+)\)/g)) {
        const token = match[1];
        if (token && !definedTokens.has(token)) {
          undefinedUsages.push({ file: entry, token });
        }
      }
    }
    expect(undefinedUsages).toEqual([]);

    // Important #6: get_spending_breakdown category rows render formatted amountMinor (not "—") and filter expense kind
    const rt = await getSsrRuntime();
    const { TresoLocalWorkbench } = await loadWebModule<{
      TresoLocalWorkbench: unknown;
    }>("apps/web/src/treso/TresoLocalWorkbench.tsx");
    const i18n = rt.createTestI18n("pl");

    const breakdownHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(
          rt.PrivacyModeProvider,
          null,
          rt.React.createElement(TresoLocalWorkbench, {
            locale: "pl",
            baseCurrency: "PLN",
            view: "all",
            workspaceKind: "household",
            enabledModules: ["budgets", "goals", "receipts_invoices"],
            canWrite: true,
            referenceData: SAMPLE_REFERENCE_DATA,
            initialReports: [
              {
                id: "rep-spending",
                toolName: "get_spending_breakdown",
                view: "all",
                result: {
                  baseCurrency: "PLN",
                  expenseMinor: "84500",
                  incomeMinor: "500000",
                  netMinor: "415500",
                  categories: [
                    {
                      name: "Zakupy spożywcze",
                      kind: "expense",
                      amountMinor: "84500",
                    },
                    {
                      name: "Wynagrodzenie",
                      kind: "income",
                      amountMinor: "500000",
                    },
                  ],
                },
              },
            ],
            onNavigate: () => {},
          }),
        ),
      ),
    );
    expect(breakdownHtml).toContain("Zakupy spożywcze");
    expect(breakdownHtml).toContain("845,00");
    // Income category should be excluded from top expense categories list
    expect(breakdownHtml).not.toContain("Wynagrodzenie");
    // The category <li> row must render a formatted amount, NOT "—"
    const liMatch = breakdownHtml.match(/<li[^>]*>[\s\S]*?Zakupy spożywcze[\s\S]*?<\/li>/);
    expect(liMatch).not.toBeNull();
    expect(liMatch?.[0]).not.toContain(">—<");

    // Important #7 & #8: txKind switch clears categoryId, and cross-currency -> same-currency transfer sets counterAmountMinor: null
    const {
      applyTransactionKindChange,
      buildApprovalOverrides,
      createInitialActionDraft,
    } = await loadWebModule<ActionPreviewCardModule>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );

    const txProposal = makeWave1Proposal({});
    const txDraft = createInitialActionDraft(
      txProposal,
      "PLN",
      "pl-PL",
      SAMPLE_REFERENCE_DATA,
    );
    expect(txDraft.categoryId).toBe(IDS.privateCategory);
    const switchedToIncome = applyTransactionKindChange(txDraft, "income");
    expect(switchedToIncome.txKind).toBe("income");
    expect(switchedToIncome.categoryId).toBe("");

    const eurAccountId = "66666666-6666-4666-8666-666666666668";
    const multiCurrencyRefData = {
      ...SAMPLE_REFERENCE_DATA,
      accounts: [
        ...SAMPLE_REFERENCE_DATA.accounts,
        {
          id: eurAccountId,
          scopeId: IDS.sharedScope,
          visibility: "shared" as const,
          name: "Wspólne konto EUR",
          kind: "checking",
          currency: "EUR",
          archivedAt: null,
        },
      ],
    };

    const crossCurrencyTransfer = makeWave1Proposal({
      visibility: "shared",
      scopeId: IDS.sharedScope,
      allowVisibilityOverride: false,
      actionPayload: {
        kind: "transfer",
        accountId: IDS.sharedAccount, // PLN
        counterAccountId: eurAccountId, // EUR
        amountMinor: "43000",
        counterAmountMinor: "10000",
        currency: "PLN",
        bookedOn: "2026-12-25",
      },
    });
    const transferDraft = createInitialActionDraft(
      crossCurrencyTransfer,
      "PLN",
      "pl-PL",
      multiCurrencyRefData,
    );
    expect(transferDraft.counterAmountDecimal).toBe("100,00");

    // Change counterAccountId to same-currency PLN account -> must explicitly emit counterAmountMinor: null
    const sameCurrencyOverrides = buildApprovalOverrides(
      crossCurrencyTransfer,
      {
        ...transferDraft,
        counterAccountId: IDS.sharedAccount2, // PLN
      },
      "PLN",
      multiCurrencyRefData,
    );
    expect(sameCurrencyOverrides.ok).toBe(true);
    if (sameCurrencyOverrides.ok) {
      expect(sameCurrencyOverrides.overrides.counterAmountMinor).toBeNull();
    }

    // Fix Round 2: confirming a cross-currency transfer while accounts are not yet loaded (empty accounts)
    // MUST NOT emit counterAmountMinor: null so the server preserves basePayload.counterAmountMinor
    const emptyAccountsRefData = {
      ...SAMPLE_REFERENCE_DATA,
      accounts: [],
    };
    const loadingAccountsOverrides = buildApprovalOverrides(
      crossCurrencyTransfer,
      transferDraft,
      "PLN",
      emptyAccountsRefData,
    );
    expect(loadingAccountsOverrides.ok).toBe(true);
    if (loadingAccountsOverrides.ok) {
      expect("counterAmountMinor" in loadingAccountsOverrides.overrides).toBe(
        false,
      );
    }

    // Important #9 + Wave T2 P1-03: + Transfer Quick Action opens empty local draft (no fake "10000")
    // and passes user-entered counterAmountMinor on cross-currency transfer submit
    const workbenchSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/treso/TresoLocalWorkbench.tsx"),
      "utf8",
    );
    expect(workbenchSrc).toContain(
      "...(counterMinorStr ? { counterAmountMinor: counterMinorStr } : {})",
    );
    expect(workbenchSrc).not.toContain('amountMinor: "1000"');
    expect(workbenchSrc).not.toContain('amountMinor: "10000"');
  });

  it("Final Fix Wave: mapProposalActionError does not shadow 409 AI_PROPOSAL_EXPIRED/ALREADY_DECIDED/APPLYING/ACCOUNT_ARCHIVED, clearing warrantyMonths emits null, and Assistant supports per-sourceMode decidability", async () => {
    const rt = await getSsrRuntime();
    const i18n = rt.createTestI18n("pl");
    const t = i18n.t.bind(i18n);

    const {
      mapProposalActionError,
      buildApprovalOverrides,
      createInitialActionDraft,
    } = await loadWebModule<ActionPreviewCardModule>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );
    const { isProposalDecidableForSourceMode } = await loadWebModule<{
      isProposalDecidableForSourceMode: (
        proposal: AiProposalViewDto,
        canWrite: boolean,
        aiAssistantModuleEnabled: boolean,
      ) => boolean;
    }>("apps/web/src/features/Assistant.tsx");

    // 1. 409 explicit error codes MUST NOT show concurrent-edit REVISION_CONFLICT banner!
    const expired409 = mapProposalActionError(
      { ok: false, statusCode: 409, errorCode: "AI_PROPOSAL_EXPIRED" },
      t,
    );
    expect(expired409.kind).toBe("error");
    expect(expired409.message).toBe(t("assistant.errors.proposalExpired"));
    expect(expired409.message).not.toBe(t("tresoAction.conflictBanner"));

    const alreadyDecided409 = mapProposalActionError(
      { ok: false, statusCode: 409, errorCode: "AI_PROPOSAL_ALREADY_DECIDED" },
      t,
    );
    expect(alreadyDecided409.kind).toBe("error");
    expect(alreadyDecided409.message).toBe(t("assistant.errors.alreadyDecided"));

    const applying409 = mapProposalActionError(
      { ok: false, statusCode: 409, errorCode: "AI_PROPOSAL_APPLYING" },
      t,
    );
    expect(applying409.kind).toBe("error");
    expect(applying409.message).not.toBe(t("tresoAction.conflictBanner"));

    const archived409 = mapProposalActionError(
      { ok: false, statusCode: 409, errorCode: "ACCOUNT_ARCHIVED" },
      t,
    );
    expect(archived409.kind).toBe("error");
    expect(archived409.message).not.toBe(t("tresoAction.conflictBanner"));

    const revConflict409 = mapProposalActionError(
      { ok: false, statusCode: 409, errorCode: "REVISION_CONFLICT" },
      t,
    );
    expect(revConflict409.kind).toBe("conflict");
    expect(revConflict409.message).toBe(t("tresoAction.conflictBanner"));

    // 2. Clearing warrantyMonths to "" on a receipt proposal with initial warrantyMonths emits warrantyMonths: null
    const receiptWithWarranty = makeWave1Proposal({
      id: IDS.proposalReceipt,
      visibility: "shared",
      scopeId: IDS.sharedScope,
      proposalKind: "propose_receipt_commit",
      sourceMode: "chat_receipt",
      stagedDocumentId: IDS.stagedDoc,
      actionPayload: {
        stagedDocumentId: IDS.stagedDoc,
        commitMode: "archive_only",
        vendor: "MediaMarkt",
        totalMinor: "199900",
        currency: "PLN",
        bookedOn: "2026-12-20",
        warrantyMonths: 24,
      },
    });
    const receiptDraft = createInitialActionDraft(
      receiptWithWarranty,
      "PLN",
      "pl-PL",
      SAMPLE_REFERENCE_DATA,
    );
    expect(receiptDraft.warrantyMonths).toBe("24");
    const clearedWarrantyOverrides = buildApprovalOverrides(
      receiptWithWarranty,
      { ...receiptDraft, warrantyMonths: "" },
      "PLN",
      SAMPLE_REFERENCE_DATA,
    );
    expect(clearedWarrantyOverrides.ok).toBe(true);
    if (clearedWarrantyOverrides.ok) {
      expect(clearedWarrantyOverrides.overrides.warrantyMonths).toBeNull();
    }

    // 3. Per-sourceMode decidability on /assistant: Mode A & chat_receipt stay decidable when ai_assistant is OFF
    const localProposal = makeWave1Proposal({ sourceMode: "local_command" });
    const receiptChatProposal = makeWave1Proposal({ sourceMode: "chat_receipt" });
    const llmProposal = makeWave1Proposal({ sourceMode: "assistant_llm" });
    expect(isProposalDecidableForSourceMode(localProposal, true, false)).toBe(true);
    expect(isProposalDecidableForSourceMode(receiptChatProposal, true, false)).toBe(true);
    expect(isProposalDecidableForSourceMode(llmProposal, true, false)).toBe(false);
    expect(isProposalDecidableForSourceMode(llmProposal, true, true)).toBe(true);
    expect(isProposalDecidableForSourceMode(localProposal, false, true)).toBe(false);
  });
});
