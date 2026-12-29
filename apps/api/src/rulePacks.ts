import {
  type ApplyRulePackBodyDto,
  ApplyRulePackBodySchema,
  type ApplyRulePackResponseDto,
  ApplyRulePackResponseSchema,
  type LocaleId,
  type PreviewRulePackBodyDto,
  PreviewRulePackBodySchema,
  type PreviewRulePackResponseDto,
  PreviewRulePackResponseSchema,
  type RulePackApplyModeDto,
  type RulePackCategoryMappingItemDto,
  type RulePackDiffItemDto,
  RulePackIdParamsSchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertPgBigInt,
  type BankRow,
  ConflictError,
  type Ctx,
  type Id,
  isUuid,
  NotFoundError,
  normalizeCurrency,
  normalizeFingerprintText,
  type PackRule,
  type RulePack,
  type Scope,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import {
  classifyWithOrigin,
  createCategoryCore,
  deserializeRuleFilters,
  loadActiveScopeRules,
  recordCategoryOrigin,
  type RulePackEntryState,
  serializeRuleFilters,
  trialPack,
  validateRuleFilters,
} from "@tresorium/core/rules";
import { listPacks } from "@tresorium/country-packs";
import "@tresorium/country-packs/pl";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { resolveTargetScope } from "./accounts.js";
import { registerV1Route } from "./routes.js";

const PREVIEW_MAX_TX_SCAN = 5_000;

export type ApplyPackMode = RulePackApplyModeDto;

export interface ApplyPackOptions {
  /** Explicit map of pack `categoryKey` -> existing `categoryId` in `scope`. */
  readonly categoryMap?: Readonly<Record<string, Id>>;
  /**
   * Explicit confirmation to create missing starter categories for unmapped `categoryKey`s.
   * Defaults to `true` for direct domain calls when omitted; HTTP routes pass `false` unless confirmed.
   */
  readonly createMissingCategories?: boolean;
  /** Locale for newly created starter categories (uses Polish names for "pl", English fallback otherwise). */
  readonly locale?: LocaleId;
  /** Explicit confirmation for `mode === "undo"` (HTTP routes require `true`). */
  readonly confirmUndo?: boolean;
  /** Optional opt-in retroactive categorization of strictly uncategorized posted transactions. */
  readonly applyToUncategorized?: boolean;
}

export interface CreatedStarterCategory {
  readonly categoryKey: string;
  readonly categoryId: Id;
  readonly name: string;
}

export interface ApplyPackResult {
  readonly added: number;
  readonly kept: number;
  readonly undone: number;
  readonly updated: number;
  readonly disabled: number;
  readonly categorized: number;
  readonly createdCategories: readonly CreatedStarterCategory[];
  readonly diff: {
    readonly toAdd: number;
    readonly toUpdate: number;
    readonly toKeep: number;
    readonly toKeepDetached: number;
    readonly toDisable: number;
  };
}

interface StarterCategoryMetadata {
  readonly pl: string;
  readonly en: string;
  readonly aliases: readonly string[];
}

const STARTER_CATEGORY_METADATA: Readonly<
  Record<string, StarterCategoryMetadata>
> = Object.freeze({
  groceries: {
    pl: "Zakupy spożywcze",
    en: "Groceries",
    aliases: ["spozywcze", "zywnosc", "food", "jedzenie", "supermarket"],
  },
  fuel: {
    pl: "Paliwo",
    en: "Fuel",
    aliases: ["benzyna", "paliwo i auto", "gas", "stacja paliw"],
  },
  personal_care: {
    pl: "Drogeria i higiena",
    en: "Personal care",
    aliases: ["drogeria", "kosmetyki", "higiena", "personal care"],
  },
  subscriptions: {
    pl: "Subskrypcje",
    en: "Subscriptions",
    aliases: ["abonamenty", "streaming", "subscriptions"],
  },
  transport: {
    pl: "Transport",
    en: "Transport",
    aliases: ["komunikacja", "przejazdy", "podroze", "commute"],
  },
  dining: {
    pl: "Gastronomia",
    en: "Dining",
    aliases: ["restauracje", "jedzenie na miescie", "kawiarnie", "restaurants"],
  },
  online_shopping: {
    pl: "Zakupy online",
    en: "Online shopping",
    aliases: ["zakupy", "shopping", "e-commerce", "zakupy internetowe"],
  },
  shipping: {
    pl: "Przesyłki i kurierzy",
    en: "Shipping",
    aliases: ["paczki", "kurier", "poczta", "delivery"],
  },
  telecom: {
    pl: "Telekomunikacja",
    en: "Telecom",
    aliases: ["telefon i internet", "internet", "telefon", "mobile"],
  },
  health: {
    pl: "Zdrowie i apteka",
    en: "Health",
    aliases: ["zdrowie", "apteka", "leki", "pharmacy"],
  },
});

interface ExistingPackEntryRow {
  readonly id: string;
  readonly pack_id: string;
  readonly pack_version: string;
  readonly rule_key: string;
  readonly rule_id: string | null;
  readonly installed_revision: string;
  readonly category_key: string;
  readonly state: RulePackEntryState;
  readonly rule_priority: number | null;
  readonly rule_name: string | null;
  readonly rule_filters: unknown;
  readonly rule_category_id: string | null;
  readonly rule_enabled: boolean | null;
  readonly rule_revision: string | null;
}

interface ScopeCategoryRow {
  readonly id: string;
  readonly name: string;
  readonly kind: "expense" | "income" | "transfer";
  readonly archived_at: Date | string | null;
}

interface UndoCandidateRow {
  readonly origin_id: string;
  readonly transaction_id: string;
  readonly previous_category_id: string | null;
  readonly assigned_category_id: string;
  readonly assigned_revision: string;
  readonly tx_status: "posted" | "voided";
  readonly tx_category_id: string | null;
  readonly tx_revision: string;
  readonly has_splits: boolean;
  readonly has_doc_categories: boolean;
}

function formatFallbackCategoryName(categoryKey: string): string {
  const words = categoryKey
    .trim()
    .split(/[_\-\s]+/)
    .filter((w) => w.length > 0)
    .map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase());
  return (words.join(" ") || "General").slice(0, 80);
}

export function getSuggestedStarterCategoryName(
  categoryKey: string,
  locale: LocaleId = "pl",
): string {
  const meta = STARTER_CATEGORY_METADATA[categoryKey];
  if (!meta) {
    return formatFallbackCategoryName(categoryKey);
  }
  return locale === "pl" ? meta.pl : meta.en;
}

