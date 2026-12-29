import { z } from "zod";
import {
  ASSISTANT_CONTEXT_READ_TOOL_NAMES,
  type AssistantContextReadToolName,
} from "./aiToolNames.js";
import {
  addCardSecretIssues,
  AI_TOOL_DEFINITIONS,
  AiToolCurrencySchema,
  AiToolIsoDaySchema,
  AiToolMonthSchema,
  AiToolNonNegativeMinorSchema,
  AiToolPositiveMinorSchema,
  AiToolScopeVisibilitySchema,
  AiToolUuidSchema,
  AiToolViewSchema,
  isReadonlyAiToolName,
  isSkillContextReadonlyToolName,
  type OpenAiFunctionToolSpec,
  ProposeBudgetArgsSchema,
  ProposeGoalArgsSchema,
  ProposeRuleArgsSchema,
  type ReadonlyAiToolName,
  SKILL_CONTEXT_READONLY_TOOL_DEFINITIONS,
  type SkillContextReadonlyToolName,
} from "./aiTools.js";
import {
  BUDGET_PERIOD_KINDS,
  BUDGET_THRESHOLDS,
  MAX_BUDGET_CATEGORIES,
} from "./budgets.js";
import {
  CONTRACT_DECISIONS,
  CONTRACT_KINDS,
  CONTRACT_NOTICE_UNITS,
} from "./contracts.js";
import { GOAL_FUNDING_MODES } from "./goals.js";
import { CATEGORY_KINDS } from "./ledger.js";
import { MODULE_KEYS, type ModuleKey } from "./modules.js";
import { ACCOUNT_KINDS } from "./money.js";
import {
  PERSONAL_LOAN_KINDS,
  PERSONAL_LOAN_SPLIT_MODES,
} from "./personalLoans.js";
import { PROJECT_STATUSES } from "./projects.js";
import {
  SUBSCRIPTION_CADENCES,
  SUBSCRIPTION_STATUSES,
} from "./subscriptions.js";
import {
  MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS,
  MAX_SUBSCRIPTION_SPLIT_PARTICIPANTS,
  MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT,
  SUBSCRIPTION_SPLIT_MODES,
} from "./subscriptionSplits.js";
import {
  isRegisteredProposalKind,
  isWave1ProposalKind,
  type RegisteredProposalKind,
  TRESO_ACTION_DOMAINS,
  type TresoActionDomain,
  type TresoActionUiMeta,
  type TresoProposalKind,
  WAVE1_ACTION_UI_METADATA,
  WAVE2_ACTION_UI_METADATA,
  WAVE3_ACTION_UI_METADATA,
  type Wave1ProposalKind,
  type Wave2ProposalKind,
  type Wave3ProposalKind,
} from "./tresoActionUi.js";
import { ASSET_COST_KINDS } from "./wealth/assetCosts.js";
import { CRYPTO_MANUAL_CHAINS } from "./wealth/crypto.js";
import { PROPERTY_ASSET_KINDS } from "./wealth/loans.js";
import {
  METAL_DISPLAY_UNITS,
  METAL_FORMS,
  PRECIOUS_METAL_CODES,
} from "./wealth/metals.js";
import {
  INSTRUMENT_KINDS,
  MAX_INSTRUMENT_SCALE,
  TRADE_KINDS,
} from "./wealth/trades.js";

export * from "./tresoActionUi.js";

// =============================================================================
// 2. Session-Only Context Read Tools & Two-Tier Discovery Constants
//    (Strictly separate from published external MCP READONLY_AI_TOOL_NAMES)
// =============================================================================

export {
  ASSISTANT_CONTEXT_READ_TOOL_NAMES,
  type AssistantContextReadToolName,
};

export const DISCOVER_TRESO_TOOLS_NAME = "discover_treso_tools" as const;

export const TRESO_CORE_LLM_READ_TOOLS = [
  "list_accounts",
  "list_categories",
  "search_transactions",
  "get_spending_breakdown",
  "get_budget_status",
  "list_workspace_modules",
] as const satisfies readonly (ReadonlyAiToolName | AssistantContextReadToolName)[];

export const TRESO_CORE_LLM_ACTION_TOOLS = [
  "propose_transaction",
  "propose_transaction_update",
  "propose_budget",
  "propose_goal",
  "propose_rule",
  "propose_refresh_free_quotes",
] as const satisfies readonly Wave1ProposalKind[];

export type SessionAiToolName =
  | ReadonlyAiToolName
  | SkillContextReadonlyToolName
  | AssistantContextReadToolName
  | RegisteredProposalKind
  | typeof DISCOVER_TRESO_TOOLS_NAME;

const ASSISTANT_CONTEXT_READ_TOOL_SET: ReadonlySet<string> = /*#__PURE__*/ new Set(
  ASSISTANT_CONTEXT_READ_TOOL_NAMES,
);

export function isAssistantContextReadToolName(
  value: unknown,
): value is AssistantContextReadToolName {
  return (
    typeof value === "string" && ASSISTANT_CONTEXT_READ_TOOL_SET.has(value)
  );
}

export function isSessionAiToolName(value: unknown): value is SessionAiToolName {
  if (typeof value !== "string") return false;
  return (
    value === DISCOVER_TRESO_TOOLS_NAME ||
    isReadonlyAiToolName(value) ||
    isSkillContextReadonlyToolName(value) ||
    isAssistantContextReadToolName(value) ||
    isRegisteredProposalKind(value)
  );
}

// =============================================================================
// 3. Strict Zod v4 Schemas for Wave 1 Actions & Inline Overrides
// =============================================================================

export const ReceiptCommitLineItemSchema = /*#__PURE__*/ z
  .strictObject({
    label: z.string().trim().min(1).max(200),
    quantity: z.string().trim().min(1).max(32).optional(),
    unitPriceMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    totalMinor: AiToolNonNegativeMinorSchema,
    categoryId: AiToolUuidSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["label", data.label],
      ["quantity", data.quantity],
    ]);
  });

export const ProposeTransactionArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    kind: z.enum(["expense", "income", "transfer"]),
    accountId: AiToolUuidSchema,
    counterAccountId: AiToolUuidSchema.nullable().optional(),
    amountMinor: AiToolPositiveMinorSchema,
    currency: AiToolCurrencySchema,
    counterAmountMinor: AiToolPositiveMinorSchema.nullable().optional(),
    feeMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema,
    payee: z.string().trim().max(200).nullable().optional(),
    transactionTitle: z.string().trim().max(300).nullable().optional(),
    memo: z.string().trim().max(500).nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    tagIds: z.array(AiToolUuidSchema).max(20).optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["payee", data.payee],
      ["transactionTitle", data.transactionTitle],
      ["memo", data.memo],
    ]);
    if (data.kind === "transfer") {
      if (!data.counterAccountId) {
        ctx.addIssue({
          code: "custom",
          path: ["counterAccountId"],
          message: "counterAccountId is required for transfer proposals",
        });
      } else if (data.counterAccountId === data.accountId) {
        ctx.addIssue({
          code: "custom",
          path: ["counterAccountId"],
          message: "Transfer source and destination accounts must differ",
        });
      }
    }
  });
export type ProposeTransactionArgs = z.infer<
  typeof ProposeTransactionArgsSchema
>;

export const ProposeTransactionOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    kind: z.enum(["expense", "income", "transfer"]).optional(),
    accountId: AiToolUuidSchema.optional(),
    counterAccountId: AiToolUuidSchema.nullable().optional(),
    amountMinor: AiToolPositiveMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    counterAmountMinor: AiToolPositiveMinorSchema.nullable().optional(),
    feeMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema.optional(),
    payee: z.string().trim().max(200).nullable().optional(),
    transactionTitle: z.string().trim().max(300).nullable().optional(),
    memo: z.string().trim().max(500).nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    tagIds: z.array(AiToolUuidSchema).max(20).optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["payee", data.payee],
      ["transactionTitle", data.transactionTitle],
      ["memo", data.memo],
    ]);
  });

export const ProposeTransactionUpdateArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    transactionId: AiToolUuidSchema,
    expectedRevision: AiToolPositiveMinorSchema.optional(),
    payee: z.string().trim().max(200).nullable().optional(),
    transactionTitle: z.string().trim().max(300).nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema.optional(),
    tagIds: z.array(AiToolUuidSchema).max(20).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["payee", data.payee],
      ["transactionTitle", data.transactionTitle],
    ]);
    const hasUpdate =
      data.payee !== undefined ||
      data.transactionTitle !== undefined ||
      data.categoryId !== undefined ||
      data.bookedOn !== undefined ||
      data.tagIds !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one transaction field to update must be supplied",
      });
    }
  });
export type ProposeTransactionUpdateArgs = z.infer<
  typeof ProposeTransactionUpdateArgsSchema
>;

export const ProposeTransactionUpdateOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    payee: z.string().trim().max(200).nullable().optional(),
    transactionTitle: z.string().trim().max(300).nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema.optional(),
    tagIds: z.array(AiToolUuidSchema).max(20).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["payee", data.payee],
      ["transactionTitle", data.transactionTitle],
    ]);
  });

export const ProposeReceiptCommitArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    stagedDocumentId: AiToolUuidSchema,
    commitMode: z.enum(["create_transaction", "link_existing", "archive_only"]),
    vendor: z.string().trim().max(200).nullable().optional(),
    totalMinor: AiToolPositiveMinorSchema.nullable().optional(),
    currency: AiToolCurrencySchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema.nullable().optional(),
    accountId: AiToolUuidSchema.nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    linkTransactionId: AiToolUuidSchema.nullable().optional(),
    docType: z.enum(["receipt", "invoice", "bill"]).optional(),
    vatMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    warrantyMonths: z.number().int().min(0).max(240).nullable().optional(),
    warrantyUntil: AiToolIsoDaySchema.nullable().optional(),
    ocrUsed: z.boolean().optional(),
    ocrWarningCode: z
      .string()
      .trim()
      .regex(/^[A-Z0-9_]{1,64}$/)
      .nullable()
      .optional(),
    items: z.array(ReceiptCommitLineItemSchema).max(200).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["vendor", data.vendor],
    ]);
  });
export type ProposeReceiptCommitArgs = z.infer<
  typeof ProposeReceiptCommitArgsSchema
>;

export const ProposeReceiptCommitOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    commitMode: z
      .enum(["create_transaction", "link_existing", "archive_only"])
      .optional(),
    vendor: z.string().trim().max(200).nullable().optional(),
    totalMinor: AiToolPositiveMinorSchema.nullable().optional(),
    currency: AiToolCurrencySchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema.nullable().optional(),
    accountId: AiToolUuidSchema.nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    linkTransactionId: AiToolUuidSchema.nullable().optional(),
    docType: z.enum(["receipt", "invoice", "bill"]).optional(),
    vatMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    warrantyMonths: z.number().int().min(0).max(240).nullable().optional(),
    warrantyUntil: AiToolIsoDaySchema.nullable().optional(),
    items: z.array(ReceiptCommitLineItemSchema).max(200).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["vendor", data.vendor]]);
  });

export const ProposeRefreshFreeQuotesArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
    ]);
  });
export type ProposeRefreshFreeQuotesArgs = z.infer<
  typeof ProposeRefreshFreeQuotesArgsSchema
>;

export const ProposeRuleOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    pattern: z.string().trim().min(1).max(200).optional(),
    matchField: z.enum(["payee", "title", "both"]).optional(),
    categoryId: AiToolUuidSchema.optional(),
    priority: z.number().int().min(1).max(10000).optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["pattern", data.pattern],
    ]);
  });

export const ProposeBudgetOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    categoryId: AiToolUuidSchema.optional(),
    limitMinor: AiToolPositiveMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    month: AiToolMonthSchema.nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["title", data.title]]);
  });

export const ProposeGoalOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    targetMinor: AiToolPositiveMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    targetOn: AiToolIsoDaySchema.nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
      ["notes", data.notes],
    ]);
  });

export interface TresoActionMeta<
  K extends TresoProposalKind = TresoProposalKind,
> extends TresoActionUiMeta<K> {
  readonly llmToolTitle: string;
  readonly llmToolDescription: string;
  readonly keywords: readonly string[];
  readonly argsSchema: z.ZodTypeAny;
  readonly overrideSchema: z.ZodTypeAny;
  readonly jsonSchema: Readonly<Record<string, unknown>>;
}

export const WAVE1_ACTION_METADATA: Readonly<
  Record<Wave1ProposalKind, TresoActionMeta<Wave1ProposalKind>>
