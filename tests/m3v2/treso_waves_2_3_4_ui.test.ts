import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PostTresoProposalBodySchema,
} from "../../packages/contracts/src/http.js";
import {
  REGISTERED_ACTION_METADATA,
  TRESO_PROPOSAL_KINDS,
  WAVE2_TRESO_PROPOSAL_KINDS,
  WAVE3_TRESO_PROPOSAL_KINDS,
  type Wave2ProposalKind,
  type Wave3ProposalKind,
} from "../../packages/core/src/tresoActions.js";
import * as localParserMod from "../../packages/core/src/tresoLocalParser.js";
import type {
  AiProposalViewDto,
  AiSkillMetaViewDto,
} from "../../apps/web/src/treso/tresoChatStore.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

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
  readonly I18nextProvider: unknown;
  readonly PrivacyModeProvider: unknown;
  readonly createTestI18n: (lang?: "pl" | "en") => {
    readonly t: (key: string, opts?: Record<string, unknown>) => string;
  };
}

let cachedRuntime: SsrRuntime | null = null;

async function getSsrRuntime(): Promise<SsrRuntime> {
  if (cachedRuntime) return cachedRuntime;
  const [reactMod, reactDomServerMod, reactI18nMod, i18nMod, privacyMod] =
    await Promise.all([
      loadWebModule<{ default: SsrRuntime["React"] }>(
        "apps/web/node_modules/react/index.js",
      ),
      loadWebModule<{ renderToStaticMarkup: (el: unknown) => string }>(
        "apps/web/node_modules/react-dom/server.js",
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

const OPERATIONAL_SKILLS = [
  "receipt-intake",
  "quick-ledger-entry",
  "inbox-triage",
  "wealth-valuation-checkup",
  "household-split-helper",
  "workspace-setup-coach",
] as const;

const IDS = {
  workspace: "11111111-1111-4111-8111-111111111111",
  user: "22222222-2222-4222-8222-222222222222",
  privateScope: "33333333-3333-4333-8333-333333333333",
  sharedScope: "44444444-4444-4444-8444-444444444444",
  account1: "55555555-5555-4555-8555-555555555551",
  account2: "55555555-5555-4555-8555-555555555552",
  category1: "66666666-6666-4666-8666-666666666661",
  category2: "66666666-6666-4666-8666-666666666662",
  tag1: "77777777-7777-4777-8777-777777777771",
  paymentMethod1: "88888888-8888-4888-8888-888888888881",
  party1: "88888888-8888-4888-8888-888888888882",
  portfolio1: "88888888-8888-4888-8888-888888888883",
  asset1: "88888888-8888-4888-8888-888888888884",
  sub1: "99999999-9999-4999-8999-999999999991",
  contract1: "99999999-9999-4999-8999-999999999992",
  tx1: "99999999-9999-4999-8999-999999999993",
  event1: "99999999-9999-4999-8999-999999999994",
  budget1: "99999999-9999-4999-8999-999999999995",
  goal1: "99999999-9999-4999-8999-999999999996",
  rule1: "99999999-9999-4999-8999-999999999997",
  doc1: "99999999-9999-4999-8999-999999999998",
} as const;

const REFERENCE_DATA = {
  accounts: [
    {
      id: IDS.account1,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      name: "mBank Osobiste",
      kind: "checking",
      currency: "PLN",
      archivedAt: null,
    },
    {
      id: IDS.account2,
      scopeId: IDS.sharedScope,
      visibility: "shared" as const,
      name: "PKO Domowe",
      kind: "checking",
      currency: "PLN",
      archivedAt: null,
    },
  ],
  categories: [
    {
      id: IDS.category1,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      name: "Jedzenie",
      kind: "expense" as const,
      archivedAt: null,
    },
    {
      id: IDS.category2,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      name: "Transport",
      kind: "expense" as const,
      archivedAt: null,
    },
  ],
  tags: [
    {
      id: IDS.tag1,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      name: "Pilne",
      color: "amber",
    },
  ],
  paymentMethods: [
    {
      id: IDS.paymentMethod1,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      accountId: IDS.account1,
      label: "Visa mBank",
      kind: "debit_card",
      last4: "4242",
      archivedAt: null,
    },
  ],
  localParties: [
    {
      id: IDS.party1,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      alias: "Kasia",
    },
  ],
  portfolios: [
    {
      id: IDS.portfolio1,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      name: "IKE XTB",
      currency: "PLN",
      archivedAt: null,
    },
  ],
  assets: [
    {
      id: IDS.asset1,
      scopeId: IDS.privateScope,
      visibility: "private" as const,
      name: "Toyota Corolla",
      assetKind: "vehicle",
      currency: "PLN",
      archivedAt: null,
    },
  ],
};

function makeProposal(
  proposalKind: Wave2ProposalKind | Wave3ProposalKind,
  actionPayload: Record<string, unknown>,
  extra: Partial<AiProposalViewDto> = {},
): AiProposalViewDto {
  const meta = REGISTERED_ACTION_METADATA[proposalKind];
  return {
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(TRESO_PROPOSAL_KINDS.indexOf(proposalKind) + 1).padStart(12, "0")}`,
    workspaceId: IDS.workspace,
    scopeId: IDS.privateScope,
    ownerUserId: IDS.user,
    visibility: "private",
    proposalKind,
    status: "pending",
    sourceMode: "assistant_llm",
    title: `Draft ${proposalKind}`,
    rationale: "Structured rationale text below impact header.",
    affectedCount: null,
    ruleProposal: null,
    budgetProposal: null,
    goalProposal: null,
    actionPayload,
    deterministicSummary: null,
    reviewPath: meta.reviewPath,
    allowVisibilityOverride: meta.allowVisibilityOverride,
    destructiveHint: meta.destructiveHint,
    highImpact: meta.highImpact,
    createdByUserId: IDS.user,
    decidedByUserId: null,
    decidedAt: null,
    expiresAt: "2027-12-31T23:59:59.000Z",
    appliedResourceId: null,
    createdAt: "2026-12-29T10:00:00.000Z",
    updatedAt: "2026-12-29T10:00:00.000Z",
    revision: "1",
    ...extra,
  };
}

const SAMPLE_WAVE2_PAYLOADS: Record<Wave2ProposalKind, Record<string, unknown>> = {
  propose_account: {
    name: "Konto oszczędnościowe",
    kind: "savings",
    currency: "PLN",
    openingState: "known",
    openingBalanceMinor: "150000",
    openingBalanceOn: "2026-12-29",
    scopeVisibility: "private",
  },
  propose_account_archive: {
    accountId: IDS.account1,
    accountName: "mBank Osobiste",
    archived: true,
    currentBalanceMinor: "250000",
    currency: "PLN",
  },
  propose_category: {
    name: "Zdrowie",
    kind: "expense",
    parentCategoryId: null,
    scopeVisibility: "private",
  },
  propose_tag: {
    name: "Wakacje",
    color: "emerald",
    scopeVisibility: "private",
  },
  propose_subscription: {
    paymentMethodId: IDS.paymentMethod1,
    payee: "Netflix",
    label: "Netflix 4K",
    amountMinor: "6700",
    currency: "PLN",
    cadence: "monthly",
    nextDueOn: "2027-01-15",
    status: "active",
    notes: "Plan rodzinny",
  },
  propose_subscription_update: {
    subscriptionId: IDS.sub1,
    payee: "Netflix",
    label: "Netflix Standard",
    amountMinor: "4900",
    currency: "PLN",
    cadence: "monthly",
    nextDueOn: "2027-01-20",
    status: "paused",
    before: {
      payee: "Netflix",
      label: "Netflix 4K",
      amountMinor: "6700",
      currency: "PLN",
      cadence: "monthly",
      nextDueOn: "2027-01-15",
      status: "active",
    },
  },
  propose_contract: {
    name: "Internet światłowodowy",
    provider: "Orange",
    policyNumber: "UM-2026-99",
    kind: "telecom",
    startsOn: "2026-01-01",
    endsOn: "2027-12-31",
    autoRenew: true,
    renewalMinor: "9900",
    renewalCurrency: "PLN",
    noticeCount: 1,
    noticeUnit: "months",
    decision: "undecided",
    scopeVisibility: "private",
  },
  propose_contract_update: {
    contractId: IDS.contract1,
    name: "Internet światłowodowy",
    provider: "Orange",
    decision: "cancel",
    endsOn: "2027-06-30",
    autoRenew: false,
    renewalMinor: "10900",
    renewalCurrency: "PLN",
    before: {
      name: "Internet światłowodowy",
      provider: "Orange",
      decision: "undecided",
      endsOn: "2027-12-31",
      autoRenew: true,
      renewalMinor: "9900",
      renewalCurrency: "PLN",
      archived: false,
    },
  },
  propose_project: {
    name: "Remont łazienki",
    currency: "PLN",
    budgetMinor: "1800000",
    status: "planned",
    startsOn: "2027-02-01",
    endsOn: "2027-04-30",
    excludeTypical: true,
    scopeVisibility: "private",
  },
  propose_personal_loan: {
    kind: "lent",
    partyId: IDS.party1,
    principalMinor: "25000",
    currency: "PLN",
    dueOn: "2027-02-01",
    note: "Bilety na koncert",
    scopeVisibility: "private",
  },
  propose_household_settlement: {
    transactionId: IDS.tx1,
    label: "Zakupy tygodniowe",
    amountMinor: "-32000",
    currency: "PLN",
    includeReceipt: true,
    sourceDocumentId: IDS.doc1,
  },
  propose_inbox_book: {
    eventId: IDS.event1,
    action: "book",
    accountId: IDS.account1,
    bookedOn: "2026-12-28",
    amountMinor: "-4590",
    currency: "PLN",
    merchant: "Rossmann",
    transactionTitle: "Płatność kartą",
    categoryId: IDS.category1,
  },
};

const SAMPLE_WAVE3_PAYLOADS: Record<Wave3ProposalKind, Record<string, unknown>> = {
  propose_manual_valuation: {
    kind: "crypto",
    instrument: "BTC",
    currency: "PLN",
    priceDecimal: "380000",
    valuationDay: "2026-12-29",
    scopeVisibility: "private",
  },
  propose_crypto_holding: {
    symbol: "BTC",
    chain: "bitcoin",
    tradeKind: "buy",
    quantityAtoms: "5000000",
    quantityScale: 8,
    costBasisMinor: "1900000",
    costBasisCurrency: "PLN",
    acquiredAt: "2026-12-29",
    taxDay: "2026-12-29",
    scopeVisibility: "private",
  },
  propose_metal_holding: {
    metalCode: "XAU",
    name: "Krugerrand 1 oz",
    form: "coin",
    units: 1,
    grossWeight: "31.1035",
    grossUnit: "g",
    purityPerMille: "916.7",
    acquiredOn: "2026-12-20",
    costMinor: "1150000",
    costCurrency: "PLN",
    scopeVisibility: "private",
  },
  propose_bond_lot: {
    series: "EDO1236",
    units: 50,
    boughtOn: "2026-12-15",
    portfolioId: IDS.portfolio1,
    notes: "Poduszka długoterminowa",
    scopeVisibility: "private",
  },
  propose_portfolio_trade: {
    portfolioId: IDS.portfolio1,
    instrumentSymbol: "VWCE",
    kind: "buy",
    occurredAt: "2026-12-29",
    taxDay: "2026-12-29",
    quantityAtoms: "10000000",
    quantityScale: 6,
    grossMinor: "520000",
    grossCurrency: "PLN",
    feeMinor: "0",
    feeCurrency: "PLN",
    settlementAccountId: IDS.account1,
    postCashMovement: true,
  },
  propose_property_asset: {
    assetKind: "vehicle",
    name: "Toyota Corolla",
    currency: "PLN",
    acquiredOn: "2025-05-10",
    acquisitionCostMinor: "9500000",
    notes: "Hybryda",
    scopeVisibility: "private",
  },
  propose_asset_cost: {
    assetId: IDS.asset1,
    kind: "fuel",
    accountId: IDS.account1,
    bookedOn: "2026-12-28",
    amountMinor: "28000",
    currency: "PLN",
    payee: "Orlen",
    categoryId: IDS.category2,
  },
  propose_business_cost: {
    accountId: IDS.account1,
    bookedOn: "2026-12-28",
    currency: "PLN",
    payee: "Play",
    profileMode: "manual",
    netMinor: "10000",
    vatMinor: "2300",
    deductibleVatMinor: "2300",
    kupMinor: "10000",
    costCenter: "Biuro",
  },
  propose_budget_update: {
    budgetId: IDS.budget1,
    name: "Jedzenie",
    limitMinor: "180000",
    periodKind: "monthly",
    rollover: true,
    before: {
      name: "Jedzenie",
      limitMinor: "150000",
      periodKind: "monthly",
      rollover: false,
      archived: false,
    },
  },
  propose_goal_update: {
    goalId: IDS.goal1,
    name: "Wakacje 2027",
    targetMinor: "1200000",
    currency: "PLN",
    targetOn: "2027-07-01",
    fundingMode: "envelope",
    before: {
      name: "Wakacje",
      targetMinor: "800000",
      currency: "PLN",
      targetOn: "2027-06-01",
      fundingMode: "envelope",
      archived: false,
    },
  },
  propose_rule_update: {
    ruleId: IDS.rule1,
    name: "Biedronka -> Jedzenie",
    pattern: "BIEDRONKA",
    matchField: "payee",
    categoryId: IDS.category2,
    priority: 50,
    enabled: false,
    before: {
      name: "Biedronka",
      pattern: "BIEDRONKA",
      matchField: "payee",
      categoryId: IDS.category1,
      priority: 100,
      enabled: true,
    },
  },
  propose_workspace_modules: {
    enableModules: ["receipts_invoices"],
    disableModules: [],
    autoAddedParentModules: [],
    beforeEnabledModules: ["budgets", "goals"],
  },
};

function stripAttributes(html: string): string {
  return html
    .replace(/data-testid="[^"]*"/g, "")
    .replace(/value="[^"]*"/g, "")
    .replace(/id="[^"]*"/g, "")
    .replace(/<[^>]+>/g, " ");
}

interface ActionPreviewCardExports {
  readonly ActionPreviewCard: unknown;
  readonly createInitialActionDraft: (
    proposal: AiProposalViewDto,
    baseCurrency: string,
    fmtLocale: string,
    referenceData?: typeof REFERENCE_DATA,
  ) => Record<string, unknown>;
  readonly detectChangedDraftFields: (
    proposalKind: AiProposalViewDto["proposalKind"],
    initial: Record<string, unknown>,
    current: Record<string, unknown>,
  ) => ReadonlySet<string>;
  readonly buildApprovalOverrides: (
    proposal: AiProposalViewDto,
    draft: Record<string, unknown>,
    baseCurrency: string,
    referenceData?: typeof REFERENCE_DATA,
    context?: {
      readonly view?: "all" | "mine" | "ours";
      readonly workspaceKind?: "personal" | "household" | "business";
    },
  ) =>
    | { readonly ok: true; readonly overrides: Record<string, unknown> }
    | { readonly ok: false; readonly errorKey: string };
  readonly resolveLiveImpactSummary: (params: {
    readonly proposal: AiProposalViewDto;
    readonly draft: Record<string, unknown>;
    readonly canDecide: boolean;
    readonly liveValidation:
      | { readonly ok: true; readonly overrides: Record<string, unknown> }
      | { readonly ok: false; readonly errorKey: string };
    readonly baseCurrency: string;
    readonly fmtLocale: string;
    readonly accountNameById: ReadonlyMap<string, string>;
    readonly accountCurrencyById: ReadonlyMap<string, string>;
    readonly categoryNameById: ReadonlyMap<string, string>;
    readonly tagNameById: ReadonlyMap<string, string>;
    readonly paymentMethodNameById?: ReadonlyMap<string, string>;
    readonly partyNameById?: ReadonlyMap<string, string>;
    readonly portfolioNameById?: ReadonlyMap<string, string>;
    readonly assetNameById?: ReadonlyMap<string, string>;
  }) => {
    readonly summary: {
      readonly headline: string;
      readonly chips: readonly string[];
      readonly diffRows?: ReadonlyArray<{
        readonly field: string;
        readonly before: string;
        readonly after: string;
      }>;
      readonly cautionLevel: "normal" | "caution";
    };
    readonly valid: boolean;
    readonly validationErrorKey: string | null;
  };
}

describe("Task 4: Wave 2-3 ActionPreviewCard Renderers, Mode A Extensions, Operational Skill UI & 22-Locale Parity", () => {
  it("supports createInitialActionDraft, strict Zod-verified buildApprovalOverrides, and resolveLiveImpactSummary across all 12 Wave 2 + 12 Wave 3 proposal kinds", async () => {
    const mod = await loadWebModule<ActionPreviewCardExports>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );

    const accountNameById = new Map(REFERENCE_DATA.accounts.map((a) => [a.id, a.name]));
    const accountCurrencyById = new Map(REFERENCE_DATA.accounts.map((a) => [a.id, a.currency]));
    const categoryNameById = new Map(REFERENCE_DATA.categories.map((c) => [c.id, c.name]));
    const tagNameById = new Map(REFERENCE_DATA.tags.map((tg) => [tg.id, tg.name]));
    const paymentMethodNameById = new Map(
      REFERENCE_DATA.paymentMethods.map((pm) => [pm.id, pm.label]),
    );
    const partyNameById = new Map(REFERENCE_DATA.localParties.map((p) => [p.id, p.alias]));
    const portfolioNameById = new Map(REFERENCE_DATA.portfolios.map((p) => [p.id, p.name]));
    const assetNameById = new Map(REFERENCE_DATA.assets.map((a) => [a.id, a.name]));

    const allWave23Kinds: ReadonlyArray<Wave2ProposalKind | Wave3ProposalKind> = [
      ...WAVE2_TRESO_PROPOSAL_KINDS,
      ...WAVE3_TRESO_PROPOSAL_KINDS,
    ];
    expect(allWave23Kinds).toHaveLength(24);

    const updateKinds = new Set<string>([
      "propose_subscription_update",
      "propose_contract_update",
      "propose_budget_update",
      "propose_goal_update",
      "propose_rule_update",
    ]);
    const cautionKinds = new Set<string>([
      "propose_account_archive",
      "propose_household_settlement",
      "propose_workspace_modules",
    ]);

    for (const kind of allWave23Kinds) {
      const payload =
        kind in SAMPLE_WAVE2_PAYLOADS
          ? SAMPLE_WAVE2_PAYLOADS[kind as Wave2ProposalKind]
          : SAMPLE_WAVE3_PAYLOADS[kind as Wave3ProposalKind];
      const proposal = makeProposal(kind, payload);

      const draft = mod.createInitialActionDraft(
        proposal,
        "PLN",
        "pl-PL",
        REFERENCE_DATA,
      );
      const built = mod.buildApprovalOverrides(
        proposal,
        draft,
        "PLN",
        REFERENCE_DATA,
        { view: "all", workspaceKind: "household" },
      );

      expect(built.ok, `${kind} buildApprovalOverrides should succeed`).toBe(true);
      if (!built.ok) continue;

      // Every emitted override payload MUST pass the exact server z.strictObject overrideSchema!
      const schemaCheck =
        REGISTERED_ACTION_METADATA[kind].overrideSchema.safeParse(built.overrides);
      expect(
        schemaCheck.success,
        `${kind} overrides failed strict server schema: ${JSON.stringify(
          schemaCheck.success ? null : schemaCheck.error.issues,
        )}`,
      ).toBe(true);

      // Diff-only update cards (propose_goal_update, propose_rule_update) intentionally omit
      // untouched fields so existing filters/archival are never silently overwritten (C3, I5).
      if (kind === "propose_goal_update" || kind === "propose_rule_update") {
        expect(Object.keys(built.overrides)).toEqual([]);
      } else {
        expect(
          Object.keys(built.overrides).length,
          `${kind} should emit structured approval overrides`,
        ).toBeGreaterThan(0);
      }

      const live = mod.resolveLiveImpactSummary({
        proposal,
        draft,
        canDecide: true,
        liveValidation: built,
        baseCurrency: "PLN",
        fmtLocale: "pl-PL",
        accountNameById,
        accountCurrencyById,
        categoryNameById,
        tagNameById,
        paymentMethodNameById,
        partyNameById,
        portfolioNameById,
        assetNameById,
      });

      expect(live.valid, `${kind} live impact should be valid`).toBe(true);
      expect(
        live.summary.headline.trim().length,
        `${kind} deterministic headline should be non-empty`,
      ).toBeGreaterThan(0);
      expect(
        live.summary.headline,
        `${kind} headline must not fall back to proposal.title`,
      ).not.toBe(proposal.title);

      if (updateKinds.has(kind)) {
        expect(
          live.summary.diffRows?.length ?? 0,
          `${kind} must produce before -> after diffRows`,
        ).toBeGreaterThan(0);
      }
      if (cautionKinds.has(kind)) {
        expect(
          live.summary.cautionLevel,
          `${kind} must use cautionLevel="caution"`,
        ).toBe("caution");
      }
    }
  });

  it("renders Wave 2 & Wave 3 ActionPreviewCards with ASI09 impact header above rationale, caution banners, diff tables, zero inline styles, zero blob: URLs, and zero raw UUIDs", async () => {
    const rt = await getSsrRuntime();
    const { ActionPreviewCard } = await loadWebModule<ActionPreviewCardExports>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );
    const i18n = rt.createTestI18n("pl");

    const sampleKinds: ReadonlyArray<Wave2ProposalKind | Wave3ProposalKind> = [
      "propose_account_archive",
      "propose_subscription",
      "propose_subscription_update",
      "propose_household_settlement",
      "propose_manual_valuation",
      "propose_budget_update",
      "propose_workspace_modules",
    ];

    for (const kind of sampleKinds) {
      const payload =
        kind in SAMPLE_WAVE2_PAYLOADS
          ? SAMPLE_WAVE2_PAYLOADS[kind as Wave2ProposalKind]
          : SAMPLE_WAVE3_PAYLOADS[kind as Wave3ProposalKind];
      const proposal = makeProposal(kind, payload);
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
              referenceData: REFERENCE_DATA,
            }),
          ),
        ),
      );

      expect(html, `${kind} card testid`).toContain(`data-testid="proposal-card-${proposal.id}"`);
      const impactIdx = html.indexOf('data-testid="proposal-deterministic-impact"');
      const rationaleIdx = html.indexOf('data-testid="proposal-rationale"');
      expect(impactIdx, `${kind} deterministic impact present`).toBeGreaterThan(-1);
      expect(rationaleIdx, `${kind} rationale below impact`).toBeGreaterThan(impactIdx);

      // Strict CSP: zero blob: URLs in rendered HTML
      expect(html, `${kind} no blob: URL`).not.toContain("blob:");

      // Zero raw UUID leaks in visible text
      const visibleText = stripAttributes(html);
      expect(visibleText.match(RAW_UUID_RE), `${kind} zero raw UUIDs`).toBeNull();

      if (
        kind === "propose_account_archive" ||
        kind === "propose_household_settlement" ||
        kind === "propose_workspace_modules"
      ) {
        expect(html, `${kind} caution banner`).toContain(
          'data-testid="proposal-caution-banner"',
        );
      }
      if (kind === "propose_subscription_update" || kind === "propose_budget_update") {
        expect(html, `${kind} diff table`).toContain(
          'data-testid="proposal-diff-table"',
        );
      }
    }

    // Strict CSP source audit across all new and updated Treso UI files
    for (const relPath of [
      "apps/web/src/treso/cards/Wave2ActionFields.tsx",
      "apps/web/src/treso/cards/Wave3ActionFields.tsx",
      "apps/web/src/treso/ActionPreviewCard.tsx",
      "apps/web/src/treso/TresoChat.tsx",
      "apps/web/src/treso/TresoDrawer.tsx",
    ]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
      expect(src, `${relPath} must not contain inline style={{`).not.toContain(
        "style={{",
      );
      expect(src, `${relPath} must not contain inline style="`).not.toMatch(
        /\sstyle="/,
      );
    }
  });

  it("parses Mode A local commands for 'subskrypcja Netflix 49' and 'wycena BTC 380000' with zero network calls and accepts Wave 2-3 proposals in PostTresoProposalBodySchema", () => {
    const parseLocalTresoCommand = (
      localParserMod as unknown as {
        parseLocalTresoCommand?: typeof localParserMod.parseTresoLocalCommand;
      }
    ).parseLocalTresoCommand;
    expect(typeof parseLocalTresoCommand).toBe("function");

    const opts = {
      today: "2026-12-29",
      baseCurrency: "PLN",
      locale: "pl",
    };

    const parsedSub = parseLocalTresoCommand!("subskrypcja Netflix 49", opts);
    expect(parsedSub).toMatchObject({
      kind: "subscription",
      payee: "Netflix",
      amountMinor: "4900",
      currency: "PLN",
      cadence: "monthly",
      nextDueOn: "2026-12-29",
    });

    const parsedSubEn = parseLocalTresoCommand!(
      "subscription Spotify 11.99 EUR yearly 2027-01-15",
      { ...opts, locale: "en" },
    );
    expect(parsedSubEn).toMatchObject({
      kind: "subscription",
      payee: "Spotify",
      amountMinor: "1199",
      currency: "EUR",
      cadence: "yearly",
      nextDueOn: "2027-01-15",
    });

    const parsedVal = parseLocalTresoCommand!("wycena BTC 380000", opts);
    expect(parsedVal).toMatchObject({
      kind: "manual_valuation",
      assetKind: "crypto",
      instrument: "BTC",
      priceDecimal: "380000",
      currency: "PLN",
      valuationDay: "2026-12-29",
    });

    const parsedValEquity = parseLocalTresoCommand!(
      "valuation VWCE 125.50 EUR 2026-12-28",
      { ...opts, locale: "en" },
    );
    expect(parsedValEquity).toMatchObject({
      kind: "manual_valuation",
      assetKind: "equity",
      instrument: "VWCE",
      priceDecimal: "125.50",
      currency: "EUR",
      valuationDay: "2026-12-28",
    });

    // PostTresoProposalBodySchema must accept Wave 2-3 proposals (including propose_workspace_modules)
    expect(
      PostTresoProposalBodySchema.safeParse({
        proposalKind: "propose_workspace_modules",
        args: {
          title: "Enable Receipts & Invoices",
          rationale: "Owner requested receipt staging.",
          enableModules: ["receipts_invoices"],
        },
        view: "all",
        sourceMode: "local_quick_action",
      }).success,
    ).toBe(true);
  });

  it("renders operational skill badge in TresoChat and offers 1-click propose_workspace_modules for owners (and localized notice only for member/viewer) when receipts_invoices is disabled", async () => {
    const rt = await getSsrRuntime();
    const { TresoChat } = await loadWebModule<{ TresoChat: unknown }>(
      "apps/web/src/treso/TresoChat.tsx",
    );
    const i18n = rt.createTestI18n("pl");

    const skills: readonly AiSkillMetaViewDto[] = [
      {
        name: "monthly-review",
        title: "Monthly Review",
        description: "Analytical review",
        allowedTools: ["get_spending_breakdown"],
        readOnly: true,
      },
      {
        name: "quick-ledger-entry",
        title: "Quick Ledger Entry",
        description: "Draft ledger proposals",
        allowedTools: ["list_accounts", "propose_transaction"],
        readOnly: false,
      },
      {
        name: "workspace-setup-coach",
        title: "Workspace Setup Coach",
        description: "Owner module coach",
        allowedTools: ["list_workspace_modules", "propose_workspace_modules"],
        readOnly: false,
      },
    ];

    const renderChat = (workspaceRole: "owner" | "member" | "viewer") =>
      rt.renderToStaticMarkup(
        rt.React.createElement(
          rt.I18nextProvider,
          { i18n },
          rt.React.createElement(
            rt.PrivacyModeProvider,
            null,
            rt.React.createElement(TresoChat, {
              variant: "drawer",
              locale: "pl",
              baseCurrency: "PLN",
              view: "all",
              workspaceKind: "household",
              workspaceRole,
              receiptsModuleEnabled: false,
              initialShowReceiptsDisabledNotice: true,
              screenId: "dashboard",
              messages: [],
              skills,
              selectedSkillId: null,
              isSending: false,
              thinkingStage: 0,
              error: null,
              notice: null,
              celebrating: false,
              canQueryNow: true,
              canWrite: workspaceRole !== "viewer",
              providerPill: {
                kind: "openai",
                host: "api.openai.com",
                model: "gpt-4.1-mini",
                isLocal: false,
              },
              disablingAi: false,
              onSelectSkill: () => {},
              onSendMessage: async () => true,
              onAttachReceipt: async () => true,
              onEnableReceiptsModule: async () => null,
              onClearConversation: () => {},
              onDisableAi: async () => true,
              onOpenAiSettings: () => {},
              onOpenSetup: () => {},
            }),
          ),
        ),
      );

    const ownerHtml = renderChat("owner");
    expect(ownerHtml).toContain('data-testid="skill-chip-monthly-review"');
    expect(ownerHtml).toContain('data-testid="skill-chip-quick-ledger-entry"');
    expect(ownerHtml).toContain('data-testid="skill-chip-workspace-setup-coach"');
    expect(ownerHtml).toContain('data-testid="skill-operational-badge"');
    expect(ownerHtml).toContain('data-testid="treso-receipts-disabled-notice"');
    expect(ownerHtml).toContain('data-testid="treso-enable-receipts-proposal-btn"');

    const memberHtml = renderChat("member");
    expect(memberHtml).toContain('data-testid="skill-chip-quick-ledger-entry"');
    expect(memberHtml).toContain('data-testid="skill-operational-badge"');
    expect(memberHtml).not.toContain('data-testid="skill-chip-workspace-setup-coach"');
    expect(memberHtml).toContain('data-testid="treso-receipts-disabled-notice"');
    expect(memberHtml).not.toContain('data-testid="treso-enable-receipts-proposal-btn"');
    expect(memberHtml).not.toContain("MODULE_DISABLED");

    const viewerHtml = renderChat("viewer");
    expect(viewerHtml).toContain('data-testid="skill-chip-monthly-review"');
    expect(viewerHtml).not.toContain('data-testid="skill-operational-badge"');
    expect(viewerHtml).not.toContain('data-testid="skill-chip-quick-ledger-entry"');
    expect(viewerHtml).not.toContain('data-testid="skill-chip-workspace-setup-coach"');
    expect(viewerHtml).toContain('data-testid="treso-receipts-disabled-notice"');
    expect(viewerHtml).not.toContain('data-testid="treso-enable-receipts-proposal-btn"');
    expect(viewerHtml).not.toContain("MODULE_DISABLED");
  });

  it("supports reversible workspace module toggles, detects Wave 2-3 modified draft fields, rejects zero decimals, and keeps fallback pickers accessible", async () => {
    const rt = await getSsrRuntime();
    const i18n = rt.createTestI18n("pl");
    const cardMod = await loadWebModule<ActionPreviewCardExports>(
      "apps/web/src/treso/ActionPreviewCard.tsx",
    );
    const wave2Mod = await loadWebModule<{ Wave2ActionFields: unknown }>(
      "apps/web/src/treso/cards/Wave2ActionFields.tsx",
    );
    const wave3Mod = await loadWebModule<{
      Wave3ActionFields: unknown;
      toggleWorkspaceModuleDraft: (
        prev: Record<string, unknown>,
        bucket: "enable" | "disable",
        modKey: string,
      ) => Record<string, unknown>;
    }>("apps/web/src/treso/cards/Wave3ActionFields.tsx");

    // 1. Reversible propose_workspace_modules pill toggle (Finding #2)
    const modProposal = makeProposal("propose_workspace_modules", {
      enableModules: ["receipts_invoices", "contracts"],
      disableModules: ["projects"],
      autoAddedParentModules: [],
      beforeEnabledModules: ["budgets", "projects"],
    });
    const modInitial = cardMod.createInitialActionDraft(
      modProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const w3Init = modInitial.wave3 as Record<string, unknown>;
    const w3ToggledOff = wave3Mod.toggleWorkspaceModuleDraft(
      w3Init,
      "enable",
      "receipts_invoices",
    );
    expect(w3ToggledOff.enableModules).toEqual(["contracts"]);
    expect(w3ToggledOff.initialEnableModules).toEqual([
      "receipts_invoices",
      "contracts",
    ]);

    const toggledOffHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(wave3Mod.Wave3ActionFields, {
          kind: "propose_workspace_modules",
          draft: w3ToggledOff,
          onChange: () => {},
          isPrivacyHidden: false,
          fieldGridClass: "grid",
          fieldCardGridClass: "grid",
          fieldFullSpanClass: "",
          scopedAccounts: REFERENCE_DATA.accounts,
          scopedCategories: REFERENCE_DATA.categories,
          scopedPortfolios: REFERENCE_DATA.portfolios,
          scopedAssets: REFERENCE_DATA.assets,
        }),
      ),
    );
    // Pill stays in DOM with aria-pressed="false" so user can toggle it back on
    expect(toggledOffHtml).toContain(
      'data-testid="workspace-module-enable-receipts_invoices" aria-pressed="false"',
    );
    expect(toggledOffHtml).toContain(
      'data-testid="workspace-module-enable-contracts" aria-pressed="true"',
    );

    const w3ToggledBackOn = wave3Mod.toggleWorkspaceModuleDraft(
      w3ToggledOff,
      "enable",
      "receipts_invoices",
    );
    expect(w3ToggledBackOn.enableModules).toEqual([
      "contracts",
      "receipts_invoices",
    ]);

    // 2. detectChangedDraftFields for Wave 2 & Wave 3 edits (Finding #3)
    const subProposal = makeProposal(
      "propose_subscription",
      SAMPLE_WAVE2_PAYLOADS.propose_subscription,
    );
    const subInit = cardMod.createInitialActionDraft(
      subProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    expect(
      cardMod.detectChangedDraftFields("propose_subscription", subInit, subInit)
        .size,
    ).toBe(0);
    const subEdited = {
      ...subInit,
      wave2: {
        ...(subInit.wave2 as Record<string, unknown>),
        subAmountDecimal: "79,00",
      },
    };
    const subChanged = cardMod.detectChangedDraftFields(
      "propose_subscription",
      subInit,
      subEdited,
    );
    expect(subChanged.has("wave2.subAmountDecimal")).toBe(true);

    const valProposal = makeProposal(
      "propose_manual_valuation",
      SAMPLE_WAVE3_PAYLOADS.propose_manual_valuation,
    );
    const valInit = cardMod.createInitialActionDraft(
      valProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    expect(
      cardMod.detectChangedDraftFields(
        "propose_manual_valuation",
        valInit,
        valInit,
      ).size,
    ).toBe(0);
    const valEdited = {
      ...valInit,
      wave3: {
        ...(valInit.wave3 as Record<string, unknown>),
        valuationPriceDecimal: "395000",
      },
    };
    expect(
      cardMod
        .detectChangedDraftFields(
          "propose_manual_valuation",
          valInit,
          valEdited,
        )
        .has("wave3.valuationPriceDecimal"),
    ).toBe(true);

    const modEdited = { ...modInitial, wave3: w3ToggledOff };
    expect(
      cardMod
        .detectChangedDraftFields(
          "propose_workspace_modules",
          modInitial,
          modEdited,
        )
        .has("wave3.enableModules"),
    ).toBe(true);

    // 3. Reject "0" and "0.00" in strict positive decimal validation (Wave 3 polish)
    const zeroValRes = cardMod.buildApprovalOverrides(
      valProposal,
      {
        ...valInit,
        wave3: {
          ...(valInit.wave3 as Record<string, unknown>),
          valuationPriceDecimal: "0.00",
        },
      },
      "PLN",
      REFERENCE_DATA,
    );
    expect(zeroValRes).toEqual({
      ok: false,
      errorKey: "tresoAction.validation.amountRequired",
    });

    const metalProposal = makeProposal(
      "propose_metal_holding",
      SAMPLE_WAVE3_PAYLOADS.propose_metal_holding,
    );
    const metalInit = cardMod.createInitialActionDraft(
      metalProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const zeroWeightRes = cardMod.buildApprovalOverrides(
      metalProposal,
      {
        ...metalInit,
        wave3: {
          ...(metalInit.wave3 as Record<string, unknown>),
          metalGrossWeight: "0",
        },
      },
      "PLN",
      REFERENCE_DATA,
    );
    expect(zeroWeightRes).toEqual({
      ok: false,
      errorKey: "tresoAction.validation.amountRequired",
    });

    // 4. Wave 2 picker polish: clearing paymentMethodId keeps Account picker visible on propose_subscription,
    //    and clearing loanPartyId keeps Local Party Select visible alongside alias input on propose_personal_loan
    const subNoPmHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(wave2Mod.Wave2ActionFields, {
          kind: "propose_subscription",
          draft: {
            ...(subInit.wave2 as Record<string, unknown>),
            paymentMethodId: "",
          },
          onChange: () => {},
          isPrivacyHidden: false,
          fieldGridClass: "grid",
          fieldCardGridClass: "grid",
          fieldFullSpanClass: "",
          scopedAccounts: REFERENCE_DATA.accounts,
          scopedCategories: REFERENCE_DATA.categories,
          scopedPaymentMethods: REFERENCE_DATA.paymentMethods,
          scopedLocalParties: REFERENCE_DATA.localParties,
        }),
      ),
    );
    expect(subNoPmHtml).toContain('aria-label="Metoda płatności"');
    expect(subNoPmHtml).toContain('aria-label="Konto"');

    const loanProposal = makeProposal(
      "propose_personal_loan",
      SAMPLE_WAVE2_PAYLOADS.propose_personal_loan,
    );
    const loanInit = cardMod.createInitialActionDraft(
      loanProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const loanNoPartyHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(wave2Mod.Wave2ActionFields, {
          kind: "propose_personal_loan",
          draft: {
            ...(loanInit.wave2 as Record<string, unknown>),
            loanPartyId: "",
            loanPartyAlias: "Nowa osoba",
          },
          onChange: () => {},
          isPrivacyHidden: false,
          fieldGridClass: "grid",
          fieldCardGridClass: "grid",
          fieldFullSpanClass: "",
          scopedAccounts: REFERENCE_DATA.accounts,
          scopedCategories: REFERENCE_DATA.categories,
          scopedPaymentMethods: REFERENCE_DATA.paymentMethods,
          scopedLocalParties: REFERENCE_DATA.localParties,
        }),
      ),
    );
    expect(loanNoPartyHtml).toContain('role="combobox"');
    expect(loanNoPartyHtml).toContain('value="Nowa osoba"');

    // 5. C2: propose_inbox_book renders explicit shareToHousehold checkbox + warning, forcePostNew, and linked tx disclosure
    const inboxShareProposal = makeProposal("propose_inbox_book", {
      ...SAMPLE_WAVE2_PAYLOADS.propose_inbox_book,
      shareToHousehold: true,
      forcePostNew: false,
      linkExistingTransactionId: IDS.tx1,
      accountVisibility: "private",
    });
    const inboxInit = cardMod.createInitialActionDraft(
      inboxShareProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const inboxHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(wave2Mod.Wave2ActionFields, {
          kind: "propose_inbox_book",
          draft: inboxInit.wave2,
          onChange: () => {},
          isPrivacyHidden: false,
          fmtLocale: "pl-PL",
          fieldGridClass: "grid",
          fieldCardGridClass: "grid",
          fieldFullSpanClass: "",
          scopedAccounts: REFERENCE_DATA.accounts,
          scopedCategories: REFERENCE_DATA.categories,
          scopedPaymentMethods: REFERENCE_DATA.paymentMethods,
          scopedLocalParties: REFERENCE_DATA.localParties,
        }),
      ),
    );
    expect(inboxHtml).toContain('data-testid="inbox-share-to-household-checkbox"');
    expect(inboxHtml).toContain('data-testid="inbox-share-to-household-warning"');
    expect(inboxHtml).toContain('data-testid="inbox-force-post-new-checkbox"');
    expect(inboxHtml).toContain('data-testid="inbox-link-existing-disclosure"');
    // Zero raw UUID leaks in visible text of inbox link disclosure
    expect(stripAttributes(inboxHtml).match(RAW_UUID_RE)).toBeNull();

    // 6. C3: untouched propose_rule_update omits pattern & matchField (even for zero-text / regex rules)
    const zeroTextRuleProposal = makeProposal("propose_rule_update", {
      ruleId: IDS.rule1,
      enabled: false,
      before: {
        name: "Account-only rule",
        pattern: null,
        matchField: null,
        isRegex: false,
        hasNonTextFilters: true,
        categoryId: IDS.category1,
        priority: 100,
        enabled: true,
      },
    });
    const zeroRuleInit = cardMod.createInitialActionDraft(
      zeroTextRuleProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const zeroRuleBuilt = cardMod.buildApprovalOverrides(
      zeroTextRuleProposal,
      zeroRuleInit,
      "PLN",
      REFERENCE_DATA,
    );
    expect(zeroRuleBuilt).toEqual({ ok: true, overrides: {} });

    // 7. I5: propose_goal_update toggling archived ONLY emits { archived: true } with zero unchanged fields
    const goalProposal = makeProposal(
      "propose_goal_update",
      SAMPLE_WAVE3_PAYLOADS.propose_goal_update,
    );
    const goalInit = cardMod.createInitialActionDraft(
      goalProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const goalArchiveOnly = cardMod.buildApprovalOverrides(
      goalProposal,
      {
        ...goalInit,
        wave3: {
          ...(goalInit.wave3 as Record<string, unknown>),
          goalArchived: true,
        },
      },
      "PLN",
      REFERENCE_DATA,
    );
    expect(goalArchiveOnly).toEqual({
      ok: true,
      overrides: { archived: true },
    });

    // 8. I6: propose_subscription renders split breakdown & flags lowered amountMinor invalidating an exact split
    const exactSplitSubProposal = makeProposal("propose_subscription", {
      ...SAMPLE_WAVE2_PAYLOADS.propose_subscription,
      amountMinor: "6000",
      split: {
        splitMode: "exact",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        ownMinor: "2000",
        receivableMinor: "4000",
        participants: [
          {
            partyId: IDS.party1,
            partyAlias: "Kasia",
            exactMinor: "4000",
            computedShareMinor: "4000",
          },
        ],
      },
    });
    const exactSubInit = cardMod.createInitialActionDraft(
      exactSplitSubProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const loweredSubDraft = {
      ...exactSubInit,
      wave2: {
        ...(exactSubInit.wave2 as Record<string, unknown>),
        subAmountDecimal: "30,00",
      },
    };
    const loweredBuilt = cardMod.buildApprovalOverrides(
      exactSplitSubProposal,
      loweredSubDraft,
      "PLN",
      REFERENCE_DATA,
    );
    expect(loweredBuilt).toEqual({
      ok: false,
      errorKey: "tresoAction.validation.splitAmountInvalid",
    });
    const loweredSubHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(wave2Mod.Wave2ActionFields, {
          kind: "propose_subscription",
          draft: loweredSubDraft.wave2,
          onChange: () => {},
          isPrivacyHidden: false,
          fmtLocale: "pl-PL",
          fieldGridClass: "grid",
          fieldCardGridClass: "grid",
          fieldFullSpanClass: "",
          scopedAccounts: REFERENCE_DATA.accounts,
          scopedCategories: REFERENCE_DATA.categories,
          scopedPaymentMethods: REFERENCE_DATA.paymentMethods,
          scopedLocalParties: REFERENCE_DATA.localParties,
        }),
      ),
    );
    expect(loweredSubHtml).toContain('data-testid="wave2-subscription-split-preview"');
    expect(loweredSubHtml).toContain('data-testid="wave2-subscription-split-error"');

    // 9. M3: toggleWorkspaceModuleDraft recomputes autoAddedParentModules live on toggle
    const m3ModProposal = makeProposal("propose_workspace_modules", {
      enableModules: ["asset_costs"],
      disableModules: [],
      autoAddedParentModules: ["investments_net_worth"],
      beforeEnabledModules: ["budgets", "goals"],
    });
    const m3ModInit = cardMod.createInitialActionDraft(
      m3ModProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const m3W3Init = m3ModInit.wave3 as {
      enableModules: string[];
      autoAddedParentModules: string[];
    };
    expect(m3W3Init.autoAddedParentModules).toEqual(["investments_net_worth"]);

    const m3Wave3Mod = await loadWebModule<{
      toggleWorkspaceModuleDraft: (
        prev: Record<string, unknown>,
        bucket: "enable" | "disable",
        modKey: string,
      ) => {
        enableModules: string[];
        autoAddedParentModules: string[];
      };
    }>("apps/web/src/treso/cards/Wave3ActionFields.tsx");
    const afterUntoggle = m3Wave3Mod.toggleWorkspaceModuleDraft(
      m3W3Init as unknown as Record<string, unknown>,
      "enable",
      "asset_costs",
    );
    expect(afterUntoggle.enableModules).toEqual([]);
    expect(afterUntoggle.autoAddedParentModules).toEqual([]);

    const afterRetoggle = m3Wave3Mod.toggleWorkspaceModuleDraft(
      afterUntoggle as unknown as Record<string, unknown>,
      "enable",
      "asset_costs",
    );
    expect(afterRetoggle.enableModules).toEqual(["asset_costs"]);
    expect(afterRetoggle.autoAddedParentModules).toEqual(["investments_net_worth"]);

    // 10. Residual I4: exact personal loan with 30 PLN sourceAmountMinor + 10 PLN exactMinor (totalMinor omitted)
    // displays 10,00 PLN (NOT 30,00 PLN) in BOTH createInitialActionDraft and resolveLiveImpactSummary!
    const exactLoanProposal = makeProposal("propose_personal_loan", {
      kind: "expense",
      currency: "PLN",
      transactionId: IDS.tx1,
      splitId: "12121212-1212-4121-8121-121212121212",
      sourceAmountMinor: "3000",
      splitMode: "exact",
      participants: [{ partyId: IDS.party1, partyAlias: "Kasia", exactMinor: "1000" }],
      scopeVisibility: "private",
      targetVisibility: "private",
      allowVisibilityOverride: false,
    });
    const exactLoanDraft = cardMod.createInitialActionDraft(
      exactLoanProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    expect(
      (exactLoanDraft.wave2 as { loanPrincipalDecimal: string }).loanPrincipalDecimal,
    ).toBe("10,00");
    const exactLoanOverrides = cardMod.buildApprovalOverrides(
      exactLoanProposal,
      exactLoanDraft,
      "PLN",
      REFERENCE_DATA,
    );
    expect(exactLoanOverrides.ok).toBe(true);
    const exactLoanLive = cardMod.resolveLiveImpactSummary({
      proposal: exactLoanProposal,
      draft: exactLoanDraft,
      canDecide: true,
      liveValidation: exactLoanOverrides,
      baseCurrency: "PLN",
      fmtLocale: "pl-PL",
      accountNameById: new Map(REFERENCE_DATA.accounts.map((a) => [a.id, a.name])),
      accountCurrencyById: new Map(
        REFERENCE_DATA.accounts.map((a) => [a.id, a.currency]),
      ),
      categoryNameById: new Map(
        REFERENCE_DATA.categories.map((c) => [c.id, c.name]),
      ),
      tagNameById: new Map(REFERENCE_DATA.tags.map((t) => [t.id, t.name])),
      paymentMethodNameById: new Map(
        REFERENCE_DATA.paymentMethods.map((pm) => [pm.id, pm.label]),
      ),
      partyNameById: new Map(
        REFERENCE_DATA.localParties.map((p) => [p.id, p.alias]),
      ),
    });
    expect(exactLoanLive.valid).toBe(true);
    expect(exactLoanLive.summary.headline).toMatch(/10[.,]00/);
    expect(exactLoanLive.summary.headline).not.toMatch(/30[.,]00/);

    // 11. Residual I6a + I6b: 6-participant subscription discloses all 6 aliases/shares (no truncation),
    // and enabled: false + autoAccrue: true displays Split disabled and NEVER Auto-accrue!
    const sixPartSubProposal = makeProposal("propose_subscription", {
      ...SAMPLE_WAVE2_PAYLOADS.propose_subscription,
      amountMinor: "6000",
      split: {
        splitMode: "equal",
        ownerIncluded: false,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: true,
        ownMinor: "0",
        receivableMinor: "6000",
        participants: [
          { partyAlias: "P1", computedShareMinor: "1000" },
          { partyAlias: "P2", computedShareMinor: "1000" },
          { partyAlias: "P3", computedShareMinor: "1000" },
          { partyAlias: "P4", computedShareMinor: "1000" },
          { partyAlias: "P5", computedShareMinor: "1000" },
          { partyAlias: "P6", computedShareMinor: "1000" },
        ],
      },
    });
    const sixSubDraft = cardMod.createInitialActionDraft(
      sixPartSubProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const sixSubOverrides = cardMod.buildApprovalOverrides(
      sixPartSubProposal,
      sixSubDraft,
      "PLN",
      REFERENCE_DATA,
    );
    const sixSubLive = cardMod.resolveLiveImpactSummary({
      proposal: sixPartSubProposal,
      draft: sixSubDraft,
      canDecide: true,
      liveValidation: sixSubOverrides,
      baseCurrency: "PLN",
      fmtLocale: "pl-PL",
      accountNameById: new Map(REFERENCE_DATA.accounts.map((a) => [a.id, a.name])),
      accountCurrencyById: new Map(
        REFERENCE_DATA.accounts.map((a) => [a.id, a.currency]),
      ),
      categoryNameById: new Map(
        REFERENCE_DATA.categories.map((c) => [c.id, c.name]),
      ),
      tagNameById: new Map(REFERENCE_DATA.tags.map((t) => [t.id, t.name])),
      paymentMethodNameById: new Map(
        REFERENCE_DATA.paymentMethods.map((pm) => [pm.id, pm.label]),
      ),
      partyNameById: new Map(
        REFERENCE_DATA.localParties.map((p) => [p.id, p.alias]),
      ),
    });
    for (const alias of ["P1", "P2", "P3", "P4", "P5", "P6"]) {
      expect(
        sixSubLive.summary.chips.some(
          (c) => c.includes(alias) && /10[.,]00/.test(c),
        ),
      ).toBe(true);
    }
    expect(sixSubLive.summary.chips).not.toContain("+2");

    const disabledSubProposal = makeProposal("propose_subscription", {
      ...SAMPLE_WAVE2_PAYLOADS.propose_subscription,
      amountMinor: "6000",
      split: {
        splitMode: "equal",
        ownerIncluded: true,
        dueOffsetDays: 7,
        autoAccrue: true,
        enabled: false,
        ownMinor: "3000",
        receivableMinor: "3000",
        participants: [
          { partyId: IDS.party1, partyAlias: "Kasia", computedShareMinor: "3000" },
        ],
      },
    });
    const disabledSubDraft = cardMod.createInitialActionDraft(
      disabledSubProposal,
      "PLN",
      "pl-PL",
      REFERENCE_DATA,
    );
    const disabledSubOverrides = cardMod.buildApprovalOverrides(
      disabledSubProposal,
      disabledSubDraft,
      "PLN",
      REFERENCE_DATA,
    );
    const disabledSubLive = cardMod.resolveLiveImpactSummary({
      proposal: disabledSubProposal,
      draft: disabledSubDraft,
      canDecide: true,
      liveValidation: disabledSubOverrides,
      baseCurrency: "PLN",
      fmtLocale: "pl-PL",
      accountNameById: new Map(REFERENCE_DATA.accounts.map((a) => [a.id, a.name])),
      accountCurrencyById: new Map(
        REFERENCE_DATA.accounts.map((a) => [a.id, a.currency]),
      ),
      categoryNameById: new Map(
        REFERENCE_DATA.categories.map((c) => [c.id, c.name]),
      ),
      tagNameById: new Map(REFERENCE_DATA.tags.map((t) => [t.id, t.name])),
      paymentMethodNameById: new Map(
        REFERENCE_DATA.paymentMethods.map((pm) => [pm.id, pm.label]),
      ),
      partyNameById: new Map(
        REFERENCE_DATA.localParties.map((p) => [p.id, p.alias]),
      ),
    });
    const disabledSummaryChips = disabledSubLive.summary.chips.join(" | ");
    expect(disabledSummaryChips).toMatch(/Podział wyłączony|Split disabled/i);
    expect(disabledSummaryChips).not.toMatch(/Auto-naliczanie|Auto-accrue/i);

    const disabledSubHtml = rt.renderToStaticMarkup(
      rt.React.createElement(
        rt.I18nextProvider,
        { i18n },
        rt.React.createElement(wave2Mod.Wave2ActionFields, {
          kind: "propose_subscription",
          draft: disabledSubDraft.wave2,
          onChange: () => {},
          isPrivacyHidden: false,
          fmtLocale: "pl-PL",
          fieldGridClass: "grid",
          fieldCardGridClass: "grid",
          fieldFullSpanClass: "",
          scopedAccounts: REFERENCE_DATA.accounts,
          scopedCategories: REFERENCE_DATA.categories,
          scopedPaymentMethods: REFERENCE_DATA.paymentMethods,
          scopedLocalParties: REFERENCE_DATA.localParties,
        }),
      ),
    );
    expect(disabledSubHtml).toMatch(/Podział wyłączony|Split disabled/i);
    expect(disabledSubHtml).not.toMatch(/Auto-naliczanie|Auto-accrue/i);
  });

  it("synchronizes all 31 proposalKinds and all 6 operational skills across all 22 locales", () => {
    for (const locale of ALL_22_LOCALES) {
      const aiJson = JSON.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, `apps/web/src/locales/${locale}/ai.json`),
          "utf8",
        ),
      ) as {
        assistant?: {
          proposalKinds?: Record<string, string>;
          skillCatalog?: Record<string, { title?: string; description?: string }>;
          skillStarterPrompts?: Record<string, string>;
          skillOperationalBadge?: string;
        };
      };

      for (const kind of TRESO_PROPOSAL_KINDS) {
        expect(
          aiJson.assistant?.proposalKinds?.[kind]?.trim().length ?? 0,
          `${locale}/ai.json missing assistant.proposalKinds.${kind}`,
        ).toBeGreaterThan(0);
      }

      for (const skill of OPERATIONAL_SKILLS) {
        expect(
          aiJson.assistant?.skillCatalog?.[skill]?.title?.trim().length ?? 0,
          `${locale}/ai.json missing assistant.skillCatalog.${skill}.title`,
        ).toBeGreaterThan(0);
        expect(
          aiJson.assistant?.skillCatalog?.[skill]?.description?.trim().length ?? 0,
          `${locale}/ai.json missing assistant.skillCatalog.${skill}.description`,
        ).toBeGreaterThan(0);
        expect(
          aiJson.assistant?.skillStarterPrompts?.[skill]?.trim().length ?? 0,
          `${locale}/ai.json missing assistant.skillStarterPrompts.${skill}`,
        ).toBeGreaterThan(0);
      }

      expect(
        aiJson.assistant?.skillOperationalBadge?.trim().length ?? 0,
        `${locale}/ai.json missing assistant.skillOperationalBadge`,
      ).toBeGreaterThan(0);
    }
  });
});