function derivePackRuleName(rule: PackRule): string {
  const trimmed = rule.description.trim();
  if (trimmed.length >= 1 && trimmed.length <= 120) {
    return trimmed;
  }
  if (trimmed.length > 120) {
    return trimmed.slice(0, 120).trim();
  }
  return rule.id.slice(0, 120);
}

export function findRegisteredRulePack(
  packId: string,
): { readonly country: string; readonly pack: RulePack } | null {
  const trimmed = packId.trim();
  for (const countryPack of listPacks()) {
    for (const rp of countryPack.rulePacks ?? []) {
      if (rp.id === trimmed) {
        return { country: countryPack.country, pack: rp };
      }
    }
  }
  return null;
}

async function assertValidScopeInTx(tx: Tx, scope: Scope): Promise<void> {
  if (
    !scope ||
    !isUuid(scope.workspace_id) ||
    !isUuid(scope.scope_id) ||
    !isUuid(scope.owner_user_id) ||
    (scope.visibility !== "shared" && scope.visibility !== "private")
  ) {
    throw new NotFoundError("Target scope not found", { code: "NOT_FOUND" });
  }
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.scopes
     WHERE workspace_id = $1::uuid
       AND id = $2::uuid
       AND owner_user_id = $3::uuid
       AND visibility = $4::text
     LIMIT 1`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
    ],
  );
  if (res.rows.length === 0) {
    throw new NotFoundError("Target scope not found", { code: "NOT_FOUND" });
  }
}

async function acquireRulesLock(tx: Tx, scope: Scope): Promise<void> {
  await tx.client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:rules:' || $1::text || ':' || $2::text, 0)
     )`,
    [scope.workspace_id.toLowerCase(), scope.scope_id.toLowerCase()],
  );
}

function isEntryDetached(entry: ExistingPackEntryRow): boolean {
  if (entry.state === "detached") return true;
  if (entry.rule_id === null || entry.rule_revision === null) return true;
  return BigInt(entry.rule_revision) !== BigInt(entry.installed_revision);
}

async function loadExistingEntries(
  tx: Tx,
  scope: Scope,
  packId: string,
  forUpdate: boolean,
): Promise<ExistingPackEntryRow[]> {
  const res = await tx.client.query<ExistingPackEntryRow>(
    `SELECT
       rpe.id,
       rpe.pack_id,
       rpe.pack_version,
       rpe.rule_key,
       rpe.rule_id,
       rpe.installed_revision::text AS installed_revision,
       rpe.category_key,
       rpe.state,
       r.priority AS rule_priority,
       r.name AS rule_name,
       r.filters AS rule_filters,
       r.category_id AS rule_category_id,
       r.enabled AS rule_enabled,
       r.revision::text AS rule_revision
     FROM public.rule_pack_entries AS rpe
     LEFT JOIN public.rules AS r
       ON r.workspace_id = rpe.workspace_id
      AND r.scope_id = rpe.scope_id
      AND r.id = rpe.rule_id
     WHERE rpe.workspace_id = $1::uuid
       AND rpe.scope_id = $2::uuid
       AND rpe.pack_id = $3::text
     ORDER BY rpe.rule_key ASC${forUpdate ? " FOR UPDATE OF rpe" : ""}`,
    [scope.workspace_id, scope.scope_id, packId],
  );
  return res.rows;
}

async function loadUndoCandidates(
  tx: Tx,
  scope: Scope,
  packId: string,
  forUpdate: boolean,
): Promise<UndoCandidateRow[]> {
  const res = await tx.client.query<UndoCandidateRow>(
    `SELECT
       co.id AS origin_id,
       co.transaction_id,
       co.previous_category_id,
       co.category_id AS assigned_category_id,
       co.assigned_revision::text AS assigned_revision,
       t.status AS tx_status,
       t.category_id AS tx_category_id,
       t.revision::text AS tx_revision,
       EXISTS (
         SELECT 1
         FROM public.splits AS s
         WHERE s.workspace_id = t.workspace_id
           AND s.scope_id = t.scope_id
           AND s.transaction_id = t.id
       ) AS has_splits,
       EXISTS (
         SELECT 1
         FROM public.document_transaction_links AS dtl
         INNER JOIN public.receipt_items AS ri
           ON ri.workspace_id = dtl.workspace_id
          AND ri.scope_id = dtl.scope_id
          AND ri.document_id = dtl.document_id
          AND ri.category_id IS NOT NULL
         WHERE dtl.workspace_id = t.workspace_id
           AND dtl.scope_id = t.scope_id
           AND dtl.transaction_id = t.id
       ) AS has_doc_categories
     FROM public.category_origins AS co
     INNER JOIN public.transactions AS t
       ON t.workspace_id = co.workspace_id
      AND t.scope_id = co.scope_id
      AND t.id = co.transaction_id
     WHERE co.workspace_id = $1::uuid
       AND co.scope_id = $2::uuid
       AND co.pack_id = $3::text
       AND co.pack_version IS NOT NULL
     ORDER BY t.id ASC${forUpdate ? " FOR UPDATE OF t, co" : ""}`,
    [scope.workspace_id, scope.scope_id, packId],
  );
  return res.rows;
}

function isUndoCandidateUntouched(row: UndoCandidateRow): boolean {
  return (
    row.tx_status === "posted" &&
    BigInt(row.tx_revision) === BigInt(row.assigned_revision) &&
    row.tx_category_id === row.assigned_category_id &&
    !row.has_splits &&
    !row.has_doc_categories
  );
}

interface ResolvedCategoryPlan {
  readonly items: readonly RulePackCategoryMappingItemDto[];
  readonly resolvedByKey: ReadonlyMap<string, Id>;
  readonly missingKeys: readonly string[];
}