> = /*#__PURE__*/ Object.freeze({
  propose_rule: Object.freeze({
    ...WAVE1_ACTION_UI_METADATA.propose_rule,
    llmToolTitle: "Propose Categorization Rule",
    llmToolDescription:
      "Create a pending draft proposal for a deterministic categorization rule requiring explicit human approval (never modifies rules directly).",
    keywords: Object.freeze(["rule", "reguła", "regula", "kategoria", "auto", "payee", "pattern"]),
    argsSchema: ProposeRuleArgsSchema,
    overrideSchema: ProposeRuleOverrideSchema,
    jsonSchema: AI_TOOL_DEFINITIONS.propose_rule.jsonSchema,
  }),
  propose_budget: Object.freeze({
    ...WAVE1_ACTION_UI_METADATA.propose_budget,
    llmToolTitle: "Propose Budget",
    llmToolDescription:
      "Create a pending draft proposal for a monthly category budget requiring explicit human approval (never modifies budgets directly).",
    keywords: Object.freeze(["budget", "budżet", "budzet", "limit", "spending", "cap"]),
    argsSchema: ProposeBudgetArgsSchema,
    overrideSchema: ProposeBudgetOverrideSchema,
    jsonSchema: AI_TOOL_DEFINITIONS.propose_budget.jsonSchema,
  }),
  propose_goal: Object.freeze({
    ...WAVE1_ACTION_UI_METADATA.propose_goal,
    llmToolTitle: "Propose Savings Goal",
    llmToolDescription:
      "Create a pending draft proposal for a savings goal envelope requiring explicit human approval (never modifies goals directly).",
    keywords: Object.freeze(["goal", "cel", "savings", "oszczędności", "oszczednosci", "target"]),
    argsSchema: ProposeGoalArgsSchema,
    overrideSchema: ProposeGoalOverrideSchema,
    jsonSchema: AI_TOOL_DEFINITIONS.propose_goal.jsonSchema,
  }),
  propose_transaction: Object.freeze({
    ...WAVE1_ACTION_UI_METADATA.propose_transaction,
    llmToolTitle: "Propose Transaction or Transfer",
    llmToolDescription:
      "Create a pending draft proposal for an expense, income, or same-scope transfer requiring explicit human approval (never writes directly to the ledger).",
    keywords: Object.freeze([
      "transaction",
      "transakcja",
      "expense",
      "wydatek",
      "income",
      "przychód",
      "przychod",
      "transfer",
      "przelew",
    ]),
    argsSchema: ProposeTransactionArgsSchema,
    overrideSchema: ProposeTransactionOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "kind", "accountId", "amountMinor", "currency", "bookedOn"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        kind: { type: "string", enum: ["expense", "income", "transfer"] },
        accountId: { type: "string" },
        counterAccountId: { type: ["string", "null"] },
        amountMinor: { type: "string" },
        currency: { type: "string" },
        counterAmountMinor: { type: ["string", "null"] },
        feeMinor: { type: ["string", "null"] },
        bookedOn: { type: "string" },
        payee: { type: ["string", "null"] },
        transactionTitle: { type: ["string", "null"] },
        memo: { type: ["string", "null"] },
        categoryId: { type: ["string", "null"] },
        tagIds: { type: "array", maxItems: 20, items: { type: "string" } },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_transaction_update: Object.freeze({
    ...WAVE1_ACTION_UI_METADATA.propose_transaction_update,
    llmToolTitle: "Propose Transaction Update",
    llmToolDescription:
      "Create a pending draft proposal to edit payee, title, category, booking date, or tags on an existing transaction using optimistic concurrency.",
    keywords: Object.freeze([
      "edit",
      "update",
      "recategorize",
      "zmień",
      "zmien",
      "popraw",
      "kategoria",
      "transakcja",
      "tag",
    ]),
    argsSchema: ProposeTransactionUpdateArgsSchema,
    overrideSchema: ProposeTransactionUpdateOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "transactionId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        transactionId: { type: "string" },
        expectedRevision: { type: "string" },
        payee: { type: ["string", "null"] },
        transactionTitle: { type: ["string", "null"] },
        categoryId: { type: ["string", "null"] },
        bookedOn: { type: "string" },
        tagIds: { type: "array", maxItems: 20, items: { type: "string" } },
      },
    },
  }),
  propose_receipt_commit: Object.freeze({
    ...WAVE1_ACTION_UI_METADATA.propose_receipt_commit,
    llmToolTitle: "Commit Staged Receipt",
    llmToolDescription:
      "Commit a staged receipt or invoice uploaded via /treso/receipt-stage (link to an existing transaction, create a new expense, or archive only).",
    keywords: Object.freeze(["receipt", "paragon", "invoice", "faktura", "archive", "archiwum"]),
    argsSchema: ProposeReceiptCommitArgsSchema,
    overrideSchema: ProposeReceiptCommitOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "stagedDocumentId", "commitMode"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        stagedDocumentId: { type: "string" },
        commitMode: {
          type: "string",
          enum: ["create_transaction", "link_existing", "archive_only"],
        },
        vendor: { type: ["string", "null"] },
        totalMinor: { type: ["string", "null"] },
        currency: { type: ["string", "null"] },
        bookedOn: { type: ["string", "null"] },
        accountId: { type: ["string", "null"] },
        categoryId: { type: ["string", "null"] },
        linkTransactionId: { type: ["string", "null"] },
        docType: { type: "string", enum: ["receipt", "invoice", "bill"] },
        vatMinor: { type: ["string", "null"] },
        warrantyMonths: { type: ["integer", "null"], minimum: 0, maximum: 240 },
        warrantyUntil: { type: ["string", "null"] },
      },
    },
  }),
  propose_refresh_free_quotes: Object.freeze({
    ...WAVE1_ACTION_UI_METADATA.propose_refresh_free_quotes,
    llmToolTitle: "Propose Free Market Quote Refresh",
    llmToolDescription:
      "Create a pending proposal to refresh free NBP/ECB FX rates, NBP gold prices, and local Polish retail bond valuations upon human approval.",
    keywords: Object.freeze(["refresh", "odśwież", "odswiez", "kursy", "quotes", "fx", "nbp", "gold", "złoto"]),
    argsSchema: ProposeRefreshFreeQuotesArgsSchema,
    overrideSchema: z.strictObject({}),
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
      },
    },
  }),
});

// =============================================================================
// 3b. Strict Zod v4 Schemas & Metadata for Wave 2 Actions (12 Actions)
// =============================================================================

const AiToolSignedMinorSchema = /*#__PURE__*/ z
  .string()
  .trim()
  .regex(/^-?\d{1,19}$/, "Must be a signed integer minor-unit string");

const AiToolNonZeroSignedMinorSchema = /*#__PURE__*/ z
  .string()
  .trim()
  .regex(/^-?[1-9]\d{0,18}$/, "Must be a non-zero signed integer minor-unit string");

export const ProposeAccountArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    name: z.string().trim().min(1).max(120),
    kind: z.enum(ACCOUNT_KINDS),
    currency: AiToolCurrencySchema,
    openingState: z.enum(["known", "unknown"]).optional(),
    openingBalanceMinor: AiToolSignedMinorSchema.nullable().optional(),
    openingBalanceOn: AiToolIsoDaySchema.optional(),
    parentAccountId: AiToolUuidSchema.nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
    ]);
    if (
      data.openingState === "unknown" &&
      data.openingBalanceMinor !== undefined &&
      data.openingBalanceMinor !== null &&
      data.openingBalanceMinor !== "0"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["openingBalanceMinor"],
        message:
          "Unknown opening state cannot specify a non-zero openingBalanceMinor",
      });
    }
  });
export type ProposeAccountArgs = z.infer<typeof ProposeAccountArgsSchema>;

export const ProposeAccountOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    kind: z.enum(ACCOUNT_KINDS).optional(),
    currency: AiToolCurrencySchema.optional(),
    openingState: z.enum(["known", "unknown"]).optional(),
    openingBalanceMinor: AiToolSignedMinorSchema.nullable().optional(),
    openingBalanceOn: AiToolIsoDaySchema.optional(),
    parentAccountId: AiToolUuidSchema.nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
    ]);
  });

export const ProposeAccountArchiveArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    accountId: AiToolUuidSchema,
    archived: z.boolean().default(true),
    expectedRevision: AiToolPositiveMinorSchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
    ]);
  });
export type ProposeAccountArchiveArgs = z.infer<
  typeof ProposeAccountArchiveArgsSchema
>;

export const ProposeAccountArchiveOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["title", data.title]]);
  });

export const ProposeCategoryArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    name: z.string().trim().min(1).max(80),
    kind: z.enum(CATEGORY_KINDS).optional(),
    parentCategoryId: AiToolUuidSchema.nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
    ]);
  });
export type ProposeCategoryArgs = z.infer<typeof ProposeCategoryArgsSchema>;

export const ProposeCategoryOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(80).optional(),
    kind: z.enum(CATEGORY_KINDS).optional(),
    parentCategoryId: AiToolUuidSchema.nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
    ]);
  });

export const ProposeTagArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    name: z.string().trim().min(1).max(60),
    color: z.string().trim().max(32).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
      ["color", data.color],
    ]);
  });
export type ProposeTagArgs = z.infer<typeof ProposeTagArgsSchema>;

export const ProposeTagOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(60).optional(),
    color: z.string().trim().max(32).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
      ["color", data.color],
    ]);
  });

export const SubscriptionSplitProposalParticipantSchema = /*#__PURE__*/ z
  .strictObject({
    partyId: AiToolUuidSchema.optional(),
    partyAlias: z.string().trim().min(1).max(120).optional(),
    exactMinor: AiToolPositiveMinorSchema.optional(),
    shareWeight: z
      .number()
      .int()
      .min(1)
      .max(MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT)
      .optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["partyAlias", data.partyAlias]]);
    if (!data.partyId && !data.partyAlias) {
      ctx.addIssue({
        code: "custom",
        path: ["partyAlias"],
        message: "Each split participant requires either partyId or partyAlias",
      });
    }
  });

export const SubscriptionSplitProposalConfigSchema = /*#__PURE__*/ z
  .strictObject({
    splitMode: z.enum(SUBSCRIPTION_SPLIT_MODES),
    ownerIncluded: z.boolean().optional(),
    ownerShareWeight: z
      .number()
      .int()
      .min(1)
      .max(MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT)
      .nullable()
      .optional(),
    dueOffsetDays: z
      .number()
      .int()
      .min(0)
      .max(MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS)
      .optional(),
    autoAccrue: z.boolean().optional(),
    enabled: z.boolean().optional(),
    participants: z
      .array(SubscriptionSplitProposalParticipantSchema)
      .min(1)
      .max(MAX_SUBSCRIPTION_SPLIT_PARTICIPANTS),
  })
  .superRefine((data, ctx) => {
    const ownerIncluded = data.ownerIncluded ?? true;
    if (data.splitMode === "shares") {
      if (
        ownerIncluded &&
        (data.ownerShareWeight === undefined || data.ownerShareWeight === null)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["ownerShareWeight"],
          message:
            'ownerShareWeight is required when splitMode is "shares" and ownerIncluded is true',
        });
      }
      data.participants.forEach((p, idx) => {
        if (p.shareWeight === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["participants", idx, "shareWeight"],
            message: 'shareWeight is required when splitMode is "shares"',
          });
        }
      });
    } else if (data.splitMode === "exact") {
      data.participants.forEach((p, idx) => {
        if (p.exactMinor === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["participants", idx, "exactMinor"],
            message: 'exactMinor is required when splitMode is "exact"',
          });
        }
      });
    }
  });

export const ProposeSubscriptionArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    paymentMethodId: AiToolUuidSchema.nullable().optional(),
    accountId: AiToolUuidSchema.nullable().optional(),
    payee: z.string().trim().min(1).max(240),
    label: z.string().trim().min(1).max(120).optional(),
    amountMinor: AiToolPositiveMinorSchema,
    currency: AiToolCurrencySchema,
    cadence: z.enum(SUBSCRIPTION_CADENCES),
    anchorDay: z.number().int().min(1).max(31).optional(),
    anchorMonth: z.number().int().min(1).max(12).nullable().optional(),
    nextDueOn: AiToolIsoDaySchema,
    status: z.enum(["active", "paused"]).optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    split: SubscriptionSplitProposalConfigSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["payee", data.payee],
      ["label", data.label],
      ["notes", data.notes],
    ]);
    if (!data.paymentMethodId && !data.accountId) {
      ctx.addIssue({
        code: "custom",
        path: ["paymentMethodId"],
        message: "Either paymentMethodId or accountId is required",
      });
    }
  });
export type ProposeSubscriptionArgs = z.infer<
  typeof ProposeSubscriptionArgsSchema
>;

export const ProposeSubscriptionOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    paymentMethodId: AiToolUuidSchema.nullable().optional(),
    accountId: AiToolUuidSchema.nullable().optional(),
    payee: z.string().trim().min(1).max(240).optional(),
    label: z.string().trim().min(1).max(120).optional(),
    amountMinor: AiToolPositiveMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    cadence: z.enum(SUBSCRIPTION_CADENCES).optional(),
    anchorDay: z.number().int().min(1).max(31).optional(),
    anchorMonth: z.number().int().min(1).max(12).nullable().optional(),
    nextDueOn: AiToolIsoDaySchema.optional(),
    status: z.enum(["active", "paused"]).optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    split: SubscriptionSplitProposalConfigSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["payee", data.payee],
      ["label", data.label],
      ["notes", data.notes],
    ]);
  });

export const ProposeSubscriptionUpdateArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    subscriptionId: AiToolUuidSchema,
    expectedRevision: AiToolPositiveMinorSchema.optional(),
    paymentMethodId: AiToolUuidSchema.optional(),
    payee: z.string().trim().min(1).max(240).optional(),
    label: z.string().trim().min(1).max(120).optional(),
    amountMinor: AiToolPositiveMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    cadence: z.enum(SUBSCRIPTION_CADENCES).optional(),
    anchorDay: z.number().int().min(1).max(31).optional(),
    anchorMonth: z.number().int().min(1).max(12).nullable().optional(),
    nextDueOn: AiToolIsoDaySchema.optional(),
    status: z.enum(SUBSCRIPTION_STATUSES).optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["payee", data.payee],
      ["label", data.label],
      ["notes", data.notes],
    ]);
    const hasUpdate =
      data.paymentMethodId !== undefined ||
      data.payee !== undefined ||
      data.label !== undefined ||
      data.amountMinor !== undefined ||
      data.currency !== undefined ||
      data.cadence !== undefined ||
      data.anchorDay !== undefined ||
      data.anchorMonth !== undefined ||
      data.nextDueOn !== undefined ||
      data.status !== undefined ||
      data.notes !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one subscription field to update must be supplied",
      });
    }
  });
export type ProposeSubscriptionUpdateArgs = z.infer<
  typeof ProposeSubscriptionUpdateArgsSchema
>;

export const ProposeSubscriptionUpdateOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    paymentMethodId: AiToolUuidSchema.optional(),
    payee: z.string().trim().min(1).max(240).optional(),
    label: z.string().trim().min(1).max(120).optional(),
    amountMinor: AiToolPositiveMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    cadence: z.enum(SUBSCRIPTION_CADENCES).optional(),
    anchorDay: z.number().int().min(1).max(31).optional(),
    anchorMonth: z.number().int().min(1).max(12).nullable().optional(),
    nextDueOn: AiToolIsoDaySchema.optional(),
    status: z.enum(SUBSCRIPTION_STATUSES).optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["payee", data.payee],
      ["label", data.label],
      ["notes", data.notes],
    ]);
  });

