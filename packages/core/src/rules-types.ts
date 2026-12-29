import type { CategoryKind } from "./ledger.js";
import type { Plugin } from "./ports.js";
import type { Id, Instant, Visibility } from "./types.js";

export const MAX_RULE_REGEX_LENGTH = 256;
export const MAX_CATEGORY_DEPTH = 2;
export const MAX_TAGS_PER_TRANSACTION = 50;

export const RULE_REGEX_FIELDS = ["both", "payee", "title"] as const;
export type RuleRegexField = (typeof RULE_REGEX_FIELDS)[number];

export const TAG_COLOR_PRESETS = [
  "emerald",
  "sky",
  "amber",
  "rose",
  "violet",
  "teal",
  "orange",
  "slate",
] as const;
export type TagColorPreset = (typeof TAG_COLOR_PRESETS)[number];

export interface RuleFilters {
  readonly payee?: string | null;
  readonly title?: string | null;
  readonly accountId?: Id | null;
  readonly minAmountMinor?: bigint | null;
  readonly maxAmountMinor?: bigint | null;
  readonly regex?: string | null;
  readonly regexField?: RuleRegexField | null;
}

export interface SerializedRuleFilters {
  readonly payee?: string;
  readonly title?: string;
  readonly accountId?: Id;
  readonly minAmountMinor?: string;
  readonly maxAmountMinor?: string;
  readonly regex?: string;
  readonly regexField?: RuleRegexField;
}

export const RULE_PACK_ENTRY_STATES = [
  "active",
  "disabled",
  "detached",
] as const;
export type RulePackEntryState = (typeof RULE_PACK_ENTRY_STATES)[number];

export interface RulePackOrigin {
  readonly packId: string;
  readonly packVersion: string;
  readonly ruleKey: string;
  readonly categoryKey: string;
  readonly state: RulePackEntryState;
}

export interface RuleClassificationOrigin {
  readonly categoryId: Id;
  readonly ruleId: Id;
}

export interface Rule {
  readonly id: Id;
  readonly priority: number;
  readonly filters: RuleFilters;
  readonly category: Id;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly sourceFingerprint?: string | null;
  readonly revision?: bigint;
  /** Precedence tier: custom user rules ("user") always execute before active country-pack rules ("pack"). */
  readonly origin?: "user" | "pack";
  /** Optional linked country rule-pack provenance metadata. */
  readonly pack?: RulePackOrigin | null;
}

export interface RuleRecord extends Rule {
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly name: string;
  readonly enabled: boolean;
  readonly sourceFingerprint: string | null;
  readonly origin: "user" | "pack";
  readonly pack: RulePackOrigin | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface CategoryRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly name: string;
  readonly kind: CategoryKind;
  readonly parentCategoryId: Id | null;
  readonly archivedAt: Instant | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface TagRecord {
  readonly id: Id;
  readonly workspaceId: Id;
  readonly scopeId: Id;
  readonly ownerUserId: Id;
  readonly visibility: Visibility;
  readonly name: string;
  readonly color: string | null;
  readonly createdAt: Instant;
  readonly revision: bigint;
}

export interface TransactionTagSummary {
  readonly id: Id;
  readonly name: string;
  readonly color: string | null;
}

export interface LearnPreview {
  readonly transactionId: Id;
  readonly categoryId: Id;
  readonly sourceFingerprint: string;
  readonly suggestedName: string;
  readonly filters: RuleFilters;
  readonly matchingTransactionCount: number;
  readonly uncategorizedMatchingCount: number;
  readonly action: "create" | "update";
  readonly existingRuleId: Id | null;
  readonly existingRuleCategoryId: Id | null;
}

export interface LearnOptions {
  readonly name?: string;
  readonly priority?: number;
}

export interface PreviewLearnOptions {
  readonly batchSize?: number;
  readonly maxScanRows?: number;
  readonly scopeIds?: readonly Id[];
}

export interface LearnResult {
  readonly rule: RuleRecord;
  readonly action: "created" | "updated" | "unchanged";
}

export interface PackRule {
  readonly id: string;
  readonly priority: number;
  readonly categoryKey: string;
  readonly filters: RuleFilters;
  readonly description: string;
  readonly examples: readonly string[];
  readonly reject: readonly string[];
}

export type RulePack = Plugin & {
  readonly rules: readonly PackRule[];
};

export interface TrialPackResult {
  readonly eligible: number;
  readonly matched: number;
  readonly ruleIds: (string | null)[];
}

export type PackExpenseExclusionReason =
  | "non_expense_amount"
  | "refund"
  | "own_transfer"
  | "technical";