async function resolveCategoryPlan(
  tx: Tx,
  scope: Scope,
  pack: RulePack,
  options: {
    readonly categoryMap?: Readonly<Record<string, Id>>;
    readonly createMissingCategories: boolean;
    readonly locale: LocaleId;
    readonly materializeMissing: boolean;
    readonly requiredKeys?: ReadonlySet<string>;
  },
): Promise<{
  readonly plan: ResolvedCategoryPlan;
  readonly createdCategories: CreatedStarterCategory[];
}> {
  const orderedKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const rule of pack.rules) {
    if (!seenKeys.has(rule.categoryKey)) {
      seenKeys.add(rule.categoryKey);
      orderedKeys.push(rule.categoryKey);
    }
  }

  const catRes = await tx.client.query<ScopeCategoryRow>(
    `SELECT id, name, kind, archived_at
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
     ORDER BY id ASC`,
    [scope.workspace_id, scope.scope_id],
  );
  const allById = new Map<string, ScopeCategoryRow>(
    catRes.rows.map((row) => [row.id.toLowerCase(), row]),
  );
  const activeExpenseCats = catRes.rows.filter(
    (row) => row.archived_at === null && row.kind === "expense",
  );
  const activeByNormName = new Map<string, ScopeCategoryRow>();
  for (const cat of activeExpenseCats) {
    const norm = normalizeFingerprintText(cat.name);
    if (norm.length > 0 && !activeByNormName.has(norm)) {
      activeByNormName.set(norm, cat);
    }
  }

  // Validate ALL explicitly supplied categoryMap entries upfront (foreign scope -> 404, archived -> 422)
  const explicitMap = options.categoryMap ?? {};
  const validatedExplicit = new Map<string, Id>();
  for (const [key, rawCatId] of Object.entries(explicitMap)) {
    if (!isUuid(rawCatId)) {
      throw new ValidationError(`Invalid categoryId for key '${key}'`, {
        code: "INVALID_CATEGORY",
      });
    }
    const found = allById.get(rawCatId.toLowerCase());
    if (!found) {
      throw new NotFoundError(
        `Mapped category for '${key}' was not found in target scope`,
        { code: "NOT_FOUND" },
      );
    }
    if (found.archived_at !== null) {
      throw new ValidationError(
        `Mapped category for '${key}' is archived and cannot be targeted`,
        { code: "CATEGORY_ARCHIVED" },
      );
    }
    validatedExplicit.set(key, found.id);
  }

  const items: RulePackCategoryMappingItemDto[] = [];
  const resolvedByKey = new Map<string, Id>();
  const missingKeys: string[] = [];
  const createdCategories: CreatedStarterCategory[] = [];

  for (const key of orderedKeys) {
    const suggestedName = getSuggestedStarterCategoryName(key, options.locale);
    const meta = STARTER_CATEGORY_METADATA[key];

    let existingMatch: ScopeCategoryRow | undefined;
    const candidateNames: string[] = [
      suggestedName,
      ...(meta ? [meta.pl, meta.en, key, ...meta.aliases] : [key]),
    ];
    for (const candidate of candidateNames) {
      const hit = activeByNormName.get(normalizeFingerprintText(candidate));
      if (hit) {
        existingMatch = hit;
        break;
      }
    }

    const explicitId = validatedExplicit.get(key);
    if (explicitId !== undefined) {
      resolvedByKey.set(key, explicitId);
      items.push({
        categoryKey: key,
        suggestedName,
        existingCategoryId: existingMatch?.id ?? null,
        mappedCategoryId: explicitId,
        action: "mapped",
      });
      continue;
    }

    if (existingMatch !== undefined) {
      resolvedByKey.set(key, existingMatch.id);
      items.push({
        categoryKey: key,
        suggestedName,
        existingCategoryId: existingMatch.id,
        mappedCategoryId: existingMatch.id,
        action: "mapped",
      });
      continue;
    }

    const isRequired =
      options.requiredKeys === undefined || options.requiredKeys.has(key);

    if (options.createMissingCategories) {
      if (options.materializeMissing && isRequired) {
        const created = await createCategoryCore(tx, scope, {
          name: suggestedName,
          kind: "expense",
        });
        activeByNormName.set(normalizeFingerprintText(created.name), {
          id: created.id,
          name: created.name,
          kind: created.kind,
          archived_at: null,
        });
        resolvedByKey.set(key, created.id);
        createdCategories.push({
          categoryKey: key,
          categoryId: created.id,
          name: created.name,
        });
        items.push({
          categoryKey: key,
          suggestedName,
          existingCategoryId: null,
          mappedCategoryId: created.id,
          action: "create",
        });
      } else {
        items.push({
          categoryKey: key,
          suggestedName,
          existingCategoryId: null,
          mappedCategoryId: null,
          action: "create",
        });
      }
    } else {
      missingKeys.push(key);
      items.push({
        categoryKey: key,
        suggestedName,
        existingCategoryId: null,
        mappedCategoryId: null,
        action: "missing",
      });
    }
  }

  return {
    plan: {
      items,
      resolvedByKey,
      missingKeys,
    },
    createdCategories,
  };
}

function didPackRuleDefinitionChange(
  entry: ExistingPackEntryRow,
  packRule: PackRule,
  nextCategoryId: Id,
): boolean {
  if (entry.rule_priority === null || Number(entry.rule_priority) !== packRule.priority) {
    return true;
  }
  const desiredName = derivePackRuleName(packRule);
  if (entry.rule_name !== desiredName) {
    return true;
  }
  if (entry.rule_category_id !== nextCategoryId) {
    return true;
  }
  const currentFiltersJson = JSON.stringify(
    serializeRuleFilters(deserializeRuleFilters(entry.rule_filters)),
  );
  const nextFiltersJson = JSON.stringify(
    serializeRuleFilters(validateRuleFilters(packRule.filters)),
  );
  return currentFiltersJson !== nextFiltersJson;
}

function resolveUpgradeTargetCategoryId(
  existing: ExistingPackEntryRow,
  packRule: PackRule,
  resolvedCategories: ReadonlyMap<string, Id>,
  explicitCategoryKeys?: ReadonlySet<string>,
): Id | null {
  if (explicitCategoryKeys?.has(packRule.categoryKey)) {
    return (
      resolvedCategories.get(packRule.categoryKey) ?? existing.rule_category_id
    );
  }
  if (existing.category_key !== packRule.categoryKey) {
    return (
      resolvedCategories.get(packRule.categoryKey) ?? existing.rule_category_id
    );
  }
  return existing.rule_category_id;
}