export const ProposeContractArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    name: z.string().trim().min(1).max(160),
    provider: z.string().trim().min(1).max(160).nullable().optional(),
    policyNumber: z.string().trim().min(1).max(80).nullable().optional(),
    kind: z.enum(CONTRACT_KINDS),
    startsOn: AiToolIsoDaySchema,
    endsOn: AiToolIsoDaySchema.nullable().optional(),
    autoRenew: z.boolean().optional(),
    renewalMinor: AiToolPositiveMinorSchema.nullable().optional(),
    renewalCurrency: AiToolCurrencySchema.nullable().optional(),
    noticeOpens: AiToolIsoDaySchema.nullable().optional(),
    noticeCount: z.number().int().min(1).max(3650).nullable().optional(),
    noticeUnit: z.enum(CONTRACT_NOTICE_UNITS).optional(),
    noticeOverride: AiToolIsoDaySchema.nullable().optional(),
    decision: z.enum(CONTRACT_DECISIONS).optional(),
    accountId: AiToolUuidSchema.nullable().optional(),
    assetId: AiToolUuidSchema.nullable().optional(),
    subscriptionId: AiToolUuidSchema.nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
      ["provider", data.provider],
      ["policyNumber", data.policyNumber],
      ["notes", data.notes],
    ]);
    const hasAmt =
      data.renewalMinor !== undefined && data.renewalMinor !== null;
    const hasCcy =
      data.renewalCurrency !== undefined && data.renewalCurrency !== null;
    if (hasAmt !== hasCcy) {
      ctx.addIssue({
        code: "custom",
        path: ["renewalCurrency"],
        message: "renewalMinor and renewalCurrency must be provided together",
      });
    }
  });
export type ProposeContractArgs = z.infer<typeof ProposeContractArgsSchema>;

export const ProposeContractOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(160).optional(),
    provider: z.string().trim().min(1).max(160).nullable().optional(),
    policyNumber: z.string().trim().min(1).max(80).nullable().optional(),
    kind: z.enum(CONTRACT_KINDS).optional(),
    startsOn: AiToolIsoDaySchema.optional(),
    endsOn: AiToolIsoDaySchema.nullable().optional(),
    autoRenew: z.boolean().optional(),
    renewalMinor: AiToolPositiveMinorSchema.nullable().optional(),
    renewalCurrency: AiToolCurrencySchema.nullable().optional(),
    noticeOpens: AiToolIsoDaySchema.nullable().optional(),
    noticeCount: z.number().int().min(1).max(3650).nullable().optional(),
    noticeUnit: z.enum(CONTRACT_NOTICE_UNITS).optional(),
    noticeOverride: AiToolIsoDaySchema.nullable().optional(),
    decision: z.enum(CONTRACT_DECISIONS).optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
      ["provider", data.provider],
      ["policyNumber", data.policyNumber],
      ["notes", data.notes],
    ]);
  });

export const ProposeContractUpdateArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    contractId: AiToolUuidSchema,
    expectedRevision: AiToolPositiveMinorSchema.optional(),
    name: z.string().trim().min(1).max(160).optional(),
    provider: z.string().trim().min(1).max(160).nullable().optional(),
    policyNumber: z.string().trim().min(1).max(80).nullable().optional(),
    kind: z.enum(CONTRACT_KINDS).optional(),
    startsOn: AiToolIsoDaySchema.optional(),
    endsOn: AiToolIsoDaySchema.nullable().optional(),
    autoRenew: z.boolean().optional(),
    renewalMinor: AiToolPositiveMinorSchema.nullable().optional(),
    renewalCurrency: AiToolCurrencySchema.nullable().optional(),
    noticeOpens: AiToolIsoDaySchema.nullable().optional(),
    noticeCount: z.number().int().min(1).max(3650).nullable().optional(),
    noticeUnit: z.enum(CONTRACT_NOTICE_UNITS).optional(),
    noticeOverride: AiToolIsoDaySchema.nullable().optional(),
    noticeSentOn: AiToolIsoDaySchema.nullable().optional(),
    noticeConfirmedOn: AiToolIsoDaySchema.nullable().optional(),
    decision: z.enum(CONTRACT_DECISIONS).optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
      ["provider", data.provider],
      ["policyNumber", data.policyNumber],
      ["notes", data.notes],
    ]);
    const hasUpdate =
      data.name !== undefined ||
      data.provider !== undefined ||
      data.policyNumber !== undefined ||
      data.kind !== undefined ||
      data.startsOn !== undefined ||
      data.endsOn !== undefined ||
      data.autoRenew !== undefined ||
      data.renewalMinor !== undefined ||
      data.renewalCurrency !== undefined ||
      data.noticeOpens !== undefined ||
      data.noticeCount !== undefined ||
      data.noticeUnit !== undefined ||
      data.noticeOverride !== undefined ||
      data.noticeSentOn !== undefined ||
      data.noticeConfirmedOn !== undefined ||
      data.decision !== undefined ||
      data.notes !== undefined ||
      data.archived !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one contract field to update must be supplied",
      });
    }
  });
export type ProposeContractUpdateArgs = z.infer<
  typeof ProposeContractUpdateArgsSchema
>;

export const ProposeContractUpdateOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    name: z.string().trim().min(1).max(160).optional(),
    provider: z.string().trim().min(1).max(160).nullable().optional(),
    policyNumber: z.string().trim().min(1).max(80).nullable().optional(),
    kind: z.enum(CONTRACT_KINDS).optional(),
    startsOn: AiToolIsoDaySchema.optional(),
    endsOn: AiToolIsoDaySchema.nullable().optional(),
    autoRenew: z.boolean().optional(),
    renewalMinor: AiToolPositiveMinorSchema.nullable().optional(),
    renewalCurrency: AiToolCurrencySchema.nullable().optional(),
    noticeOpens: AiToolIsoDaySchema.nullable().optional(),
    noticeCount: z.number().int().min(1).max(3650).nullable().optional(),
    noticeUnit: z.enum(CONTRACT_NOTICE_UNITS).optional(),
    noticeOverride: AiToolIsoDaySchema.nullable().optional(),
    noticeSentOn: AiToolIsoDaySchema.nullable().optional(),
    noticeConfirmedOn: AiToolIsoDaySchema.nullable().optional(),
    decision: z.enum(CONTRACT_DECISIONS).optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["name", data.name],
      ["provider", data.provider],
      ["policyNumber", data.policyNumber],
      ["notes", data.notes],
    ]);
  });

export const ProposeProjectArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    name: z.string().trim().min(1).max(120),
    icon: z.string().trim().min(1).max(48).nullable().optional(),
    color: z.string().trim().min(1).max(32).nullable().optional(),
    startsOn: AiToolIsoDaySchema.nullable().optional(),
    endsOn: AiToolIsoDaySchema.nullable().optional(),
    currency: AiToolCurrencySchema,
    budgetMinor: AiToolNonNegativeMinorSchema,
    status: z.enum(["planned", "active", "completed"]).optional(),
    assetId: AiToolUuidSchema.nullable().optional(),
    excludeTypical: z.boolean().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
      ["icon", data.icon],
      ["color", data.color],
    ]);
    if (data.startsOn && data.endsOn && data.endsOn < data.startsOn) {
      ctx.addIssue({
        code: "custom",
        path: ["endsOn"],
        message: "endsOn must be on or after startsOn",
      });
    }
  });
export type ProposeProjectArgs = z.infer<typeof ProposeProjectArgsSchema>;

export const ProposeProjectOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    icon: z.string().trim().min(1).max(48).nullable().optional(),
    color: z.string().trim().min(1).max(32).nullable().optional(),
    startsOn: AiToolIsoDaySchema.nullable().optional(),
    endsOn: AiToolIsoDaySchema.nullable().optional(),
    currency: AiToolCurrencySchema.optional(),
    budgetMinor: AiToolNonNegativeMinorSchema.optional(),
    status: z.enum(["planned", "active", "completed"]).optional(),
    excludeTypical: z.boolean().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
      ["icon", data.icon],
      ["color", data.color],
    ]);
  });

export const PersonalLoanProposalParticipantSchema = /*#__PURE__*/ z
  .strictObject({
    partyId: AiToolUuidSchema.optional(),
    partyAlias: z.string().trim().min(1).max(120).optional(),
    weight: AiToolPositiveMinorSchema.optional(),
    exactMinor: AiToolPositiveMinorSchema.optional(),
    dueOn: AiToolIsoDaySchema.nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["partyAlias", data.partyAlias],
      ["note", data.note],
    ]);
    if (!data.partyId && !data.partyAlias) {
      ctx.addIssue({
        code: "custom",
        path: ["partyAlias"],
        message: "Each participant requires either partyId or partyAlias",
      });
    }
  });

export const ProposePersonalLoanArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    kind: z.enum(PERSONAL_LOAN_KINDS),
    partyId: AiToolUuidSchema.optional(),
    partyAlias: z.string().trim().min(1).max(120).optional(),
    principalMinor: AiToolPositiveMinorSchema.optional(),
    ownMinor: AiToolNonNegativeMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    dueOn: AiToolIsoDaySchema.nullable().optional(),
    occurredOn: AiToolIsoDaySchema.optional(),
    transactionId: AiToolUuidSchema.nullable().optional(),
    splitId: AiToolUuidSchema.nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
    splitMode: z.enum(PERSONAL_LOAN_SPLIT_MODES).optional(),
    totalMinor: AiToolPositiveMinorSchema.optional(),
    includeOwnShare: z.boolean().optional(),
    ownWeight: AiToolNonNegativeMinorSchema.optional(),
    ownExactMinor: AiToolNonNegativeMinorSchema.optional(),
    participants: z
      .array(PersonalLoanProposalParticipantSchema)
      .min(1)
      .max(50)
      .optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["partyAlias", data.partyAlias],
      ["note", data.note],
    ]);
    if (data.splitId && !data.transactionId) {
      ctx.addIssue({
        code: "custom",
        path: ["transactionId"],
        message: "splitId requires transactionId",
      });
    }
    if (data.participants === undefined) {
      if (!data.partyId && !data.partyAlias) {
        ctx.addIssue({
          code: "custom",
          path: ["partyAlias"],
          message: "Either partyId or partyAlias is required",
        });
      }
      if (!data.principalMinor) {
        ctx.addIssue({
          code: "custom",
          path: ["principalMinor"],
          message: "principalMinor is required for single-claim creation",
        });
      }
    } else if (data.partyId || data.partyAlias || data.principalMinor) {
      ctx.addIssue({
        code: "custom",
        path: ["participants"],
        message:
          "Do not mix top-level partyId/partyAlias/principalMinor with participants array",
      });
    } else {
      const mode = data.splitMode ?? "equal";
      if (mode === "exact") {
        data.participants.forEach((p, idx) => {
          if (p.exactMinor === undefined) {
            ctx.addIssue({
              code: "custom",
              path: ["participants", idx, "exactMinor"],
              message: 'exactMinor is required when splitMode is "exact"',
            });
          }
        });
      } else if (mode === "weight" || mode === "percentage") {
        data.participants.forEach((p, idx) => {
          if (p.weight === undefined) {
            ctx.addIssue({
              code: "custom",
              path: ["participants", idx, "weight"],
              message: `weight is required when splitMode is "${mode}"`,
            });
          }
        });
      }
    }
  });
export type ProposePersonalLoanArgs = z.infer<
  typeof ProposePersonalLoanArgsSchema
>;

export const ProposePersonalLoanOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    kind: z.enum(PERSONAL_LOAN_KINDS).optional(),
    partyId: AiToolUuidSchema.nullable().optional(),
    partyAlias: z.string().trim().min(1).max(120).optional(),
    principalMinor: AiToolPositiveMinorSchema.optional(),
    ownMinor: AiToolNonNegativeMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    dueOn: AiToolIsoDaySchema.nullable().optional(),
    occurredOn: AiToolIsoDaySchema.optional(),
    note: z.string().trim().max(500).nullable().optional(),
    splitMode: z.enum(PERSONAL_LOAN_SPLIT_MODES).optional(),
    totalMinor: AiToolPositiveMinorSchema.optional(),
    includeOwnShare: z.boolean().optional(),
    ownWeight: AiToolNonNegativeMinorSchema.optional(),
    ownExactMinor: AiToolNonNegativeMinorSchema.optional(),
    participants: z
      .array(PersonalLoanProposalParticipantSchema)
      .min(1)
      .max(50)
      .optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["partyAlias", data.partyAlias],
      ["note", data.note],
    ]);
    if (data.participants !== undefined && data.splitMode === "exact") {
      data.participants.forEach((p, idx) => {
        if (p.exactMinor === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["participants", idx, "exactMinor"],
            message: 'exactMinor is required when splitMode is "exact"',
          });
        }
      });
    } else if (
      data.participants !== undefined &&
      (data.splitMode === "weight" || data.splitMode === "percentage")
    ) {
      data.participants.forEach((p, idx) => {
        if (p.weight === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["participants", idx, "weight"],
            message: `weight is required when splitMode is "${data.splitMode}"`,
          });
        }
      });
    }
  });

export const ProposeHouseholdSettlementArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    transactionId: AiToolUuidSchema,
    label: z.string().trim().min(1).max(200).optional(),
    amountMinor: AiToolNonZeroSignedMinorSchema.optional(),
    includeReceipt: z.boolean().optional(),
    sourceDocumentId: AiToolUuidSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["label", data.label],
    ]);
    if (data.includeReceipt === true && !data.sourceDocumentId) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceDocumentId"],
        message: "sourceDocumentId is required when includeReceipt is true",
      });
    }
  });
export type ProposeHouseholdSettlementArgs = z.infer<
  typeof ProposeHouseholdSettlementArgsSchema
>;

export const ProposeHouseholdSettlementOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    label: z.string().trim().min(1).max(200).optional(),
    amountMinor: AiToolNonZeroSignedMinorSchema.optional(),
    includeReceipt: z.boolean().optional(),
    sourceDocumentId: AiToolUuidSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["label", data.label],
    ]);
  });

export const ProposeInboxBookArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    eventId: AiToolUuidSchema,
    action: z.enum(["book", "dismiss"]).default("book"),
    expectedRevision: AiToolPositiveMinorSchema.optional(),
    accountId: AiToolUuidSchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema.optional(),
    amountMinor: AiToolNonZeroSignedMinorSchema.optional(),
    merchant: z.string().trim().min(1).max(200).optional(),
    transactionTitle: z.string().trim().max(300).optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    paymentMethodId: AiToolUuidSchema.nullable().optional(),
    linkExistingTransactionId: AiToolUuidSchema.nullable().optional(),
    forcePostNew: z.boolean().optional(),
    shareToHousehold: z.boolean().optional(),
    shareLabel: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["merchant", data.merchant],
      ["transactionTitle", data.transactionTitle],
      ["shareLabel", data.shareLabel],
    ]);
  });