function computePackDiff(
  pack: RulePack,
  mode: ApplyPackMode,
  existingEntries: readonly ExistingPackEntryRow[],
  resolvedCategories: ReadonlyMap<string, Id>,
  explicitCategoryKeys?: ReadonlySet<string>,
): {
  readonly items: RulePackDiffItemDto[];
  readonly toAdd: number;
  readonly toUpdate: number;
  readonly toKeep: number;
  readonly toKeepDetached: number;
  readonly toDisable: number;
} {
  const existingByKey = new Map<string, ExistingPackEntryRow>(
    existingEntries.map((e) => [e.rule_key, e]),
  );
  const packKeys = new Set<string>(pack.rules.map((r) => r.id));

  const items: RulePackDiffItemDto[] = [];
  let toAdd = 0;
  let toUpdate = 0;
  let toKeep = 0;
  let toKeepDetached = 0;
  let toDisable = 0;

  if (mode === "disable" || mode === "undo") {
    for (const entry of existingEntries) {
      const detached = isEntryDetached(entry);
      const packRule = pack.rules.find((r) => r.id === entry.rule_key);
      const description =
        packRule?.description ?? entry.rule_name ?? entry.rule_key;
      const priority = packRule?.priority ?? Number(entry.rule_priority ?? 100);

      if (detached) {
        toKeepDetached += 1;
        items.push({
          ruleKey: entry.rule_key,
          ruleId: entry.rule_id,
          categoryKey: entry.category_key,
          priority,
          description,
          action: "keep_detached",
          installedVersion: entry.pack_version,
        });
      } else if (entry.state === "active" && entry.rule_enabled !== false) {
        toDisable += 1;
        items.push({
          ruleKey: entry.rule_key,
          ruleId: entry.rule_id,
          categoryKey: entry.category_key,
          priority,
          description,
          action: "disable",
          installedVersion: entry.pack_version,
        });
      } else {
        toKeep += 1;
        items.push({
          ruleKey: entry.rule_key,
          ruleId: entry.rule_id,
          categoryKey: entry.category_key,
          priority,
          description,
          action: "keep",
          installedVersion: entry.pack_version,
        });
      }
    }
    return { items, toAdd, toUpdate, toKeep, toKeepDetached, toDisable };
  }

  for (const packRule of pack.rules) {
    const existing = existingByKey.get(packRule.id);
    if (!existing) {
      toAdd += 1;
      items.push({
        ruleKey: packRule.id,
        ruleId: null,
        categoryKey: packRule.categoryKey,
        priority: packRule.priority,
        description: packRule.description,
        action: "add",
        installedVersion: null,
      });
      continue;
    }

    if (isEntryDetached(existing)) {
      toKeepDetached += 1;
      items.push({
        ruleKey: packRule.id,
        ruleId: existing.rule_id,
        categoryKey: existing.category_key,
        priority: Number(existing.rule_priority ?? packRule.priority),
        description: packRule.description,
        action: "keep_detached",
        installedVersion: existing.pack_version,
      });
      continue;
    }

    if (mode === "install") {
      if (existing.state === "disabled" || existing.rule_enabled === false) {
        toUpdate += 1;
        items.push({
          ruleKey: packRule.id,
          ruleId: existing.rule_id,
          categoryKey: packRule.categoryKey,
          priority: packRule.priority,
          description: packRule.description,
          action: "update",
          installedVersion: existing.pack_version,
        });
      } else {
        toKeep += 1;
        items.push({
          ruleKey: packRule.id,
          ruleId: existing.rule_id,
          categoryKey: existing.category_key,
          priority: packRule.priority,
          description: packRule.description,
          action: "keep",
          installedVersion: existing.pack_version,
        });
      }
      continue;
    }

    // mode === "upgrade"
    const nextCatId = resolveUpgradeTargetCategoryId(
      existing,
      packRule,
      resolvedCategories,
      explicitCategoryKeys,
    );
    const changed =
      existing.pack_version !== pack.version ||
      existing.category_key !== packRule.categoryKey ||
      (nextCatId !== null &&
        didPackRuleDefinitionChange(existing, packRule, nextCatId));
    if (changed) {
      toUpdate += 1;
      items.push({
        ruleKey: packRule.id,
        ruleId: existing.rule_id,
        categoryKey: packRule.categoryKey,
        priority: packRule.priority,
        description: packRule.description,
        action: "update",
        installedVersion: existing.pack_version,
      });
    } else {
      toKeep += 1;
      items.push({
        ruleKey: packRule.id,
        ruleId: existing.rule_id,
        categoryKey: existing.category_key,
        priority: packRule.priority,
        description: packRule.description,
        action: "keep",
        installedVersion: existing.pack_version,
      });
    }
  }

  // Upgrade mode: untouched rules removed from the new pack version are disabled (never deleted)
  if (mode === "upgrade") {
    for (const existing of existingEntries) {
      if (packKeys.has(existing.rule_key)) continue;
      if (isEntryDetached(existing)) {
        toKeepDetached += 1;
        items.push({
          ruleKey: existing.rule_key,
          ruleId: existing.rule_id,
          categoryKey: existing.category_key,
          priority: Number(existing.rule_priority ?? 100),
          description: existing.rule_name ?? existing.rule_key,
          action: "keep_detached",
          installedVersion: existing.pack_version,
        });
      } else if (existing.state === "active" && existing.rule_enabled !== false) {
        toDisable += 1;
        items.push({
          ruleKey: existing.rule_key,
          ruleId: existing.rule_id,
          categoryKey: existing.category_key,
          priority: Number(existing.rule_priority ?? 100),
          description: existing.rule_name ?? existing.rule_key,
          action: "disable",
          installedVersion: existing.pack_version,
        });
      } else {
        toKeep += 1;
        items.push({
          ruleKey: existing.rule_key,
          ruleId: existing.rule_id,
          categoryKey: existing.category_key,
          priority: Number(existing.rule_priority ?? 100),
          description: existing.rule_name ?? existing.rule_key,
          action: "keep",
          installedVersion: existing.pack_version,
        });
      }
    }
  }

  return { items, toAdd, toUpdate, toKeep, toKeepDetached, toDisable };
}

function summarizePackStatus(
  existingEntries: readonly ExistingPackEntryRow[],
): {
  readonly installedVersion: string | null;
  readonly status: "not_installed" | "active" | "disabled" | "partial";
} {
  if (existingEntries.length === 0) {
    return { installedVersion: null, status: "not_installed" };
  }
  const managedVersions = [
    ...new Set(
      existingEntries
        .filter((e) => !isEntryDetached(e))
        .map((e) => e.pack_version),
    ),
  ].sort();
  const allVersions = [
    ...new Set(existingEntries.map((e) => e.pack_version)),
  ].sort();
  const installedVersion =
    managedVersions[0] ?? allVersions[allVersions.length - 1] ?? null;

  let activeCount = 0;
  let disabledCount = 0;
  let detachedCount = 0;
  for (const e of existingEntries) {
    if (isEntryDetached(e)) {
      detachedCount += 1;
    } else if (e.state === "active" && e.rule_enabled !== false) {
      activeCount += 1;
    } else {
      disabledCount += 1;
    }
  }

  if (activeCount > 0 && disabledCount === 0 && detachedCount === 0) {
    return { installedVersion, status: "active" };
  }
  if (activeCount === 0 && disabledCount > 0 && detachedCount === 0) {
    return { installedVersion, status: "disabled" };
  }
  return { installedVersion, status: "partial" };
}

async function applyToUncategorizedTransactions(
  tx: Tx,
  scope: Scope,
): Promise<number> {
  const activeRules = await loadActiveScopeRules(
    tx,
    scope.workspace_id,
    scope.scope_id,
  );
  if (activeRules.length === 0) {
    return 0;
  }
  const ruleById = new Map(activeRules.map((r) => [r.id, r]));

  const txRes = await tx.client.query<{
    id: string;
    account_id: string;
    booked_on: string;
    occurred_on: string | null;
    amount_minor: string;
    currency: string;
    payee: string;
    title: string;
    source_id: string | null;
  }>(
    `SELECT
       t.id,
       t.account_id,
       t.booked_on::text AS booked_on,
       t.occurred_on::text AS occurred_on,
       t.amount_minor::text AS amount_minor,
       t.currency,
       t.payee,
       t.title,
       t.source_id
     FROM public.transactions AS t
     WHERE t.workspace_id = $1::uuid
       AND t.scope_id = $2::uuid
       AND t.status = 'posted'
       AND t.posting_kind = 'ordinary'
       AND t.category_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.splits AS s
         WHERE s.workspace_id = t.workspace_id
           AND s.scope_id = t.scope_id
           AND s.transaction_id = t.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.transfer_pairs AS tp
         WHERE tp.workspace_id = t.workspace_id
           AND tp.scope_id = t.scope_id
           AND tp.status = 'confirmed'
           AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
       )
       AND NOT EXISTS (
         SELECT 1
         FROM public.document_transaction_links AS dtl
         INNER JOIN public.receipt_items AS ri
           ON ri.workspace_id = dtl.workspace_id
          AND ri.scope_id = dtl.scope_id
          AND ri.document_id = dtl.document_id
          AND ri.category_id IS NOT NULL
         WHERE dtl.workspace_id = t.workspace_id
           AND dtl.scope_id = t.scope_id
           AND dtl.transaction_id = t.id
       )
     ORDER BY t.id ASC
     FOR UPDATE OF t`,
    [scope.workspace_id, scope.scope_id],
  );

  let categorized = 0;
  for (const row of txRes.rows) {
    const bankRow: BankRow = {
      sourceId: row.source_id,
      booked: assertIsoDay(String(row.booked_on).slice(0, 10)),
      occurred: row.occurred_on
        ? assertIsoDay(String(row.occurred_on).slice(0, 10))
        : null,
      amount: {
        minor: assertPgBigInt(BigInt(row.amount_minor), "transactions.amount_minor"),
        currency: normalizeCurrency(row.currency),
      },
      payee: row.payee,
      title: row.title,
    };

    const hit = classifyWithOrigin(bankRow, row.account_id, activeRules);
    if (!hit) continue;

    const matchedRule = ruleById.get(hit.ruleId);
    const activePack =
      matchedRule?.pack?.state === "active" ? matchedRule.pack : null;

    await tx.client.query(
      `UPDATE public.transactions
       SET category_id = $4::uuid,
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid`,
      [scope.workspace_id, scope.scope_id, row.id, hit.categoryId],
    );

    await recordCategoryOrigin(tx, {
      workspaceId: scope.workspace_id,
      scopeId: scope.scope_id,
      transactionId: row.id,
      ruleId: hit.ruleId,
      categoryId: hit.categoryId,
      previousCategoryId: null,
      packId: activePack?.packId ?? null,
      packVersion: activePack?.packVersion ?? null,
    });

    categorized += 1;
  }

  return categorized;
}

/**
 * M3v2-04 core domain contract:
 * `applyPack(tx, scope, pack, mode, options?) -> Promise<{ added, kept, undone, ... }>`
 *
 * - `install`: idempotent install; second run returns `added === 0`. Detached/edited rules
 *   keep their user edits & version entry and are never duplicated or overwritten.
 * - `upgrade`: adds new pack rules, updates untouched rules in place, disables removed untouched
 *   rules without deleting, and never overwrites detached/edited rules.
 * - `disable`: disables untouched active pack rules without deleting, leaving detached rules intact.
 * - `undo`: disables untouched active pack rules without deleting and reverts ONLY untouched
 *   pack-assigned transactions (`t.revision = co.assigned_revision`, matching `category_id`,
 *   no splits, no document categories).
 */