export type ProposeInboxBookArgs = z.infer<typeof ProposeInboxBookArgsSchema>;

export const ProposeInboxBookOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    action: z.enum(["book", "dismiss"]).optional(),
    accountId: AiToolUuidSchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema.optional(),
    amountMinor: AiToolNonZeroSignedMinorSchema.optional(),
    merchant: z.string().trim().min(1).max(200).optional(),
    transactionTitle: z.string().trim().max(300).optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    paymentMethodId: AiToolUuidSchema.nullable().optional(),
    linkExistingTransactionId: AiToolUuidSchema.nullable().optional(),
    forcePostNew: z.boolean().optional(),
    shareToHousehold: z.boolean().optional(),
    shareLabel: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["merchant", data.merchant],
      ["transactionTitle", data.transactionTitle],
      ["shareLabel", data.shareLabel],
    ]);
  });

export const WAVE2_ACTION_METADATA: Readonly<
  Record<Wave2ProposalKind, TresoActionMeta<Wave2ProposalKind>>
> = /*#__PURE__*/ Object.freeze({
  propose_account: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_account,
    llmToolTitle: "Propose Account",
    llmToolDescription:
      "Create a pending draft proposal for a new bank, cash, savings, or credit account requiring explicit human approval.",
    keywords: Object.freeze([
      "account",
      "konto",
      "bank",
      "savings",
      "oszczędnościowe",
      "oszczednosciowe",
      "checking",
      "cash",
    ]),
    argsSchema: ProposeAccountArgsSchema,
    overrideSchema: ProposeAccountOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "name", "kind", "currency"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        name: { type: "string", minLength: 1, maxLength: 120 },
        kind: { type: "string", enum: [...ACCOUNT_KINDS] },
        currency: { type: "string" },
        openingState: { type: "string", enum: ["known", "unknown"] },
        openingBalanceMinor: { type: ["string", "null"] },
        openingBalanceOn: { type: "string" },
        parentAccountId: { type: ["string", "null"] },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_account_archive: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_account_archive,
    llmToolTitle: "Propose Account Archive or Restore",
    llmToolDescription:
      "Create a pending high-caution draft proposal to archive or restore an existing account with optimistic concurrency.",
    keywords: Object.freeze([
      "archive",
      "archiwizuj",
      "zamknij",
      "close",
      "account",
      "konto",
      "restore",
      "przywróć",
    ]),
    argsSchema: ProposeAccountArchiveArgsSchema,
    overrideSchema: ProposeAccountArchiveOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "accountId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        accountId: { type: "string" },
        archived: { type: "boolean" },
        expectedRevision: { type: "string" },
      },
    },
  }),
  propose_category: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_category,
    llmToolTitle: "Propose Category",
    llmToolDescription:
      "Create a pending draft proposal for a new expense, income, or transfer category requiring explicit human approval.",
    keywords: Object.freeze([
      "category",
      "kategoria",
      "subcategory",
      "podkategoria",
    ]),
    argsSchema: ProposeCategoryArgsSchema,
    overrideSchema: ProposeCategoryOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "name"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        name: { type: "string", minLength: 1, maxLength: 80 },
        kind: { type: "string", enum: [...CATEGORY_KINDS] },
        parentCategoryId: { type: ["string", "null"] },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_tag: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_tag,
    llmToolTitle: "Propose Tag",
    llmToolDescription:
      "Create a pending draft proposal for a new transaction tag requiring explicit human approval.",
    keywords: Object.freeze(["tag", "etykieta", "label"]),
    argsSchema: ProposeTagArgsSchema,
    overrideSchema: ProposeTagOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "name"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        name: { type: "string", minLength: 1, maxLength: 60 },
        color: { type: ["string", "null"], maxLength: 32 },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_subscription: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_subscription,
    llmToolTitle: "Propose Subscription",
    llmToolDescription:
      "Create a pending draft proposal for a recurring subscription (using an existing paymentMethodId or auto-creating a standing_order on accountId, with optional recurring split participants).",
    keywords: Object.freeze([
      "subscription",
      "subskrypcja",
      "abonament",
      "recurring",
      "netflix",
      "spotify",
      "split",
      "podział",
    ]),
    argsSchema: ProposeSubscriptionArgsSchema,
    overrideSchema: ProposeSubscriptionOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "title",
        "rationale",
        "payee",
        "amountMinor",
        "currency",
        "cadence",
        "nextDueOn",
      ],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        paymentMethodId: { type: ["string", "null"] },
        accountId: { type: ["string", "null"] },
        payee: { type: "string", minLength: 1, maxLength: 240 },
        label: { type: "string", minLength: 1, maxLength: 120 },
        amountMinor: { type: "string" },
        currency: { type: "string" },
        cadence: { type: "string", enum: [...SUBSCRIPTION_CADENCES] },
        anchorDay: { type: "integer", minimum: 1, maximum: 31 },
        anchorMonth: { type: ["integer", "null"], minimum: 1, maximum: 12 },
        nextDueOn: { type: "string" },
        status: { type: "string", enum: ["active", "paused"] },
        notes: { type: ["string", "null"], maxLength: 500 },
        split: {
          type: ["object", "null"],
          additionalProperties: false,
          required: ["splitMode", "participants"],
          properties: {
            splitMode: { type: "string", enum: [...SUBSCRIPTION_SPLIT_MODES] },
            ownerIncluded: { type: "boolean" },
            ownerShareWeight: { type: ["integer", "null"], minimum: 1, maximum: 10000 },
            dueOffsetDays: { type: "integer", minimum: 0, maximum: 60 },
            autoAccrue: { type: "boolean" },
            enabled: { type: "boolean" },
            participants: {
              type: "array",
              minItems: 1,
              maxItems: 50,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  partyId: { type: "string" },
                  partyAlias: { type: "string", minLength: 1, maxLength: 120 },
                  exactMinor: { type: "string" },
                  shareWeight: { type: "integer", minimum: 1, maximum: 10000 },
                },
              },
            },
          },
        },
      },
    },
  }),
  propose_subscription_update: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_subscription_update,
    llmToolTitle: "Propose Subscription Update",
    llmToolDescription:
      "Create a pending draft proposal to update an existing subscription's amount, cadence, next due date, payment method, or status ('active' | 'paused' | 'cancelled') with optimistic concurrency.",
    keywords: Object.freeze([
      "subscription",
      "subskrypcja",
      "cancel",
      "anuluj",
      "pause",
      "wstrzymaj",
      "podwyżka",
      "update",
    ]),
    argsSchema: ProposeSubscriptionUpdateArgsSchema,
    overrideSchema: ProposeSubscriptionUpdateOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "subscriptionId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        subscriptionId: { type: "string" },
        expectedRevision: { type: "string" },
        paymentMethodId: { type: "string" },
        payee: { type: "string", minLength: 1, maxLength: 240 },
        label: { type: "string", minLength: 1, maxLength: 120 },
        amountMinor: { type: "string" },
        currency: { type: "string" },
        cadence: { type: "string", enum: [...SUBSCRIPTION_CADENCES] },
        anchorDay: { type: "integer", minimum: 1, maximum: 31 },
        anchorMonth: { type: ["integer", "null"], minimum: 1, maximum: 12 },
        nextDueOn: { type: "string" },
        status: { type: "string", enum: [...SUBSCRIPTION_STATUSES] },
        notes: { type: ["string", "null"], maxLength: 500 },
      },
    },
  }),
  propose_contract: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_contract,
    llmToolTitle: "Propose Contract",
    llmToolDescription:
      "Create a pending draft proposal for a contract with renewal and notice period tracking requiring explicit human approval.",
    keywords: Object.freeze([
      "contract",
      "umowa",
      "polisa",
      "insurance",
      "internet",
      "najem",
      "notice",
      "wypowiedzenie",
    ]),
    argsSchema: ProposeContractArgsSchema,
    overrideSchema: ProposeContractOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "name", "kind", "startsOn"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        name: { type: "string", minLength: 1, maxLength: 160 },
        provider: { type: ["string", "null"], maxLength: 160 },
        policyNumber: { type: ["string", "null"], maxLength: 80 },
        kind: { type: "string", enum: [...CONTRACT_KINDS] },
        startsOn: { type: "string" },
        endsOn: { type: ["string", "null"] },
        autoRenew: { type: "boolean" },
        renewalMinor: { type: ["string", "null"] },
        renewalCurrency: { type: ["string", "null"] },
        noticeOpens: { type: ["string", "null"] },
        noticeCount: { type: ["integer", "null"], minimum: 1, maximum: 3650 },
        noticeUnit: { type: "string", enum: [...CONTRACT_NOTICE_UNITS] },
        noticeOverride: { type: ["string", "null"] },
        decision: { type: "string", enum: [...CONTRACT_DECISIONS] },
        accountId: { type: ["string", "null"] },
        assetId: { type: ["string", "null"] },
        subscriptionId: { type: ["string", "null"] },
        notes: { type: ["string", "null"], maxLength: 1000 },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_contract_update: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_contract_update,
    llmToolTitle: "Propose Contract Update",
    llmToolDescription:
      "Create a pending draft proposal to update an existing contract (decision, renewal dates, notice period, or archive) with optimistic concurrency.",
    keywords: Object.freeze([
      "contract",
      "umowa",
      "decision",
      "decyzja",
      "cancel",
      "wypowiedzenie",
      "renew",
      "przedłużenie",
    ]),
    argsSchema: ProposeContractUpdateArgsSchema,
    overrideSchema: ProposeContractUpdateOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "contractId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        contractId: { type: "string" },
        expectedRevision: { type: "string" },
        name: { type: "string", minLength: 1, maxLength: 160 },
        provider: { type: ["string", "null"], maxLength: 160 },
        policyNumber: { type: ["string", "null"], maxLength: 80 },
        kind: { type: "string", enum: [...CONTRACT_KINDS] },
        startsOn: { type: "string" },
        endsOn: { type: ["string", "null"] },
        autoRenew: { type: "boolean" },
        renewalMinor: { type: ["string", "null"] },
        renewalCurrency: { type: ["string", "null"] },
        noticeOpens: { type: ["string", "null"] },
        noticeCount: { type: ["integer", "null"], minimum: 1, maximum: 3650 },
        noticeUnit: { type: "string", enum: [...CONTRACT_NOTICE_UNITS] },
        noticeOverride: { type: ["string", "null"] },
        noticeSentOn: { type: ["string", "null"] },
        noticeConfirmedOn: { type: ["string", "null"] },
        decision: { type: "string", enum: [...CONTRACT_DECISIONS] },
        notes: { type: ["string", "null"], maxLength: 1000 },
        archived: { type: "boolean" },
      },
    },
  }),
  propose_project: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_project,
    llmToolTitle: "Propose Project",
    llmToolDescription:
      "Create a pending draft proposal for a budgeted project (renovation, trip, event) requiring explicit human approval.",
    keywords: Object.freeze([
      "project",
      "projekt",
      "remont",
      "renovation",
      "wakacje",
      "trip",
      "budget",
    ]),
    argsSchema: ProposeProjectArgsSchema,
    overrideSchema: ProposeProjectOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "name", "currency", "budgetMinor"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        name: { type: "string", minLength: 1, maxLength: 120 },
        icon: { type: ["string", "null"], maxLength: 48 },
        color: { type: ["string", "null"], maxLength: 32 },
        startsOn: { type: ["string", "null"] },
        endsOn: { type: ["string", "null"] },
        currency: { type: "string" },
        budgetMinor: { type: "string" },
        status: { type: "string", enum: ["planned", "active", "completed"] },
        assetId: { type: ["string", "null"] },
        excludeTypical: { type: "boolean" },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_personal_loan: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_personal_loan,
    llmToolTitle: "Propose Personal Loan or Expense Split",
    llmToolDescription:
      "Create a pending draft proposal for a personal IOU (lent/borrowed) or multi-party shared expense split requiring explicit human approval.",
    keywords: Object.freeze([
      "loan",
      "pożyczka",
      "pozyczka",
      "iou",
      "split",
      "podział",
      "podzial",
      "dług",
      "dlug",
      "rozliczenie",
    ]),
    argsSchema: ProposePersonalLoanArgsSchema,
    overrideSchema: ProposePersonalLoanOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "kind"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        kind: { type: "string", enum: [...PERSONAL_LOAN_KINDS] },
        partyId: { type: "string" },
        partyAlias: { type: "string", minLength: 1, maxLength: 120 },
        principalMinor: { type: "string" },
        ownMinor: { type: "string" },
        currency: { type: "string" },
        dueOn: { type: ["string", "null"] },
        occurredOn: { type: "string" },
        transactionId: { type: ["string", "null"] },
        splitId: { type: ["string", "null"] },
        note: { type: ["string", "null"], maxLength: 500 },
        splitMode: { type: "string", enum: [...PERSONAL_LOAN_SPLIT_MODES] },
        totalMinor: { type: "string" },
        includeOwnShare: { type: "boolean" },
        ownWeight: { type: "string" },
        ownExactMinor: { type: "string" },
        participants: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              partyId: { type: "string" },
              partyAlias: { type: "string", minLength: 1, maxLength: 120 },
              weight: { type: "string" },
              exactMinor: { type: "string" },
              dueOn: { type: ["string", "null"] },
              note: { type: ["string", "null"], maxLength: 500 },
            },
          },
        },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_household_settlement: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_household_settlement,
    llmToolTitle: "Propose Household Settlement Share",
    llmToolDescription:
      "Create a pending draft proposal to selectively share a single private transaction snapshot into the household shared settlements ledger (strictly wraps settlements.share).",
    keywords: Object.freeze([
      "settlement",
      "rozliczenie",
      "household",
      "domowe",
      "wspólne",
      "share",
      "udostępnij",
      "udostepnij",
    ]),
    argsSchema: ProposeHouseholdSettlementArgsSchema,
    overrideSchema: ProposeHouseholdSettlementOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "transactionId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        transactionId: { type: "string" },
        label: { type: "string", minLength: 1, maxLength: 200 },
        amountMinor: { type: "string" },
        includeReceipt: { type: "boolean" },
        sourceDocumentId: { type: ["string", "null"] },
      },
    },
  }),
  propose_inbox_book: Object.freeze({
    ...WAVE2_ACTION_UI_METADATA.propose_inbox_book,
    llmToolTitle: "Propose Inbox Event Booking or Dismissal",
    llmToolDescription:
      "Create a pending draft proposal to book a private inbox event onto an account (or dismiss it with zero ledger writes) using optimistic concurrency.",
    keywords: Object.freeze([
      "inbox",
      "skrzynka",
      "book",
      "zaksięguj",
      "zaksieguj",
      "dismiss",
      "odrzuć",
      "odrzuc",
      "powiadomienie",
    ]),
    argsSchema: ProposeInboxBookArgsSchema,
    overrideSchema: ProposeInboxBookOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "eventId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        eventId: { type: "string" },
        action: { type: "string", enum: ["book", "dismiss"] },
        expectedRevision: { type: "string" },
        accountId: { type: ["string", "null"] },
        bookedOn: { type: "string" },
        amountMinor: { type: "string" },
        merchant: { type: "string", minLength: 1, maxLength: 200 },
        transactionTitle: { type: "string", maxLength: 300 },
        categoryId: { type: ["string", "null"] },
        paymentMethodId: { type: ["string", "null"] },
        linkExistingTransactionId: { type: ["string", "null"] },
        forcePostNew: { type: "boolean" },
        shareToHousehold: { type: "boolean" },
        shareLabel: { type: "string", minLength: 1, maxLength: 200 },
      },
    },
  }),
});