export async function applyPack(
  tx: Tx,
  scope: Scope,
  pack: RulePack,
  mode: ApplyPackMode,
  options: ApplyPackOptions = {},
): Promise<ApplyPackResult> {
  if (
    !pack ||
    typeof pack !== "object" ||
    typeof pack.id !== "string" ||
    pack.id.trim().length === 0 ||
    typeof pack.version !== "string" ||
    pack.version.trim().length === 0 ||
    !Array.isArray(pack.rules)
  ) {
    throw new ValidationError("Valid RulePack is required", {
      code: "INVALID_COUNTRY_PACK",
    });
  }

  if (mode === "undo" && options.confirmUndo === false) {
    throw new ValidationError("Undo requires explicit user confirmation", {
      code: "UNDO_CONFIRMATION_REQUIRED",
    });
  }

  await assertValidScopeInTx(tx, scope);
  await acquireRulesLock(tx, scope);

  const existingEntries = await loadExistingEntries(tx, scope, pack.id, true);
  const existingByKey = new Map<string, ExistingPackEntryRow>(
    existingEntries.map((e) => [e.rule_key, e]),
  );

  // Determine which category keys are actually needed for adds/updates in install/upgrade
  const requiredKeys = new Set<string>();
  if (mode === "install" || mode === "upgrade") {
    for (const packRule of pack.rules) {
      const existing = existingByKey.get(packRule.id);
      if (!existing) {
        requiredKeys.add(packRule.categoryKey);
      } else if (
        mode === "upgrade" &&
        !isEntryDetached(existing) &&
        (existing.category_key !== packRule.categoryKey ||
          options.categoryMap?.[packRule.categoryKey] !== undefined)
      ) {
        requiredKeys.add(packRule.categoryKey);
      }
    }
  }

  const locale = options.locale ?? "pl";
  const allowCreateMissing = options.createMissingCategories ?? true;

  // Validate category mappings & optionally create missing starter categories
  let resolvedByKey: ReadonlyMap<string, Id> = new Map();
  let createdCategories: CreatedStarterCategory[] = [];

  if (mode === "install" || mode === "upgrade") {
    const preCheck = await resolveCategoryPlan(tx, scope, pack, {
      ...(options.categoryMap !== undefined
        ? { categoryMap: options.categoryMap }
        : {}),
      createMissingCategories: allowCreateMissing,
      locale,
      materializeMissing: false,
      requiredKeys,
    });

    const blockingMissingKeys = preCheck.plan.missingKeys.filter((k) =>
      requiredKeys.has(k),
    );
    if (blockingMissingKeys.length > 0 && !allowCreateMissing) {
      throw new ValidationError(
        `Category mapping or createMissingCategories confirmation is required for: ${blockingMissingKeys.join(", ")}`,
        {
          code: "CATEGORY_MAPPING_REQUIRED",
          details: { missingCategoryKeys: blockingMissingKeys },
        },
      );
    }

    const materialized = await resolveCategoryPlan(tx, scope, pack, {
      ...(options.categoryMap !== undefined
        ? { categoryMap: options.categoryMap }
        : {}),
      createMissingCategories: allowCreateMissing,
      locale,
      materializeMissing: true,
      requiredKeys,
    });
    resolvedByKey = materialized.plan.resolvedByKey;
    createdCategories = materialized.createdCategories;
  }

  const explicitCategoryKeys = options.categoryMap
    ? new Set(Object.keys(options.categoryMap))
    : undefined;
  const diffBefore = computePackDiff(
    pack,
    mode,
    existingEntries,
    resolvedByKey,
    explicitCategoryKeys,
  );

  let added = 0;
  let updated = 0;
  let kept = 0;
  let disabled = 0;
  let undone = 0;
  let categorized = 0;

  if (mode === "install" || mode === "upgrade") {
    const packKeys = new Set<string>(pack.rules.map((r) => r.id));

    for (const packRule of pack.rules) {
      const existing = existingByKey.get(packRule.id);
      const validatedFilters = validateRuleFilters(packRule.filters);
      const serializedFiltersJson = JSON.stringify(
        serializeRuleFilters(validatedFilters),
      );
      const ruleName = derivePackRuleName(packRule);

      if (!existing) {
        const targetCategoryId = resolvedByKey.get(packRule.categoryKey);
        if (!targetCategoryId) {
          throw new ValidationError(
            `Category mapping is required for '${packRule.categoryKey}'`,
            {
              code: "CATEGORY_MAPPING_REQUIRED",
              details: { missingCategoryKeys: [packRule.categoryKey] },
            },
          );
        }

        const insertedRuleRes = await tx.client.query<{
          id: string;
          revision: string;
        }>(
          `INSERT INTO public.rules (
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             priority,
             name,
             filters,
             category_id,
             enabled
           )
           VALUES (
             $1::uuid,
             $2::uuid,
             $3::uuid,
             $4::text,
             $5::integer,
             $6::text,
             $7::jsonb,
             $8::uuid,
             true
           )
           RETURNING id, revision::text AS revision`,
          [
            scope.workspace_id,
            scope.scope_id,
            scope.owner_user_id,
            scope.visibility,
            packRule.priority,
            ruleName,
            serializedFiltersJson,
            targetCategoryId,
          ],
        );
        const newRule = insertedRuleRes.rows[0]!;

        await tx.client.query(
          `INSERT INTO public.rule_pack_entries (
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             pack_id,
             pack_version,
             rule_key,
             rule_id,
             installed_revision,
             category_key,
             state
           )
           VALUES (
             $1::uuid,
             $2::uuid,
             $3::uuid,
             $4::text,
             $5::text,
             $6::text,
             $7::text,
             $8::uuid,
             $9::bigint,
             $10::text,
             'active'
           )`,
          [
            scope.workspace_id,
            scope.scope_id,
            scope.owner_user_id,
            scope.visibility,
            pack.id,
            pack.version,
            packRule.id,
            newRule.id,
            newRule.revision,
            packRule.categoryKey,
          ],
        );
        added += 1;
        continue;
      }

      // Existing entry: NEVER overwrite or duplicate if detached or edited!
      if (isEntryDetached(existing)) {
        if (existing.state !== "detached") {
          await tx.client.query(
            `UPDATE public.rule_pack_entries
             SET state = 'detached',
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid`,
            [scope.workspace_id, scope.scope_id, existing.id],
          );
        }
        kept += 1;
        continue;
      }

      if (mode === "install") {
        if (existing.state === "disabled" || existing.rule_enabled === false) {
          const reEnabledRes = await tx.client.query<{ revision: string }>(
            `UPDATE public.rules
             SET enabled = true,
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid
             RETURNING revision::text AS revision`,
            [scope.workspace_id, scope.scope_id, existing.rule_id],
          );
          const nextRev = reEnabledRes.rows[0]!.revision;
          await tx.client.query(
            `UPDATE public.rule_pack_entries
             SET state = 'active',
                 installed_revision = $4::bigint,
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid`,
            [scope.workspace_id, scope.scope_id, existing.id, nextRev],
          );
          updated += 1;
        }
        kept += 1;
        continue;
      }

      // mode === "upgrade" on untouched entry
      const nextCategoryId = resolveUpgradeTargetCategoryId(
        existing,
        packRule,
        resolvedByKey,
        explicitCategoryKeys,
      )!;

      const defChanged = didPackRuleDefinitionChange(
        existing,
        packRule,
        nextCategoryId,
      );
      if (
        defChanged ||
        existing.pack_version !== pack.version ||
        existing.category_key !== packRule.categoryKey
      ) {
        let nextInstalledRev = existing.installed_revision;
        if (defChanged) {
          const updRuleRes = await tx.client.query<{ revision: string }>(
            `UPDATE public.rules
             SET priority = $4::integer,
                 name = $5::text,
                 filters = $6::jsonb,
                 category_id = $7::uuid,
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid
             RETURNING revision::text AS revision`,
            [
              scope.workspace_id,
              scope.scope_id,
              existing.rule_id,
              packRule.priority,
              ruleName,
              serializedFiltersJson,
              nextCategoryId,
            ],
          );
          nextInstalledRev = updRuleRes.rows[0]!.revision;
        }

        await tx.client.query(
          `UPDATE public.rule_pack_entries
           SET pack_version = $4::text,
               installed_revision = $5::bigint,
               category_key = $6::text,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid`,
          [
            scope.workspace_id,
            scope.scope_id,
            existing.id,
            pack.version,
            nextInstalledRev,
            packRule.categoryKey,
          ],
        );
        updated += 1;
      }
      kept += 1;
    }

    // Upgrade: disable (never delete) untouched entries removed in the new pack version
    if (mode === "upgrade") {
      for (const existing of existingEntries) {
        if (packKeys.has(existing.rule_key)) continue;
        if (isEntryDetached(existing)) {
          if (existing.state !== "detached") {
            await tx.client.query(
              `UPDATE public.rule_pack_entries
               SET state = 'detached',
                   revision = revision + 1
               WHERE workspace_id = $1::uuid
                 AND scope_id = $2::uuid
                 AND id = $3::uuid`,
              [scope.workspace_id, scope.scope_id, existing.id],
            );
          }
          kept += 1;
          continue;
        }
        if (existing.state === "active" && existing.rule_id !== null) {
          const disRes = await tx.client.query<{ revision: string }>(
            `UPDATE public.rules
             SET enabled = false,
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid
             RETURNING revision::text AS revision`,
            [scope.workspace_id, scope.scope_id, existing.rule_id],
          );
          const nextRev = disRes.rows[0]!.revision;
          await tx.client.query(
            `UPDATE public.rule_pack_entries
             SET state = 'disabled',
                 pack_version = $4::text,
                 installed_revision = $5::bigint,
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid`,
            [
              scope.workspace_id,
              scope.scope_id,
              existing.id,
              pack.version,
              nextRev,
            ],
          );
          disabled += 1;
        }
        kept += 1;
      }
    }

    if (options.applyToUncategorized === true) {
      categorized = await applyToUncategorizedTransactions(tx, scope);
    }
  } else {
    // mode === "disable" or "undo": disable untouched active rules without deleting
    for (const existing of existingEntries) {
      if (isEntryDetached(existing)) {
        if (existing.state !== "detached") {
          await tx.client.query(
            `UPDATE public.rule_pack_entries
             SET state = 'detached',
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND id = $3::uuid`,
            [scope.workspace_id, scope.scope_id, existing.id],
          );
        }
        kept += 1;
        continue;
      }

      if (existing.state === "active" && existing.rule_id !== null) {
        const disRes = await tx.client.query<{ revision: string }>(
          `UPDATE public.rules
           SET enabled = false,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid
           RETURNING revision::text AS revision`,
          [scope.workspace_id, scope.scope_id, existing.rule_id],
        );
        const nextRev = disRes.rows[0]!.revision;
        await tx.client.query(
          `UPDATE public.rule_pack_entries
           SET state = 'disabled',
               installed_revision = $4::bigint,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid`,
          [scope.workspace_id, scope.scope_id, existing.id, nextRev],
        );
        disabled += 1;
      }
      kept += 1;
    }

    if (mode === "undo") {
      const candidates = await loadUndoCandidates(tx, scope, pack.id, true);
      for (const candidate of candidates) {
        if (!isUndoCandidateUntouched(candidate)) {
          continue;
        }
        await tx.client.query(
          `UPDATE public.transactions
           SET category_id = $4::uuid,
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid`,
          [
            scope.workspace_id,
            scope.scope_id,
            candidate.transaction_id,
            candidate.previous_category_id,
          ],
        );
        await tx.client.query(
          `DELETE FROM public.category_origins
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid`,
          [scope.workspace_id, scope.scope_id, candidate.origin_id],
        );
        undone += 1;
      }
    }
  }

  return {
    added,
    kept,
    undone,
    updated,
    disabled,
    categorized,
    createdCategories,
    diff: {
      toAdd: diffBefore.toAdd,
      toUpdate: diffBefore.toUpdate,
      toKeep: diffBefore.toKeep,
      toKeepDetached: diffBefore.toKeepDetached,
      toDisable: diffBefore.toDisable,
    },
  };
}