// =============================================================================
// 3c. Strict Zod v4 Schemas & Metadata for Wave 3 Actions (12 Actions)
// =============================================================================

const AiToolPositiveDecimalSchema = /*#__PURE__*/ z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^\d+(?:[.,]\d{1,12})?$/, "Must be a positive decimal string");

const AiToolIsoDayOrInstantSchema = /*#__PURE__*/ z
  .string()
  .trim()
  .min(10)
  .max(64)
  .refine(
    (val) =>
      /^\d{4}-\d{2}-\d{2}$/.test(val) || !Number.isNaN(Date.parse(val)),
    "Must be an ISO YYYY-MM-DD date or ISO-8601 timestamp",
  );

const BUSINESS_COST_PROFILE_MODES = [
  "manual",
  "pl_vehicle_mixed_50_75",
] as const;
const MIXED_VEHICLE_OWNERSHIPS = ["private_car", "company_car"] as const;
const MIXED_VEHICLE_EXPENSE_KINDS = ["operating", "insurance", "other"] as const;
const MIXED_VEHICLE_VAT_STATUSES = ["active_vat", "vat_exempt"] as const;
const MIXED_VEHICLE_PIT_FORMS = [
  "skala",
  "liniowy",
  "ryczalt",
  "other",
] as const;

export const ProposeManualValuationArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    kind: z.enum(["equity", "crypto", "metal"]),
    instrument: z.string().trim().min(1).max(120),
    mic: z.string().trim().max(16).nullable().optional(),
    currency: AiToolCurrencySchema,
    priceDecimal: AiToolPositiveDecimalSchema,
    valuationDay: AiToolIsoDaySchema,
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["instrument", data.instrument],
    ]);
  });
export type ProposeManualValuationArgs = z.infer<
  typeof ProposeManualValuationArgsSchema
>;

export const ProposeManualValuationOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    priceDecimal: AiToolPositiveDecimalSchema.optional(),
    valuationDay: AiToolIsoDaySchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    mic: z.string().trim().max(16).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["title", data.title]]);
  });

export const ProposeCryptoHoldingArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    symbol: z.string().trim().min(1).max(24),
    chain: z.enum(CRYPTO_MANUAL_CHAINS),
    coingeckoId: z.string().trim().min(1).max(100).nullable().optional(),
    tradeKind: z.enum(["buy", "sell", "deposit", "withdrawal", "fee"]).optional(),
    quantityAtoms: AiToolNonNegativeMinorSchema,
    quantityScale: z.number().int().min(8).max(18).optional(),
    costBasisMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    costBasisCurrency: AiToolCurrencySchema.nullable().optional(),
    feeMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    feeCurrency: AiToolCurrencySchema.nullable().optional(),
    acquiredAt: AiToolIsoDayOrInstantSchema,
    taxDay: AiToolIsoDaySchema.optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["symbol", data.symbol],
      ["notes", data.notes],
    ]);
    const tradeKind = data.tradeKind ?? "buy";
    if (tradeKind !== "fee" && BigInt(data.quantityAtoms) <= 0n) {
      ctx.addIssue({
        code: "custom",
        path: ["quantityAtoms"],
        message: "quantityAtoms must be strictly positive unless tradeKind is 'fee'",
      });
    }
    if (
      (data.costBasisMinor !== undefined && data.costBasisMinor !== null) !==
      (data.costBasisCurrency !== undefined && data.costBasisCurrency !== null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["costBasisCurrency"],
        message: "costBasisMinor and costBasisCurrency must be provided together",
      });
    }
    if (
      (data.feeMinor !== undefined && data.feeMinor !== null) !==
      (data.feeCurrency !== undefined && data.feeCurrency !== null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["feeCurrency"],
        message: "feeMinor and feeCurrency must be provided together",
      });
    }
  });
export type ProposeCryptoHoldingArgs = z.infer<
  typeof ProposeCryptoHoldingArgsSchema
>;

export const ProposeCryptoHoldingOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    quantityAtoms: AiToolNonNegativeMinorSchema.optional(),
    quantityScale: z.number().int().min(8).max(18).optional(),
    costBasisMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    costBasisCurrency: AiToolCurrencySchema.nullable().optional(),
    feeMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    feeCurrency: AiToolCurrencySchema.nullable().optional(),
    acquiredAt: AiToolIsoDayOrInstantSchema.optional(),
    taxDay: AiToolIsoDaySchema.optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["notes", data.notes],
    ]);
  });

export const ProposeMetalHoldingArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    metalCode: z.enum(PRECIOUS_METAL_CODES),
    name: z.string().trim().min(1).max(120),
    form: z.enum(METAL_FORMS),
    units: z.number().int().min(1).max(100_000).optional(),
    grossWeight: AiToolPositiveDecimalSchema,
    grossUnit: z.enum(METAL_DISPLAY_UNITS).optional(),
    purityPerMille: AiToolPositiveDecimalSchema.optional(),
    acquiredOn: AiToolIsoDaySchema,
    costMinor: AiToolNonNegativeMinorSchema,
    costCurrency: AiToolCurrencySchema,
    spreadBps: z.number().int().min(0).max(10000).optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
      ["notes", data.notes],
    ]);
  });
export type ProposeMetalHoldingArgs = z.infer<
  typeof ProposeMetalHoldingArgsSchema
>;

export const ProposeMetalHoldingOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    form: z.enum(METAL_FORMS).optional(),
    units: z.number().int().min(1).max(100_000).optional(),
    grossWeight: AiToolPositiveDecimalSchema.optional(),
    grossUnit: z.enum(METAL_DISPLAY_UNITS).optional(),
    purityPerMille: AiToolPositiveDecimalSchema.optional(),
    acquiredOn: AiToolIsoDaySchema.optional(),
    costMinor: AiToolNonNegativeMinorSchema.optional(),
    costCurrency: AiToolCurrencySchema.optional(),
    spreadBps: z.number().int().min(0).max(10000).optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
      ["notes", data.notes],
    ]);
  });

export const ProposeBondLotArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    series: z.string().trim().min(3).max(32),
    units: z.number().int().min(1).max(1_000_000),
    boughtOn: AiToolIsoDaySchema,
    portfolioId: AiToolUuidSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["series", data.series],
      ["notes", data.notes],
    ]);
  });
export type ProposeBondLotArgs = z.infer<typeof ProposeBondLotArgsSchema>;

export const ProposeBondLotOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    series: z.string().trim().min(3).max(32).optional(),
    units: z.number().int().min(1).max(1_000_000).optional(),
    boughtOn: AiToolIsoDaySchema.optional(),
    portfolioId: AiToolUuidSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["series", data.series],
      ["notes", data.notes],
    ]);
  });

export const ProposePortfolioTradeArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    portfolioId: AiToolUuidSchema,
    instrumentId: AiToolUuidSchema.nullable().optional(),
    instrument: z
      .strictObject({
        symbol: z.string().trim().min(1).max(32),
        name: z.string().trim().min(1).max(160),
        kind: z.enum(INSTRUMENT_KINDS),
        currency: AiToolCurrencySchema,
        isin: z.string().trim().max(12).nullable().optional(),
        mic: z.string().trim().max(16).nullable().optional(),
        scale: z.number().int().min(0).max(MAX_INSTRUMENT_SCALE).optional(),
      })
      .nullable()
      .optional(),
    kind: z.enum(TRADE_KINDS),
    occurredAt: AiToolIsoDayOrInstantSchema,
    taxDay: AiToolIsoDaySchema.optional(),
    quantityAtoms: AiToolPositiveMinorSchema.nullable().optional(),
    quantityScale: z
      .number()
      .int()
      .min(0)
      .max(MAX_INSTRUMENT_SCALE)
      .nullable()
      .optional(),
    grossMinor: AiToolPositiveMinorSchema.nullable().optional(),
    grossCurrency: AiToolCurrencySchema.nullable().optional(),
    feeMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    feeCurrency: AiToolCurrencySchema.nullable().optional(),
    splitRatioN: AiToolPositiveMinorSchema.nullable().optional(),
    splitRatioD: AiToolPositiveMinorSchema.nullable().optional(),
    settlementAccountId: AiToolUuidSchema.nullable().optional(),
    linkedTransactionId: AiToolUuidSchema.nullable().optional(),
    postCashMovement: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["instrument.name", data.instrument?.name],
      ["instrument.symbol", data.instrument?.symbol],
    ]);
  });
export type ProposePortfolioTradeArgs = z.infer<
  typeof ProposePortfolioTradeArgsSchema
>;

export const ProposePortfolioTradeOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    occurredAt: AiToolIsoDayOrInstantSchema.optional(),
    taxDay: AiToolIsoDaySchema.optional(),
    quantityAtoms: AiToolPositiveMinorSchema.nullable().optional(),
    quantityScale: z
      .number()
      .int()
      .min(0)
      .max(MAX_INSTRUMENT_SCALE)
      .nullable()
      .optional(),
    grossMinor: AiToolPositiveMinorSchema.nullable().optional(),
    grossCurrency: AiToolCurrencySchema.nullable().optional(),
    feeMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    feeCurrency: AiToolCurrencySchema.nullable().optional(),
    settlementAccountId: AiToolUuidSchema.nullable().optional(),
    postCashMovement: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["title", data.title]]);
  });

export const ProposePropertyAssetArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    assetKind: z.enum(PROPERTY_ASSET_KINDS),
    name: z.string().trim().min(1).max(120),
    currency: AiToolCurrencySchema,
    acquiredOn: AiToolIsoDaySchema,
    acquisitionCostMinor: AiToolNonNegativeMinorSchema,
    disposedOn: AiToolIsoDaySchema.nullable().optional(),
    disposalProceedsMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
      ["notes", data.notes],
    ]);
  });
export type ProposePropertyAssetArgs = z.infer<
  typeof ProposePropertyAssetArgsSchema
>;

export const ProposePropertyAssetOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    assetKind: z.enum(PROPERTY_ASSET_KINDS).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    currency: AiToolCurrencySchema.optional(),
    acquiredOn: AiToolIsoDaySchema.optional(),
    acquisitionCostMinor: AiToolNonNegativeMinorSchema.optional(),
    disposedOn: AiToolIsoDaySchema.nullable().optional(),
    disposalProceedsMinor: AiToolNonNegativeMinorSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    scopeVisibility: AiToolScopeVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
      ["notes", data.notes],
    ]);
  });

export const ProposeAssetCostArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    assetId: AiToolUuidSchema,
    kind: z.enum(ASSET_COST_KINDS),
    transactionId: AiToolUuidSchema.nullable().optional(),
    splitId: AiToolUuidSchema.nullable().optional(),
    expectedTransactionRevision: AiToolPositiveMinorSchema.optional(),
    accountId: AiToolUuidSchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema.optional(),
    amountMinor: AiToolPositiveMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    payee: z.string().trim().max(200).nullable().optional(),
    transactionTitle: z.string().trim().max(300).nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["payee", data.payee],
      ["transactionTitle", data.transactionTitle],
    ]);
    const hasTx = Boolean(data.transactionId);
    const hasAccount = Boolean(data.accountId);
    if (hasTx === hasAccount) {
      ctx.addIssue({
        code: "custom",
        path: ["transactionId"],
        message:
          "Provide either transactionId (link existing outflow) or accountId (create new outflow + link), but not both",
      });
    }
    if (hasAccount) {
      if (!data.bookedOn) {
        ctx.addIssue({
          code: "custom",
          path: ["bookedOn"],
          message: "bookedOn is required when creating a new outflow transaction",
        });
      }
      if (!data.amountMinor) {
        ctx.addIssue({
          code: "custom",
          path: ["amountMinor"],
          message:
            "amountMinor is required when creating a new outflow transaction",
        });
      }
      if (!data.currency) {
        ctx.addIssue({
          code: "custom",
          path: ["currency"],
          message: "currency is required when creating a new outflow transaction",
        });
      }
    }
  });
export type ProposeAssetCostArgs = z.infer<typeof ProposeAssetCostArgsSchema>;

export const ProposeAssetCostOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    assetId: AiToolUuidSchema.optional(),
    kind: z.enum(ASSET_COST_KINDS).optional(),
    amountMinor: AiToolPositiveMinorSchema.optional(),
    accountId: AiToolUuidSchema.optional(),
    bookedOn: AiToolIsoDaySchema.optional(),
    payee: z.string().trim().max(200).nullable().optional(),
    transactionTitle: z.string().trim().max(300).nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["payee", data.payee],
      ["transactionTitle", data.transactionTitle],
    ]);
  });