async function loadPreviewBankRows(
  tx: Tx,
  scope: Scope,
  batchId?: Id,
): Promise<BankRow[]> {
  if (batchId !== undefined) {
    const batchRes = await tx.client.query<{
      id: string;
      workspace_id: string;
      scope_id: string;
    }>(
      `SELECT id, workspace_id, scope_id
       FROM public.import_batches
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [scope.workspace_id, scope.scope_id, batchId],
    );
    if (batchRes.rows.length === 0) {
      throw new NotFoundError("Import batch not found in target scope", {
        code: "NOT_FOUND",
      });
    }
    const rowsRes = await tx.client.query<{
      booked_on: string;
      occurred_on: string | null;
      amount_minor: string;
      currency: string;
      payee: string;
      title: string;
      source_id: string | null;
    }>(
      `SELECT
         booked_on::text AS booked_on,
         occurred_on::text AS occurred_on,
         amount_minor::text AS amount_minor,
         currency,
         payee,
         title,
         source_id
       FROM public.import_rows
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND batch_id = $3::uuid
         AND decision IN ('import', 'conflict')
       ORDER BY row_index ASC`,
      [scope.workspace_id, scope.scope_id, batchId],
    );
    return rowsRes.rows.map((row) => ({
      sourceId: row.source_id,
      booked: assertIsoDay(String(row.booked_on).slice(0, 10)),
      occurred: row.occurred_on
        ? assertIsoDay(String(row.occurred_on).slice(0, 10))
        : null,
      amount: {
        minor: assertPgBigInt(BigInt(row.amount_minor), "import_rows.amount_minor"),
        currency: normalizeCurrency(row.currency),
      },
      payee: row.payee,
      title: row.title,
    }));
  }

  const txRes = await tx.client.query<{
    booked_on: string;
    occurred_on: string | null;
    amount_minor: string;
    currency: string;
    payee: string;
    title: string;
    source_id: string | null;
  }>(
    `SELECT
       t.booked_on::text AS booked_on,
       t.occurred_on::text AS occurred_on,
       t.amount_minor::text AS amount_minor,
       t.currency,
       t.payee,
       t.title,
       t.source_id
     FROM public.transactions AS t
     WHERE t.workspace_id = $1::uuid
       AND t.scope_id = $2::uuid
       AND t.status = 'posted'
       AND t.posting_kind = 'ordinary'
       AND t.category_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.splits AS s
         WHERE s.workspace_id = t.workspace_id
           AND s.scope_id = t.scope_id
           AND s.transaction_id = t.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.transfer_pairs AS tp
         WHERE tp.workspace_id = t.workspace_id
           AND tp.scope_id = t.scope_id
           AND tp.status = 'confirmed'
           AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
       )
       AND NOT EXISTS (
         SELECT 1
         FROM public.document_transaction_links AS dtl
         INNER JOIN public.receipt_items AS ri
           ON ri.workspace_id = dtl.workspace_id
          AND ri.scope_id = dtl.scope_id
          AND ri.document_id = dtl.document_id
          AND ri.category_id IS NOT NULL
         WHERE dtl.workspace_id = t.workspace_id
           AND dtl.scope_id = t.scope_id
           AND dtl.transaction_id = t.id
       )
     ORDER BY t.booked_on DESC, t.id DESC
     LIMIT $3::integer`,
    [scope.workspace_id, scope.scope_id, PREVIEW_MAX_TX_SCAN],
  );
  return txRes.rows.map((row) => ({
    sourceId: row.source_id,
    booked: assertIsoDay(String(row.booked_on).slice(0, 10)),
    occurred: row.occurred_on
      ? assertIsoDay(String(row.occurred_on).slice(0, 10))
      : null,
    amount: {
      minor: assertPgBigInt(BigInt(row.amount_minor), "transactions.amount_minor"),
      currency: normalizeCurrency(row.currency),
    },
    payee: row.payee,
    title: row.title,
  }));
}

export async function previewRulePackApi(
  tx: Tx,
  ctx: Ctx,
  packId: string,
  input: PreviewRulePackBodyDto = {},
): Promise<PreviewRulePackResponseDto> {
  const registered = findRegisteredRulePack(packId);
  if (!registered) {
    throw new NotFoundError("Rule pack not found", { code: "NOT_FOUND" });
  }

  let targetVisibility: Visibility = input.visibility ?? "shared";
  if (input.batchId !== undefined && input.visibility === undefined) {
    const batchVisRes = await tx.client.query<{ visibility: Visibility }>(
      `SELECT visibility
       FROM public.import_batches
       WHERE id = $1::uuid
       LIMIT 1`,
      [input.batchId],
    );
    const foundBatch = batchVisRes.rows[0];
    if (!foundBatch) {
      throw new NotFoundError("Import batch not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    targetVisibility = foundBatch.visibility;
  }

  const scope = await resolveTargetScope(tx, ctx, targetVisibility);
  const existingEntries = await loadExistingEntries(
    tx,
    scope,
    registered.pack.id,
    false,
  );
  const statusSummary = summarizePackStatus(existingEntries);
  const mode: ApplyPackMode =
    input.mode ??
    (statusSummary.installedVersion === null
      ? "install"
      : statusSummary.installedVersion !== registered.pack.version
        ? "upgrade"
        : "install");
  const locale = input.locale ?? "pl";

  const { plan } = await resolveCategoryPlan(tx, scope, registered.pack, {
    ...(input.categoryMap !== undefined ? { categoryMap: input.categoryMap } : {}),
    createMissingCategories: input.createMissingCategories === true,
    locale,
    materializeMissing: false,
  });

  const explicitCategoryKeys = input.categoryMap
    ? new Set(Object.keys(input.categoryMap))
    : undefined;
  const diff = computePackDiff(
    registered.pack,
    mode,
    existingEntries,
    plan.resolvedByKey,
    explicitCategoryKeys,
  );

  const undoCandidates = await loadUndoCandidates(
    tx,
    scope,
    registered.pack.id,
    false,
  );
  let undoableTransactions = 0;
  let protectedTransactions = 0;
  for (const row of undoCandidates) {
    if (isUndoCandidateUntouched(row)) {
      undoableTransactions += 1;
    } else {
      protectedTransactions += 1;
    }
  }

  const previewRows = await loadPreviewBankRows(tx, scope, input.batchId);
  const trialResult = trialPack(previewRows, registered.pack);

  return {
    packId: registered.pack.id,
    packVersion: registered.pack.version,
    country: registered.country,
    visibility: scope.visibility,
    mode,
    installedVersion: statusSummary.installedVersion,
    status: statusSummary.status,
    trial: {
      eligible: trialResult.eligible,
      matched: trialResult.matched,
      remaining: trialResult.eligible - trialResult.matched,
    },
    diff: {
      toAdd: diff.toAdd,
      toUpdate: diff.toUpdate,
      toKeep: diff.toKeep,
      toKeepDetached: diff.toKeepDetached,
      toDisable: diff.toDisable,
      undoableTransactions,
      protectedTransactions,
      items: diff.items,
    },
    categories: [...plan.items],
    missingCategoryKeys: [...plan.missingKeys],
  };
}

export async function applyRulePackApi(
  tx: Tx,
  ctx: Ctx,
  packId: string,
  input: ApplyRulePackBodyDto,
): Promise<ApplyRulePackResponseDto> {
  const registered = findRegisteredRulePack(packId);
  if (!registered) {
    throw new NotFoundError("Rule pack not found", { code: "NOT_FOUND" });
  }

  if (
    input.expectedVersion !== undefined &&
    input.expectedVersion !== registered.pack.version
  ) {
    throw new ConflictError(
      `Rule pack version mismatch: expected '${input.expectedVersion}', live version is '${registered.pack.version}'`,
      {
        code: "PACK_VERSION_MISMATCH",
        details: {
          expectedVersion: input.expectedVersion,
          currentVersion: registered.pack.version,
        },
      },
    );
  }

  const visibility: Visibility = input.visibility ?? "shared";
  const scope = await resolveTargetScope(tx, ctx, visibility);

  const result = await applyPack(tx, scope, registered.pack, input.mode, {
    ...(input.categoryMap !== undefined ? { categoryMap: input.categoryMap } : {}),
    createMissingCategories: input.createMissingCategories === true,
    locale: input.locale ?? "pl",
    confirmUndo: input.confirmUndo === true,
    applyToUncategorized: input.applyToUncategorized === true,
  });

  return {
    packId: registered.pack.id,
    packVersion: registered.pack.version,
    mode: input.mode,
    visibility: scope.visibility,
    added: result.added,
    updated: result.updated,
    kept: result.kept,
    disabled: result.disabled,
    undone: result.undone,
    categorized: result.categorized,
    createdCategories: [...result.createdCategories],
    diff: result.diff,
  };
}

export function registerRulePackRoutes(app: FastifyInstance): void {
  registerV1Route(app, {
    method: "POST",
    path: "/rule-packs/:id/preview",
    scope: "write:transactions",
    moduleKey: "country_packs",
    idempotent: false,
    summary:
      "Preview a country starter rule pack version, diff, category mappings, and real trial match counts without modifying data",
    tags: ["ledger", "rules", "country-packs"],
    paramsSchema: RulePackIdParamsSchema,
    bodySchema: PreviewRulePackBodySchema,
    responseSchema: PreviewRulePackResponseSchema,
    handler: async ({ ctx, params, body, withScope: runScoped }) => {
      const result = await runScoped((tx) =>
        previewRulePackApi(tx, ctx, params.id, body),
      );
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/rule-packs/:id/apply",
    scope: "write:transactions",
    moduleKey: "country_packs",
    summary:
      "Install, upgrade, disable without deleting, or undo untouched assignments for a country starter rule pack",
    tags: ["ledger", "rules", "country-packs"],
    paramsSchema: RulePackIdParamsSchema,
    bodySchema: ApplyRulePackBodySchema,
    responseSchema: ApplyRulePackResponseSchema,
    handler: async ({ ctx, params, body, tx }) => {
      const result = await applyRulePackApi(tx!, ctx, params.id, body);
      return {
        statusCode: 200,
        body: result,
      };
    },
  });
}