export const ProposeBusinessCostArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    transactionId: AiToolUuidSchema.nullable().optional(),
    splitId: AiToolUuidSchema.nullable().optional(),
    documentId: AiToolUuidSchema.nullable().optional(),
    assetId: AiToolUuidSchema.nullable().optional(),
    accountId: AiToolUuidSchema.nullable().optional(),
    bookedOn: AiToolIsoDaySchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    payee: z.string().trim().max(200).nullable().optional(),
    transactionTitle: z.string().trim().max(300).nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    profileMode: z.enum(BUSINESS_COST_PROFILE_MODES),
    year: z.number().int().min(2000).max(2100).optional(),
    vehicleOwnership: z.enum(MIXED_VEHICLE_OWNERSHIPS).optional(),
    expenseKind: z.enum(MIXED_VEHICLE_EXPENSE_KINDS).optional(),
    vatPayerStatus: z.enum(MIXED_VEHICLE_VAT_STATUSES).optional(),
    pitForm: z.enum(MIXED_VEHICLE_PIT_FORMS).optional(),
    netMinor: AiToolNonNegativeMinorSchema,
    vatMinor: AiToolNonNegativeMinorSchema,
    deductibleVatMinor: AiToolNonNegativeMinorSchema.optional(),
    kupMinor: AiToolNonNegativeMinorSchema.optional(),
    costCenter: z.string().trim().min(1).max(64).nullable().optional(),
    taxDeductiblePctBps: z.number().int().min(0).max(10000).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["payee", data.payee],
      ["transactionTitle", data.transactionTitle],
      ["costCenter", data.costCenter],
    ]);
    if (BigInt(data.netMinor) + BigInt(data.vatMinor) <= 0n) {
      ctx.addIssue({
        code: "custom",
        path: ["netMinor"],
        message: "Gross cost amount (netMinor + vatMinor) must be positive",
      });
    }
    const hasTx = Boolean(data.transactionId);
    const hasAccount = Boolean(data.accountId);
    if (hasTx === hasAccount) {
      ctx.addIssue({
        code: "custom",
        path: ["transactionId"],
        message:
          "Provide either transactionId (link existing outflow) or accountId (create new outflow + allocate), but not both",
      });
    }
    if (hasAccount) {
      if (!data.bookedOn) {
        ctx.addIssue({
          code: "custom",
          path: ["bookedOn"],
          message: "bookedOn is required when creating a new outflow transaction",
        });
      }
      if (!data.currency) {
        ctx.addIssue({
          code: "custom",
          path: ["currency"],
          message: "currency is required when creating a new outflow transaction",
        });
      }
    }
  });
export type ProposeBusinessCostArgs = z.infer<
  typeof ProposeBusinessCostArgsSchema
>;

export const ProposeBusinessCostOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    assetId: AiToolUuidSchema.nullable().optional(),
    accountId: AiToolUuidSchema.optional(),
    bookedOn: AiToolIsoDaySchema.optional(),
    payee: z.string().trim().max(200).nullable().optional(),
    transactionTitle: z.string().trim().max(300).nullable().optional(),
    categoryId: AiToolUuidSchema.nullable().optional(),
    netMinor: AiToolNonNegativeMinorSchema.optional(),
    vatMinor: AiToolNonNegativeMinorSchema.optional(),
    deductibleVatMinor: AiToolNonNegativeMinorSchema.optional(),
    kupMinor: AiToolNonNegativeMinorSchema.optional(),
    costCenter: z.string().trim().min(1).max(64).nullable().optional(),
    taxDeductiblePctBps: z.number().int().min(0).max(10000).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["payee", data.payee],
      ["transactionTitle", data.transactionTitle],
      ["costCenter", data.costCenter],
    ]);
  });

export const ProposeBudgetUpdateArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    budgetId: AiToolUuidSchema,
    expectedRevision: AiToolPositiveMinorSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    periodKind: z.enum(BUDGET_PERIOD_KINDS).optional(),
    limitMinor: AiToolPositiveMinorSchema.optional(),
    rollover: z.boolean().optional(),
    startsOn: AiToolIsoDaySchema.optional(),
    endsOn: AiToolIsoDaySchema.nullable().optional(),
    thresholds: z
      .array(z.union([z.literal(BUDGET_THRESHOLDS[0]), z.literal(BUDGET_THRESHOLDS[1])]))
      .min(1)
      .max(2)
      .optional(),
    categoryIds: z
      .array(AiToolUuidSchema)
      .min(1)
      .max(MAX_BUDGET_CATEGORIES)
      .optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
    ]);
    const hasUpdate =
      data.name !== undefined ||
      data.periodKind !== undefined ||
      data.limitMinor !== undefined ||
      data.rollover !== undefined ||
      data.startsOn !== undefined ||
      data.endsOn !== undefined ||
      data.thresholds !== undefined ||
      data.categoryIds !== undefined ||
      data.archived !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one budget field to update must be supplied",
      });
    }
  });
export type ProposeBudgetUpdateArgs = z.infer<
  typeof ProposeBudgetUpdateArgsSchema
>;

export const ProposeBudgetUpdateOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    periodKind: z.enum(BUDGET_PERIOD_KINDS).optional(),
    limitMinor: AiToolPositiveMinorSchema.optional(),
    rollover: z.boolean().optional(),
    startsOn: AiToolIsoDaySchema.optional(),
    endsOn: AiToolIsoDaySchema.nullable().optional(),
    thresholds: z
      .array(z.union([z.literal(BUDGET_THRESHOLDS[0]), z.literal(BUDGET_THRESHOLDS[1])]))
      .min(1)
      .max(2)
      .optional(),
    categoryIds: z
      .array(AiToolUuidSchema)
      .min(1)
      .max(MAX_BUDGET_CATEGORIES)
      .optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
    ]);
  });

export const ProposeGoalUpdateArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    goalId: AiToolUuidSchema,
    expectedRevision: AiToolPositiveMinorSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    targetMinor: AiToolPositiveMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    targetOn: AiToolIsoDaySchema.nullable().optional(),
    fundingMode: z.enum(GOAL_FUNDING_MODES).optional(),
    dedicatedAccountId: AiToolUuidSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
      ["notes", data.notes],
    ]);
    const hasUpdate =
      data.name !== undefined ||
      data.targetMinor !== undefined ||
      data.currency !== undefined ||
      data.targetOn !== undefined ||
      data.fundingMode !== undefined ||
      data.dedicatedAccountId !== undefined ||
      data.notes !== undefined ||
      data.archived !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one goal field to update must be supplied",
      });
    }
  });
export type ProposeGoalUpdateArgs = z.infer<typeof ProposeGoalUpdateArgsSchema>;

export const ProposeGoalUpdateOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    targetMinor: AiToolPositiveMinorSchema.optional(),
    currency: AiToolCurrencySchema.optional(),
    targetOn: AiToolIsoDaySchema.nullable().optional(),
    fundingMode: z.enum(GOAL_FUNDING_MODES).optional(),
    dedicatedAccountId: AiToolUuidSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
      ["notes", data.notes],
    ]);
  });

export const ProposeRuleUpdateArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    ruleId: AiToolUuidSchema,
    expectedRevision: AiToolPositiveMinorSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    priority: z.number().int().min(1).max(10000).optional(),
    pattern: z.string().trim().min(1).max(200).optional(),
    matchField: z.enum(["payee", "title", "both"]).optional(),
    categoryId: AiToolUuidSchema.optional(),
    enabled: z.boolean().optional(),
    detachFromPack: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
      ["name", data.name],
      ["pattern", data.pattern],
    ]);
    const hasUpdate =
      data.name !== undefined ||
      data.priority !== undefined ||
      data.pattern !== undefined ||
      data.matchField !== undefined ||
      data.categoryId !== undefined ||
      data.enabled !== undefined ||
      data.detachFromPack === true;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one rule field to update must be supplied",
      });
    }
  });
export type ProposeRuleUpdateArgs = z.infer<typeof ProposeRuleUpdateArgsSchema>;

export const ProposeRuleUpdateOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    priority: z.number().int().min(1).max(10000).optional(),
    pattern: z.string().trim().min(1).max(200).optional(),
    matchField: z.enum(["payee", "title", "both"]).optional(),
    categoryId: AiToolUuidSchema.optional(),
    enabled: z.boolean().optional(),
    detachFromPack: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["name", data.name],
      ["pattern", data.pattern],
    ]);
  });

export const ProposeWorkspaceModulesArgsSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(1000),
    enableModules: z.array(z.enum(MODULE_KEYS)).max(20).optional(),
    disableModules: z.array(z.enum(MODULE_KEYS)).max(20).optional(),
    expectedRevision: AiToolPositiveMinorSchema.optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [
      ["title", data.title],
      ["rationale", data.rationale],
    ]);
    const enableCount = data.enableModules?.length ?? 0;
    const disableCount = data.disableModules?.length ?? 0;
    if (enableCount === 0 && disableCount === 0) {
      ctx.addIssue({
        code: "custom",
        message:
          "At least one module must be provided in enableModules or disableModules",
      });
    }
  });
export type ProposeWorkspaceModulesArgs = z.infer<
  typeof ProposeWorkspaceModulesArgsSchema
>;

export const ProposeWorkspaceModulesOverrideSchema = /*#__PURE__*/ z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    enableModules: z.array(z.enum(MODULE_KEYS)).max(20).optional(),
    disableModules: z.array(z.enum(MODULE_KEYS)).max(20).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["title", data.title]]);
  });

export const WAVE3_ACTION_METADATA: Readonly<
  Record<Wave3ProposalKind, TresoActionMeta<Wave3ProposalKind>>
> = /*#__PURE__*/ Object.freeze({
  propose_manual_valuation: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_manual_valuation,
    llmToolTitle: "Propose Manual Valuation",
    llmToolDescription:
      "Create a pending draft proposal to record a manual market price for an equity, ETF, crypto, or metal instrument and recompute daily net worth.",
    keywords: Object.freeze([
      "valuation",
      "wycena",
      "price",
      "cena",
      "kurs",
      "quote",
      "manual",
      "net worth",
      "majątek",
      "majatek",
    ]),
    argsSchema: ProposeManualValuationArgsSchema,
    overrideSchema: ProposeManualValuationOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "title",
        "rationale",
        "kind",
        "instrument",
        "currency",
        "priceDecimal",
        "valuationDay",
      ],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        kind: { type: "string", enum: ["equity", "crypto", "metal"] },
        instrument: { type: "string", minLength: 1, maxLength: 120 },
        mic: { type: ["string", "null"], maxLength: 16 },
        currency: { type: "string" },
        priceDecimal: { type: "string" },
        valuationDay: { type: "string" },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_crypto_holding: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_crypto_holding,
    llmToolTitle: "Propose Crypto Holding",
    llmToolDescription:
      "Create a pending draft proposal to record a manual cryptocurrency holding or trade (BTC, ETH, SOL, etc.). Never accept seed phrases or private keys.",
    keywords: Object.freeze([
      "crypto",
      "krypto",
      "kryptowaluty",
      "bitcoin",
      "btc",
      "eth",
      "ethereum",
      "solana",
      "sol",
      "holding",
      "pozycja",
    ]),
    argsSchema: ProposeCryptoHoldingArgsSchema,
    overrideSchema: ProposeCryptoHoldingOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "title",
        "rationale",
        "symbol",
        "chain",
        "quantityAtoms",
        "acquiredAt",
      ],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        symbol: { type: "string", minLength: 1, maxLength: 24 },
        chain: { type: "string", enum: [...CRYPTO_MANUAL_CHAINS] },
        coingeckoId: { type: ["string", "null"], maxLength: 100 },
        tradeKind: {
          type: "string",
          enum: ["buy", "sell", "deposit", "withdrawal", "fee"],
        },
        quantityAtoms: { type: "string" },
        quantityScale: { type: "integer", minimum: 8, maximum: 18 },
        costBasisMinor: { type: ["string", "null"] },
        costBasisCurrency: { type: ["string", "null"] },
        feeMinor: { type: ["string", "null"] },
        feeCurrency: { type: ["string", "null"] },
        acquiredAt: { type: "string" },
        taxDay: { type: "string" },
        notes: { type: ["string", "null"], maxLength: 500 },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_metal_holding: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_metal_holding,
    llmToolTitle: "Propose Precious Metal Holding",
    llmToolDescription:
      "Create a pending draft proposal to record a physical gold, silver, platinum, or palladium coin/bar lot.",
    keywords: Object.freeze([
      "metal",
      "metale",
      "gold",
      "złoto",
      "zloto",
      "silver",
      "srebro",
      "xau",
      "xag",
      "coin",
      "moneta",
      "sztabka",
      "bar",
      "krugerrand",
    ]),
    argsSchema: ProposeMetalHoldingArgsSchema,
    overrideSchema: ProposeMetalHoldingOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "title",
        "rationale",
        "metalCode",
        "name",
        "form",
        "grossWeight",
        "acquiredOn",
        "costMinor",
        "costCurrency",
      ],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        metalCode: { type: "string", enum: [...PRECIOUS_METAL_CODES] },
        name: { type: "string", minLength: 1, maxLength: 120 },
        form: { type: "string", enum: [...METAL_FORMS] },
        units: { type: "integer", minimum: 1, maximum: 100000 },
        grossWeight: { type: "string" },
        grossUnit: { type: "string", enum: [...METAL_DISPLAY_UNITS] },
        purityPerMille: { type: "string" },
        acquiredOn: { type: "string" },
        costMinor: { type: "string" },
        costCurrency: { type: "string" },
        spreadBps: { type: "integer", minimum: 0, maximum: 10000 },
        notes: { type: ["string", "null"], maxLength: 500 },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_bond_lot: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_bond_lot,
    llmToolTitle: "Propose Treasury Bond Lot",
    llmToolDescription:
      "Create a pending draft proposal to record a retail Treasury bond purchase (e.g. EDO, COI, TOS, ROD, ROS, ROR, DOR, OTS).",
    keywords: Object.freeze([
      "bond",
      "bonds",
      "obligacje",
      "skarbowe",
      "edo",
      "coi",
      "tos",
      "rod",
      "ros",
      "ots",
      "ror",
      "dor",
      "treasury",
    ]),
    argsSchema: ProposeBondLotArgsSchema,
    overrideSchema: ProposeBondLotOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "series", "units", "boughtOn"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        series: { type: "string", minLength: 3, maxLength: 32 },
        units: { type: "integer", minimum: 1, maximum: 1000000 },
        boughtOn: { type: "string" },
        portfolioId: { type: ["string", "null"] },
        notes: { type: ["string", "null"], maxLength: 500 },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_portfolio_trade: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_portfolio_trade,
    llmToolTitle: "Propose Portfolio Trade",
    llmToolDescription:
      "Create a pending draft proposal to record a brokerage buy, sell, dividend, fee, split, deposit, or withdrawal inside an existing portfolio.",
    keywords: Object.freeze([
      "trade",
      "transakcja",
      "portfolio",
      "portfel",
      "etf",
      "akcje",
      "equity",
      "buy",
      "sell",
      "kupno",
      "sprzedaż",
      "sprzedaz",
      "dividend",
      "dywidenda",
      "xtb",
      "ike",
      "ikze",
    ]),
    argsSchema: ProposePortfolioTradeArgsSchema,
    overrideSchema: ProposePortfolioTradeOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "portfolioId", "kind", "occurredAt"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        portfolioId: { type: "string" },
        instrumentId: { type: ["string", "null"] },
        instrument: {
          type: ["object", "null"],
          additionalProperties: false,
          required: ["symbol", "name", "kind", "currency"],
          properties: {
            symbol: { type: "string", minLength: 1, maxLength: 32 },
            name: { type: "string", minLength: 1, maxLength: 160 },
            kind: { type: "string", enum: [...INSTRUMENT_KINDS] },
            currency: { type: "string" },
            isin: { type: ["string", "null"], maxLength: 12 },
            mic: { type: ["string", "null"], maxLength: 16 },
            scale: { type: "integer", minimum: 0, maximum: MAX_INSTRUMENT_SCALE },
          },
        },
        kind: { type: "string", enum: [...TRADE_KINDS] },
        occurredAt: { type: "string" },
        taxDay: { type: "string" },
        quantityAtoms: { type: ["string", "null"] },
        quantityScale: { type: ["integer", "null"], minimum: 0, maximum: 18 },
        grossMinor: { type: ["string", "null"] },
        grossCurrency: { type: ["string", "null"] },
        feeMinor: { type: ["string", "null"] },
        feeCurrency: { type: ["string", "null"] },
        splitRatioN: { type: ["string", "null"] },
        splitRatioD: { type: ["string", "null"] },
        settlementAccountId: { type: ["string", "null"] },
        linkedTransactionId: { type: ["string", "null"] },
        postCashMovement: { type: "boolean" },
      },
    },
  }),
  propose_property_asset: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_property_asset,
    llmToolTitle: "Propose Property or Vehicle Asset",
    llmToolDescription:
      "Create a pending draft proposal to register a real estate property or vehicle in net worth assets.",
    keywords: Object.freeze([
      "property",
      "nieruchomość",
      "nieruchomosc",
      "mieszkanie",
      "dom",
      "vehicle",
      "pojazd",
      "samochód",
      "samochod",
      "auto",
      "asset",
      "majątek",
      "majatek",
    ]),
    argsSchema: ProposePropertyAssetArgsSchema,
    overrideSchema: ProposePropertyAssetOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "title",
        "rationale",
        "assetKind",
        "name",
        "currency",
        "acquiredOn",
        "acquisitionCostMinor",
      ],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        assetKind: { type: "string", enum: [...PROPERTY_ASSET_KINDS] },
        name: { type: "string", minLength: 1, maxLength: 120 },
        currency: { type: "string" },
        acquiredOn: { type: "string" },
        acquisitionCostMinor: { type: "string" },
        disposedOn: { type: ["string", "null"] },
        disposalProceedsMinor: { type: ["string", "null"] },
        notes: { type: ["string", "null"], maxLength: 500 },
        scopeVisibility: { type: "string", enum: ["private", "shared"] },
      },
    },
  }),
  propose_asset_cost: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_asset_cost,
    llmToolTitle: "Propose Asset Cost Allocation",
    llmToolDescription:
      "Create a pending draft proposal to link an existing outflow transaction to a vehicle/property asset OR atomically post a new outflow and allocate its asset cost.",
    keywords: Object.freeze([
      "asset cost",
      "koszt majątku",
      "koszt pojazdu",
      "tco",
      "paliwo",
      "fuel",
      "serwis",
      "service",
      "ubezpieczenie",
      "insurance",
      "remont",
      "maintenance",
      "samochód",
      "auto",
      "mieszkanie",
    ]),
    argsSchema: ProposeAssetCostArgsSchema,
    overrideSchema: ProposeAssetCostOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "assetId", "kind"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        assetId: { type: "string" },
        kind: { type: "string", enum: [...ASSET_COST_KINDS] },
        transactionId: { type: ["string", "null"] },
        splitId: { type: ["string", "null"] },
        expectedTransactionRevision: { type: "string" },
        accountId: { type: ["string", "null"] },
        bookedOn: { type: "string" },
        amountMinor: { type: "string" },
        currency: { type: "string" },
        payee: { type: ["string", "null"], maxLength: 200 },
        transactionTitle: { type: ["string", "null"], maxLength: 300 },
        categoryId: { type: ["string", "null"] },
      },
    },
  }),
  propose_business_cost: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_business_cost,
    llmToolTitle: "Propose Business Cost Allocation",
    llmToolDescription:
      "Create a pending draft proposal inside a business workspace to allocate VAT/KUP for an existing outflow OR atomically post a new business outflow and allocate it.",
    keywords: Object.freeze([
      "business",
      "firma",
      "jdg",
      "koszt firmowy",
      "vat",
      "kup",
      "faktura",
      "cost",
      "tax",
      "odliczenie",
    ]),
    argsSchema: ProposeBusinessCostArgsSchema,
    overrideSchema: ProposeBusinessCostOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "title",
        "rationale",
        "profileMode",
        "netMinor",
        "vatMinor",
      ],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        transactionId: { type: ["string", "null"] },
        splitId: { type: ["string", "null"] },
        documentId: { type: ["string", "null"] },
        assetId: { type: ["string", "null"] },
        accountId: { type: ["string", "null"] },
        bookedOn: { type: "string" },
        currency: { type: "string" },
        payee: { type: ["string", "null"], maxLength: 200 },
        transactionTitle: { type: ["string", "null"], maxLength: 300 },
        categoryId: { type: ["string", "null"] },
        profileMode: { type: "string", enum: [...BUSINESS_COST_PROFILE_MODES] },
        year: { type: "integer", minimum: 2000, maximum: 2100 },
        vehicleOwnership: { type: "string", enum: [...MIXED_VEHICLE_OWNERSHIPS] },
        expenseKind: { type: "string", enum: [...MIXED_VEHICLE_EXPENSE_KINDS] },
        vatPayerStatus: { type: "string", enum: [...MIXED_VEHICLE_VAT_STATUSES] },
        pitForm: { type: "string", enum: [...MIXED_VEHICLE_PIT_FORMS] },
        netMinor: { type: "string" },
        vatMinor: { type: "string" },
        deductibleVatMinor: { type: "string" },
        kupMinor: { type: "string" },
        costCenter: { type: ["string", "null"], maxLength: 64 },
        taxDeductiblePctBps: { type: ["integer", "null"], minimum: 0, maximum: 10000 },
      },
    },
  }),
  propose_budget_update: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_budget_update,
    llmToolTitle: "Propose Budget Update",
    llmToolDescription:
      "Create a pending draft proposal to edit an existing budget's limit, period, rollover, categories, or archive state using optimistic concurrency.",
    keywords: Object.freeze([
      "budget",
      "budżet",
      "budzet",
      "update",
      "edit",
      "zmień",
      "zmien",
      "podnieś",
      "podnies",
      "limit",
      "rollover",
      "archiwizuj",
    ]),
    argsSchema: ProposeBudgetUpdateArgsSchema,
    overrideSchema: ProposeBudgetUpdateOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "budgetId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        budgetId: { type: "string" },
        expectedRevision: { type: "string" },
        name: { type: "string", minLength: 1, maxLength: 120 },
        periodKind: { type: "string", enum: [...BUDGET_PERIOD_KINDS] },
        limitMinor: { type: "string" },
        rollover: { type: "boolean" },
        startsOn: { type: "string" },
        endsOn: { type: ["string", "null"] },
        thresholds: {
          type: "array",
          items: { type: "integer", enum: [...BUDGET_THRESHOLDS] },
        },
        categoryIds: { type: "array", items: { type: "string" } },
        archived: { type: "boolean" },
      },
    },
  }),
  propose_goal_update: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_goal_update,
    llmToolTitle: "Propose Goal Update",
    llmToolDescription:
      "Create a pending draft proposal to edit an existing savings goal's target amount, deadline, notes, or archive state using optimistic concurrency.",
    keywords: Object.freeze([
      "goal",
      "cel",
      "update",
      "edit",
      "zmień",
      "zmien",
      "oszczędności",
      "oszczednosci",
      "target",
      "archiwizuj",
    ]),
    argsSchema: ProposeGoalUpdateArgsSchema,
    overrideSchema: ProposeGoalUpdateOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "goalId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        goalId: { type: "string" },
        expectedRevision: { type: "string" },
        name: { type: "string", minLength: 1, maxLength: 120 },
        targetMinor: { type: "string" },
        currency: { type: "string" },
        targetOn: { type: ["string", "null"] },
        fundingMode: { type: "string", enum: [...GOAL_FUNDING_MODES] },
        dedicatedAccountId: { type: ["string", "null"] },
        notes: { type: ["string", "null"], maxLength: 500 },
        archived: { type: "boolean" },
      },
    },
  }),
  propose_rule_update: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_rule_update,
    llmToolTitle: "Propose Categorization Rule Update",
    llmToolDescription:
      "Create a pending draft proposal to edit an existing categorization rule's pattern, category, priority, or enabled state using optimistic concurrency.",
    keywords: Object.freeze([
      "rule",
      "reguła",
      "regula",
      "update",
      "edit",
      "zmień",
      "zmien",
      "wyłącz",
      "wylacz",
      "kategoria",
      "priority",
    ]),
    argsSchema: ProposeRuleUpdateArgsSchema,
    overrideSchema: ProposeRuleUpdateOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale", "ruleId"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        ruleId: { type: "string" },
        expectedRevision: { type: "string" },
        name: { type: "string", minLength: 1, maxLength: 120 },
        priority: { type: "integer", minimum: 1, maximum: 10000 },
        pattern: { type: "string", minLength: 1, maxLength: 200 },
        matchField: { type: "string", enum: ["payee", "title", "both"] },
        categoryId: { type: "string" },
        enabled: { type: "boolean" },
        detachFromPack: { type: "boolean" },
      },
    },
  }),
  propose_workspace_modules: Object.freeze({
    ...WAVE3_ACTION_UI_METADATA.propose_workspace_modules,
    llmToolTitle: "Propose Workspace Module Toggle",
    llmToolDescription:
      "Owner-only: create a high-impact pending draft proposal to enable or disable optional workspace modules (excluding security-sensitive modules ai_assistant, emergency_vault, broker_sync, and inbox).",
    keywords: Object.freeze([
      "modules",
      "moduły",
      "moduly",
      "enable",
      "disable",
      "włącz",
      "wlacz",
      "wyłącz",
      "wylacz",
      "workspace",
      "ustawienia",
      "settings",
    ]),
    argsSchema: ProposeWorkspaceModulesArgsSchema,
    overrideSchema: ProposeWorkspaceModulesOverrideSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "rationale"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200 },
        rationale: { type: "string", minLength: 1, maxLength: 1000 },
        enableModules: {
          type: "array",
          maxItems: 20,
          items: { type: "string", enum: [...MODULE_KEYS] },
        },
        disableModules: {
          type: "array",
          maxItems: 20,
          items: { type: "string", enum: [...MODULE_KEYS] },
        },
        expectedRevision: { type: "string" },
      },
    },
  }),
});

export const REGISTERED_ACTION_METADATA: Readonly<
  Record<RegisteredProposalKind, TresoActionMeta<RegisteredProposalKind>>
> = /*#__PURE__*/ Object.freeze({
  ...WAVE1_ACTION_METADATA,
  ...WAVE2_ACTION_METADATA,
  ...WAVE3_ACTION_METADATA,
});

// =============================================================================
// 4. Wave 1 Session-Only Context Read Tool Definitions + discover_treso_tools
// =============================================================================

export interface SessionToolDefinition {
  readonly name: AssistantContextReadToolName | typeof DISCOVER_TRESO_TOOLS_NAME;
  readonly title: string;
  readonly description: string;
  readonly domain: TresoActionDomain;
  readonly readOnly: true;
  readonly requiredModules: readonly ModuleKey[];
  readonly keywords: readonly string[];
  readonly schema: z.ZodTypeAny;
  readonly jsonSchema: Readonly<Record<string, unknown>>;
}

export const ListAccountsArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  includeArchived: z.boolean().optional(),
});

export const ListCategoriesArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  kind: z.enum(CATEGORY_KINDS).optional(),
  includeTags: z.boolean().optional(),
});

export const SearchTransactionsArgsSchema = /*#__PURE__*/ z
  .strictObject({
    view: AiToolViewSchema.optional(),
    query: z.string().trim().min(1).max(200).optional(),
    from: AiToolIsoDaySchema.optional(),
    to: AiToolIsoDaySchema.optional(),
    accountId: AiToolUuidSchema.optional(),
    categoryId: AiToolUuidSchema.optional(),
    minMinor: AiToolNonNegativeMinorSchema.optional(),
    maxMinor: AiToolNonNegativeMinorSchema.optional(),
    uncategorizedOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(30).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["query", data.query]]);
    if (data.from && data.to && data.from > data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "to date must be on or after from date",
      });
    }
  });

export const ListGoalsArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  includeArchived: z.boolean().optional(),
});

export const ListValuationsArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  assetType: z.string().trim().min(1).max(40).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ListSubscriptionsArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  status: z.enum(SUBSCRIPTION_STATUSES).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ListContractsArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  decision: z.enum(CONTRACT_DECISIONS).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ListProjectsArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  status: z.enum(PROJECT_STATUSES).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ListPersonalLoansArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  includeSettled: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ListWorkspaceModulesArgsSchema = /*#__PURE__*/ z.strictObject({});

export const ListPaymentMethodsArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  accountId: AiToolUuidSchema.optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ListInboxEventsArgsSchema = /*#__PURE__*/ z.strictObject({
  state: z
    .enum([
      "pending",
      "review_required",
      "accepted",
      "matched",
      "rejected",
      "expired",
      "all",
    ])
    .optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ListPortfoliosArgsSchema = /*#__PURE__*/ z
  .strictObject({
    view: AiToolViewSchema.optional(),
    includeArchived: z.boolean().optional(),
    instrumentQuery: z.string().trim().min(1).max(120).optional(),
    instrumentKind: z.enum(INSTRUMENT_KINDS).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["instrumentQuery", data.instrumentQuery]]);
  });

export const ListAssetsArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  assetKind: z.enum(PROPERTY_ASSET_KINDS).optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const ListRulesArgsSchema = /*#__PURE__*/ z.strictObject({
  view: AiToolViewSchema.optional(),
  enabled: z.boolean().optional(),
  categoryId: AiToolUuidSchema.optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const DiscoverTresoToolsArgsSchema = /*#__PURE__*/ z
  .strictObject({
    query: z.string().trim().min(1).max(200),
    domain: z.enum(TRESO_ACTION_DOMAINS).optional(),
    limit: z.number().int().min(1).max(12).optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssues(ctx, [["query", data.query]]);
  });

export const ASSISTANT_CONTEXT_READ_TOOL_DEFINITIONS: Readonly<
  Record<AssistantContextReadToolName, SessionToolDefinition>
> = /*#__PURE__*/ Object.freeze({
  list_accounts: Object.freeze({
    name: "list_accounts" as const,
    title: "List Accounts",
    description: "List visible bank, cash, and credit accounts with IDs, currencies, and visibility.",
    domain: "ledger" as const,
    readOnly: true as const,
    requiredModules: Object.freeze([]),
    keywords: Object.freeze(["accounts", "konta", "mbank", "pko", "bank", "balance"]),
    schema: ListAccountsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        includeArchived: { type: "boolean" },
      },
    },
  }),
  list_categories: Object.freeze({
    name: "list_categories" as const,
    title: "List Categories and Tags",
    description: "List visible expense/income categories and optionally tags with IDs.",
    domain: "ledger" as const,
    readOnly: true as const,
    requiredModules: Object.freeze([]),
    keywords: Object.freeze(["categories", "kategorie", "tags", "tagi"]),
    schema: ListCategoriesArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        kind: { type: "string", enum: [...CATEGORY_KINDS] },
        includeTags: { type: "boolean" },
      },
    },
  }),
  search_transactions: Object.freeze({
    name: "search_transactions" as const,
    title: "Search Transactions",
    description: "Search up to 30 visible transactions by text, date range, account, category, amount, or uncategorized status.",
    domain: "ledger" as const,
    readOnly: true as const,
    requiredModules: Object.freeze([]),
    keywords: Object.freeze(["transactions", "transakcje", "search", "szukaj", "payee", "uncategorized"]),
    schema: SearchTransactionsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        query: { type: "string", minLength: 1, maxLength: 200 },
        from: { type: "string" },
        to: { type: "string" },
        accountId: { type: "string" },
        categoryId: { type: "string" },
        minMinor: { type: "string" },
        maxMinor: { type: "string" },
        uncategorizedOnly: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
    },
  }),
  list_goals: Object.freeze({
    name: "list_goals" as const,
    title: "List Goals",
    description: "List visible savings goals with IDs, target amounts, currencies, and deadlines.",
    domain: "planning" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["goals"] as const),
    keywords: Object.freeze(["goals", "cele", "savings", "oszczędności"]),
    schema: ListGoalsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        includeArchived: { type: "boolean" },
      },
    },
  }),
  list_valuations: Object.freeze({
    name: "list_valuations" as const,
    title: "List Valuations",
    description: "List recent market and manual asset valuations and FX/gold quote freshness.",
    domain: "wealth" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["investments_net_worth"] as const),
    keywords: Object.freeze(["valuations", "wyceny", "kursy", "quotes", "fx", "gold"]),
    schema: ListValuationsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        assetType: { type: "string", minLength: 1, maxLength: 40 },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
  list_subscriptions: Object.freeze({
    name: "list_subscriptions" as const,
    title: "List Subscriptions",
    description: "List visible recurring subscriptions with IDs, cadences, amounts, and next due dates.",
    domain: "planning" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["subscriptions_cards"] as const),
    keywords: Object.freeze(["subscriptions", "subskrypcje", "recurring", "cykliczne", "netflix"]),
    schema: ListSubscriptionsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        status: { type: "string", enum: [...SUBSCRIPTION_STATUSES] },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
  list_contracts: Object.freeze({
    name: "list_contracts" as const,
    title: "List Contracts",
    description: "List visible contracts with notice periods, renewal dates, and decision statuses.",
    domain: "planning" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["contracts"] as const),
    keywords: Object.freeze(["contracts", "umowy", "notice", "wypowiedzenie", "renewal"]),
    schema: ListContractsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        decision: { type: "string", enum: [...CONTRACT_DECISIONS] },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
  list_projects: Object.freeze({
    name: "list_projects" as const,
    title: "List Projects",
    description: "List visible projects with lifecycle status and planned budgets.",
    domain: "planning" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["projects"] as const),
    keywords: Object.freeze(["projects", "projekty", "remont", "renovation"]),
    schema: ListProjectsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        status: { type: "string", enum: [...PROJECT_STATUSES] },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
  list_personal_loans: Object.freeze({
    name: "list_personal_loans" as const,
    title: "List Personal Loans",
    description: "List visible personal IOUs and shared expense loans with open balances.",
    domain: "household" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["personal_loans"] as const),
    keywords: Object.freeze(["loans", "pożyczki", "pozyczki", "iou", "debt", "długi"]),
    schema: ListPersonalLoansArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        includeSettled: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
  list_workspace_modules: Object.freeze({
    name: "list_workspace_modules" as const,
    title: "List Workspace Modules",
    description: "List enabled and available optional modules for the active workspace.",
    domain: "workspace" as const,
    readOnly: true as const,
    requiredModules: Object.freeze([]),
    keywords: Object.freeze(["modules", "moduły", "moduly", "workspace", "settings", "enabled"]),
    schema: ListWorkspaceModulesArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  }),
  list_payment_methods: Object.freeze({
    name: "list_payment_methods" as const,
    title: "List Payment Methods",
    description:
      "List visible cards, BLIK, direct debit, and standing order payment methods linked to accounts (with last4/expiry metadata only, never PAN/CVV/PIN).",
    domain: "planning" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["subscriptions_cards"] as const),
    keywords: Object.freeze([
      "payment",
      "methods",
      "metody",
      "płatności",
      "platnosci",
      "card",
      "karta",
      "blik",
      "standing_order",
      "zlecenie",
    ]),
    schema: ListPaymentMethodsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        accountId: { type: "string" },
        includeArchived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
  list_inbox_events: Object.freeze({
    name: "list_inbox_events" as const,
    title: "List Inbox Events",
    description:
      "List the caller's private inbox notification events awaiting booking or review.",
    domain: "ledger" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["inbox"] as const),
    keywords: Object.freeze([
      "inbox",
      "skrzynka",
      "powiadomienia",
      "notifications",
      "pending",
      "oczekujące",
      "oczekujace",
      "book",
    ]),
    schema: ListInboxEventsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        state: {
          type: "string",
          enum: [
            "pending",
            "review_required",
            "accepted",
            "matched",
            "rejected",
            "expired",
            "all",
          ],
        },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
  list_portfolios: Object.freeze({
    name: "list_portfolios" as const,
    title: "List Portfolios and Instruments",
    description:
      "List visible brokerage portfolios with positions and optionally search public investment instruments (ISIN, MIC, symbol).",
    domain: "wealth" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["investments_net_worth"] as const),
    keywords: Object.freeze([
      "portfolios",
      "portfel",
      "portfele",
      "broker",
      "etf",
      "akcje",
      "instruments",
      "instrumenty",
      "isin",
      "xtb",
      "ike",
      "ikze",
      "trade",
    ]),
    schema: ListPortfoliosArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        includeArchived: { type: "boolean" },
        instrumentQuery: { type: "string", minLength: 1, maxLength: 120 },
        instrumentKind: { type: "string", enum: [...INSTRUMENT_KINDS] },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
  list_assets: Object.freeze({
    name: "list_assets" as const,
    title: "List Real Estate & Vehicle Assets",
    description:
      "List visible properties and vehicles with IDs, acquisition costs, and latest appraisal values.",
    domain: "wealth" as const,
    readOnly: true as const,
    requiredModules: Object.freeze(["investments_net_worth"] as const),
    keywords: Object.freeze([
      "assets",
      "majątek",
      "majatek",
      "properties",
      "nieruchomości",
      "nieruchomosci",
      "mieszkanie",
      "vehicle",
      "pojazd",
      "samochód",
      "samochod",
      "auto",
    ]),
    schema: ListAssetsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        assetKind: { type: "string", enum: [...PROPERTY_ASSET_KINDS] },
        includeArchived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
  list_rules: Object.freeze({
    name: "list_rules" as const,
    title: "List Categorization Rules",
    description:
      "List visible deterministic categorization rules with IDs, priorities, filters, categories, and revisions.",
    domain: "planning" as const,
    readOnly: true as const,
    requiredModules: Object.freeze([]),
    keywords: Object.freeze([
      "rules",
      "reguły",
      "reguly",
      "categorization",
      "kategoryzacja",
      "auto",
      "pattern",
    ]),
    schema: ListRulesArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        view: { type: "string", enum: ["mine", "ours", "all"] },
        enabled: { type: "boolean" },
        categoryId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  }),
});

export const DISCOVER_TRESO_TOOLS_DEFINITION: SessionToolDefinition =
  /*#__PURE__*/ Object.freeze({
    name: DISCOVER_TRESO_TOOLS_NAME,
    title: "Discover Treso Tools",
    description:
      "Search the caller's authorized enabled read and action tools by keyword and optional domain, loading matching tool schemas for the next round.",
    domain: "workspace" as const,
    readOnly: true as const,
    requiredModules: Object.freeze([]),
    keywords: Object.freeze(["discover", "search", "find", "tools", "narzędzia"]),
    schema: DiscoverTresoToolsArgsSchema,
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200 },
        domain: { type: "string", enum: [...TRESO_ACTION_DOMAINS] },
        limit: { type: "integer", minimum: 1, maximum: 12 },
      },
    },
  });

// =============================================================================
// 5. Provider-Agnostic Tool Discovery & Session OpenAI Tool Specs
// =============================================================================

export interface DiscoverableToolEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly domain: string;
  readonly readOnly: boolean;
  readonly keywords?: readonly string[];
}

function foldForSearch(input: string): string {
  return input
    .toLowerCase()
    .replace(/ł/g, "l")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function tokenizeQuery(query: string): string[] {
  const folded = foldForSearch(query);
  const parts = folded.split(/[^a-z0-9]+/g).filter((t) => t.length >= 2);
  return [...new Set(parts)];
}

export function searchDiscoverableTools(
  query: string,
  domain: string | undefined,
  eligibleTools: readonly DiscoverableToolEntry[],
  limit = 8,
): readonly DiscoverableToolEntry[] {
  const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 12));
  const foldedQuery = foldForSearch(query.trim());
  if (foldedQuery.length === 0) return [];
  const tokens = tokenizeQuery(foldedQuery);
  const domainFilter = domain?.trim().toLowerCase() || undefined;

  const scored: Array<{ entry: DiscoverableToolEntry; score: number }> = [];
  for (const entry of eligibleTools) {
    if (domainFilter && entry.domain.toLowerCase() !== domainFilter) {
      continue;
    }
    const nameFold = foldForSearch(entry.name);
    const titleFold = foldForSearch(entry.title);
    const descFold = foldForSearch(entry.description);
    const domainFold = foldForSearch(entry.domain);
    const keywordFolds = (entry.keywords ?? []).map(foldForSearch);

    let score = 0;
    if (nameFold === foldedQuery) {
      score += 100;
    } else if (nameFold.includes(foldedQuery)) {
      score += 25;
    }

    for (const token of tokens) {
      if (nameFold.includes(token)) score += 10;
      if (titleFold.includes(token)) score += 6;
      if (domainFold === token) score += 5;
      if (descFold.includes(token)) score += 3;
      for (const kw of keywordFolds) {
        if (kw === token) {
          score += 8;
          break;
        }
        if (kw.startsWith(token) || kw.includes(token)) {
          score += 5;
          break;
        }
      }
    }

    if (score > 0) {
      scored.push({ entry, score });
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || a.entry.name.localeCompare(b.entry.name, "en"),
  );
  return scored.slice(0, safeLimit).map((item) => item.entry);
}

export interface OpenAiSessionFunctionToolSpec
  extends Omit<OpenAiFunctionToolSpec, "name"> {
  readonly name: SessionAiToolName;
}

export function buildSessionOpenAiToolSpecs(
  allowedToolNames: readonly SessionAiToolName[],
): OpenAiSessionFunctionToolSpec[] {
  const seen = new Set<SessionAiToolName>();
  const specs: OpenAiSessionFunctionToolSpec[] = [];

  for (const name of allowedToolNames) {
    if (seen.has(name) || !isSessionAiToolName(name)) continue;
    seen.add(name);

    if (name === DISCOVER_TRESO_TOOLS_NAME) {
      specs.push({
        type: "function",
        name,
        description: DISCOVER_TRESO_TOOLS_DEFINITION.description,
        parameters: { ...DISCOVER_TRESO_TOOLS_DEFINITION.jsonSchema },
        strict: false,
      });
    } else if (isAssistantContextReadToolName(name)) {
      const def = ASSISTANT_CONTEXT_READ_TOOL_DEFINITIONS[name];
      specs.push({
        type: "function",
        name: def.name,
        description: def.description,
        parameters: { ...def.jsonSchema },
        strict: false,
      });
    } else if (isRegisteredProposalKind(name)) {
      const meta = REGISTERED_ACTION_METADATA[name];
      if (!meta.llmCallable) continue;
      specs.push({
        type: "function",
        name: meta.kind,
        description: meta.llmToolDescription,
        parameters: { ...meta.jsonSchema },
        strict: false,
      });
    } else if (isSkillContextReadonlyToolName(name)) {
      const def = SKILL_CONTEXT_READONLY_TOOL_DEFINITIONS[name];
      specs.push({
        type: "function",
        name: def.name,
        description: def.description,
        parameters: { ...def.jsonSchema },
        strict: false,
      });
    } else if (isReadonlyAiToolName(name)) {
      const def = AI_TOOL_DEFINITIONS[name];
      specs.push({
        type: "function",
        name: def.name,
        description: def.description,
        parameters: { ...def.jsonSchema },
        strict: false,
      });
    }
  }

  return specs;
}
