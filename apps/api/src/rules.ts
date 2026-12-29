import {
  type CategoryDto,
  CategoryIdParamsSchema,
  CategoryResponseSchema,
  type CreateCategoryBodyDto,
  CreateCategoryBodySchema,
  type CreateRuleBodyDto,
  CreateRuleBodySchema,
  type CreateTagBodyDto,
  CreateTagBodySchema,
  type LearnPreviewBodyDto,
  type LearnPreviewDto,
  LearnPreviewBodySchema,
  LearnPreviewResponseSchema,
  type LearnRuleBodyDto,
  LearnRuleBodySchema,
  type LearnRuleResponseDto,
  LearnRuleResponseSchema,
  type ListCategoriesQueryDto,
  ListCategoriesQuerySchema,
  type ListCategoriesResponseDto,
  ListCategoriesResponseSchema,
  type ListRulesQueryDto,
  ListRulesQuerySchema,
  type ListRulesResponseDto,
  ListRulesResponseSchema,
  type ListTagsQueryDto,
  ListTagsQuerySchema,
  type ListTagsResponseDto,
  ListTagsResponseSchema,
  NoContentResponseSchema,
  type RuleDto,
  type RuleFiltersDto,
  type RuleFiltersInputDto,
  RuleIdParamsSchema,
  RuleResponseSchema,
  type SetTransactionTagsBodyDto,
  SetTransactionTagsBodySchema,
  type TagDto,
  TagIdParamsSchema,
  TagResponseSchema,
  type TransactionDto,
  TransactionIdParamsSchema,
  TransactionResponseSchema,
  type UpdateCategoryBodyDto,
  UpdateCategoryBodySchema,
  type UpdateRuleBodyDto,
  UpdateRuleBodySchema,
  type UpdateTagBodyDto,
  UpdateTagBodySchema,
} from "@tresorium/contracts";
import type { BankRow, Ctx, Id, Visibility } from "@tresorium/core";
import {
  type CategoryRecord,
  classifyWithOrigin,
  createCategoryCore,
  createRuleCore,
  createTagCore,
  deleteRuleCore,
  deleteTagCore,
  type LearnPreview,
  learnDetailed,
  listCategoriesCore,
  listRulesCore,
  listTagsCore,
  loadActiveScopeRules,
  previewLearn,
  type RuleFilters,
  type RuleRecord,
  serializeRuleFilters,
  setTransactionTagsCore,
  type TagRecord,
  updateCategoryCore,
  updateRuleCore,
  updateTagCore,
} from "@tresorium/core/rules";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { resolveTargetScope } from "./accounts.js";
import {
  type DeterministicOrAiCategorySuggestionResult,
  type ExtractContext,
  type ExtractDocumentOptions,
  suggestCategoryForTransaction,
} from "./documents/extract.js";
import { registerV1Route } from "./routes.js";
import { loadTransactionDtoById } from "./transactions.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

function mapCategoryDto(record: CategoryRecord): CategoryDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    scopeId: record.scopeId,
    ownerUserId: record.ownerUserId,
    visibility: record.visibility,
    name: record.name,
    kind: record.kind,
    parentCategoryId: record.parentCategoryId,
    archivedAt: record.archivedAt,
    createdAt: record.createdAt,
    revision: record.revision.toString(),
  };
}

function mapTagDto(record: TagRecord): TagDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    scopeId: record.scopeId,
    ownerUserId: record.ownerUserId,
    visibility: record.visibility,
    name: record.name,
    color: record.color,
    createdAt: record.createdAt,
    revision: record.revision.toString(),
  };
}

function mapRuleFiltersInput(input: RuleFiltersInputDto): RuleFilters {
  return {
    ...(input.payee !== undefined && input.payee !== null
      ? { payee: input.payee }
      : {}),
    ...(input.title !== undefined && input.title !== null
      ? { title: input.title }
      : {}),
    ...(input.accountId !== undefined && input.accountId !== null
      ? { accountId: input.accountId }
      : {}),
    ...(input.minAmountMinor !== undefined && input.minAmountMinor !== null
      ? { minAmountMinor: BigInt(input.minAmountMinor) }
      : {}),
    ...(input.maxAmountMinor !== undefined && input.maxAmountMinor !== null
      ? { maxAmountMinor: BigInt(input.maxAmountMinor) }
      : {}),
    ...(input.regex !== undefined && input.regex !== null
      ? { regex: input.regex }
      : {}),
    ...(input.regexField !== undefined && input.regexField !== null
      ? { regexField: input.regexField }
      : {}),
  };
}

function mapRuleFiltersDto(filters: RuleFilters): RuleFiltersDto {
  return serializeRuleFilters(filters);
}

function mapRuleDto(record: RuleRecord): RuleDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    scopeId: record.scopeId,
    ownerUserId: record.ownerUserId,
    visibility: record.visibility,
    priority: record.priority,
    name: record.name,
    filters: mapRuleFiltersDto(record.filters),
    categoryId: record.category,
    enabled: record.enabled,
    sourceFingerprint: record.sourceFingerprint,
    pack: record.pack ? { ...record.pack } : null,
    createdAt: record.createdAt,
    revision: record.revision.toString(),
  };
}

function mapLearnPreviewDto(preview: LearnPreview): LearnPreviewDto {
  return {
    transactionId: preview.transactionId,
    categoryId: preview.categoryId,
    sourceFingerprint: preview.sourceFingerprint,
    suggestedName: preview.suggestedName,
    filters: mapRuleFiltersDto(preview.filters),
    matchingTransactionCount: preview.matchingTransactionCount,
    uncategorizedMatchingCount: preview.uncategorizedMatchingCount,
    action: preview.action,
    existingRuleId: preview.existingRuleId,
    existingRuleCategoryId: preview.existingRuleCategoryId,
  };
}

export async function listCategoriesApi(
  tx: Tx,
  query: ListCategoriesQueryDto = {},
): Promise<ListCategoriesResponseDto> {
  const scopeIds = await visibleScopes(tx, parseViewParam(query.view, "all"));
  const categories = await listCategoriesCore(tx, {
    includeArchived: query.includeArchived === "true",
    ...(query.kind !== undefined ? { kind: query.kind } : {}),
    scopeIds,
  });
  return {
    categories: categories.map(mapCategoryDto),
  };
}

export async function createCategoryApi(
  tx: Tx,
  ctx: Ctx,
  input: CreateCategoryBodyDto,
): Promise<CategoryDto> {
  const visibility: Visibility = input.visibility ?? "shared";
  const scope = await resolveTargetScope(tx, ctx, visibility);
  const record = await createCategoryCore(tx, scope, {
    name: input.name,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.parentCategoryId !== undefined
      ? { parentCategoryId: input.parentCategoryId }
      : {}),
  });
  return mapCategoryDto(record);
}

export async function updateCategoryApi(
  tx: Tx,
  id: Id,
  input: UpdateCategoryBodyDto,
): Promise<CategoryDto> {
  const record = await updateCategoryCore(tx, id, {
    expectedRevision: BigInt(input.revision),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.parentCategoryId !== undefined
      ? { parentCategoryId: input.parentCategoryId }
      : {}),
    ...(input.archived !== undefined ? { archived: input.archived } : {}),
  });
  return mapCategoryDto(record);
}

export async function listTagsApi(
  tx: Tx,
  query: ListTagsQueryDto = {},
): Promise<ListTagsResponseDto> {
  const scopeIds = await visibleScopes(tx, parseViewParam(query.view, "all"));
  const tags = await listTagsCore(tx, { scopeIds });
  return {
    tags: tags.map(mapTagDto),
  };
}

export async function createTagApi(
  tx: Tx,
  ctx: Ctx,
  input: CreateTagBodyDto,
): Promise<TagDto> {
  const visibility: Visibility = input.visibility ?? "shared";
  const scope = await resolveTargetScope(tx, ctx, visibility);
  const record = await createTagCore(tx, scope, {
    name: input.name,
    ...(input.color !== undefined ? { color: input.color } : {}),
  });
  return mapTagDto(record);
}

export async function updateTagApi(
  tx: Tx,
  id: Id,
  input: UpdateTagBodyDto,
): Promise<TagDto> {
  const record = await updateTagCore(tx, id, {
    expectedRevision: BigInt(input.revision),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
  });
  return mapTagDto(record);
}

export async function deleteTagApi(tx: Tx, id: Id): Promise<void> {
  await deleteTagCore(tx, id);
}

export async function setTransactionTagsApi(
  tx: Tx,
  transactionId: Id,
  input: SetTransactionTagsBodyDto,
): Promise<TransactionDto> {
  await setTransactionTagsCore(tx, transactionId, input.tagIds);
  return loadTransactionDtoById(tx, transactionId);
}

export async function listRulesApi(
  tx: Tx,
  query: ListRulesQueryDto = {},
): Promise<ListRulesResponseDto> {
  const scopeIds = await visibleScopes(tx, parseViewParam(query.view, "all"));
  const rules = await listRulesCore(tx, {
    ...(query.enabled !== undefined
      ? { enabled: query.enabled === "true" }
      : {}),
    ...(query.categoryId !== undefined ? { categoryId: query.categoryId } : {}),
    scopeIds,
  });
  return {
    rules: rules.map(mapRuleDto),
  };
}

export async function createRuleApi(
  tx: Tx,
  ctx: Ctx,
  input: CreateRuleBodyDto,
): Promise<RuleDto> {
  const visibility: Visibility = input.visibility ?? "shared";
  const scope = await resolveTargetScope(tx, ctx, visibility);
  const record = await createRuleCore(tx, scope, {
    name: input.name,
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    filters: mapRuleFiltersInput(input.filters),
    categoryId: input.categoryId,
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  });
  return mapRuleDto(record);
}

export async function updateRuleApi(
  tx: Tx,
  id: Id,
  input: UpdateRuleBodyDto,
): Promise<RuleDto> {
  const record = await updateRuleCore(tx, id, {
    expectedRevision: BigInt(input.revision),
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.filters !== undefined
      ? { filters: mapRuleFiltersInput(input.filters) }
      : {}),
    ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.detachFromPack !== undefined
      ? { detachFromPack: input.detachFromPack }
      : {}),
  });
  return mapRuleDto(record);
}

export async function deleteRuleApi(tx: Tx, id: Id): Promise<void> {
  await deleteRuleCore(tx, id);
}

export async function previewLearnApi(
  tx: Tx,
  input: LearnPreviewBodyDto,
): Promise<LearnPreviewDto> {
  const scopeIds = await visibleScopes(tx, parseViewParam(input.view, "all"));
  const preview = await previewLearn(tx, input.transactionId, input.categoryId, {
    scopeIds,
  });
  return mapLearnPreviewDto(preview);
}

export async function learnRuleApi(
  tx: Tx,
  input: LearnRuleBodyDto,
): Promise<LearnRuleResponseDto> {
  const result = await learnDetailed(tx, input.transactionId, input.categoryId, {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
  });
  return {
    rule: mapRuleDto(result.rule),
    action: result.action,
  };
}

/**
 * Evaluates M1-13 deterministic categorization rules in `(priority ASC, id ASC)`
 * order for a transaction row inside `tx`. Always executes strictly locally
 * with zero AI calls.
 */
export async function matchDeterministicRule(
  tx: Tx,
  workspaceId: Id,
  scopeId: Id,
  accountId: Id,
  row: BankRow,
): Promise<{ readonly categoryId: Id; readonly ruleId: Id } | null> {
  const activeRules = await loadActiveScopeRules(tx, workspaceId, scopeId);
  if (activeRules.length === 0) {
    return null;
  }
  return classifyWithOrigin(row, accountId, activeRules);
}

/**
 * M2-16 deterministic-first categorization helper.
 *
 * ALWAYS evaluates M1-13 deterministic `classify()` rules first and returns
 * immediately with `aiCalls === 0` whenever any enabled rule matches (even if
 * `consent_category_suggestions` is enabled). Only falls back to creating a
 * pending AI category suggestion draft when no deterministic rule matches and
 * the transaction is uncategorized.
 */
export async function classifyWithOptionalAiFallback(
  ctx: ExtractContext,
  transactionId: Id,
  options: ExtractDocumentOptions = {},
): Promise<DeterministicOrAiCategorySuggestionResult> {
  return suggestCategoryForTransaction(ctx, transactionId, options);
}

export function registerRulesRoutes(app: FastifyInstance): void {
  // -------------------------------------------------------------------------
  // Categories (2-level hierarchy)
  // -------------------------------------------------------------------------
  registerV1Route(app, {
    method: "GET",
    path: "/categories",
    scope: "read:transactions",
    summary: "List visible workspace categories (max 2-level hierarchy)",
    tags: ["ledger", "categories"],
    querySchema: ListCategoriesQuerySchema,
    responseSchema: ListCategoriesResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped((tx) => listCategoriesApi(tx, query));
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/categories",
    scope: "write:transactions",
    summary: "Create a category or subcategory (max depth 2) in shared or private scope",
    tags: ["ledger", "categories"],
    bodySchema: CreateCategoryBodySchema,
    responseSchema: CategoryResponseSchema,
    handler: async ({ ctx, body, tx }) => {
      const category = await createCategoryApi(tx!, ctx, body);
      return {
        statusCode: 201,
        body: { category },
      };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/categories/:id",
    scope: "write:transactions",
    summary: "Rename, reparent (max depth 2), or archive/restore a category",
    tags: ["ledger", "categories"],
    paramsSchema: CategoryIdParamsSchema,
    bodySchema: UpdateCategoryBodySchema,
    responseSchema: CategoryResponseSchema,
    handler: async ({ params, body, tx }) => {
      const category = await updateCategoryApi(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { category },
      };
    },
  });

  // -------------------------------------------------------------------------
  // Tags (N:M)
  // -------------------------------------------------------------------------
  registerV1Route(app, {
    method: "GET",
    path: "/tags",
    scope: "read:transactions",
    summary: "List visible workspace tags",
    tags: ["ledger", "tags"],
    querySchema: ListTagsQuerySchema,
    responseSchema: ListTagsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped((tx) => listTagsApi(tx, query));
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/tags",
    scope: "write:transactions",
    summary: "Create a tag in shared or private scope",
    tags: ["ledger", "tags"],
    bodySchema: CreateTagBodySchema,
    responseSchema: TagResponseSchema,
    handler: async ({ ctx, body, tx }) => {
      const tag = await createTagApi(tx!, ctx, body);
      return {
        statusCode: 201,
        body: { tag },
      };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/tags/:id",
    scope: "write:transactions",
    summary: "Update tag name or color",
    tags: ["ledger", "tags"],
    paramsSchema: TagIdParamsSchema,
    bodySchema: UpdateTagBodySchema,
    responseSchema: TagResponseSchema,
    handler: async ({ params, body, tx }) => {
      const tag = await updateTagApi(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { tag },
      };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/tags/:id",
    scope: "write:transactions",
    summary: "Delete a tag and detach it from transactions in scope",
    tags: ["ledger", "tags"],
    paramsSchema: TagIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ params, tx }) => {
      await deleteTagApi(tx!, params.id);
      return { statusCode: 204 };
    },
  });

  registerV1Route(app, {
    method: "PUT",
    path: "/transactions/:id/tags",
    scope: "write:transactions",
    summary: "Replace N:M tags attached to a posted transaction",
    tags: ["ledger", "tags", "transactions"],
    paramsSchema: TransactionIdParamsSchema,
    bodySchema: SetTransactionTagsBodySchema,
    responseSchema: TransactionResponseSchema,
    handler: async ({ params, body, tx }) => {
      const transaction = await setTransactionTagsApi(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { transaction },
      };
    },
  });

  // -------------------------------------------------------------------------
  // Categorization Rules & Learn-Once
  // -------------------------------------------------------------------------
  registerV1Route(app, {
    method: "GET",
    path: "/rules",
    scope: "read:transactions",
    summary: "List visible categorization rules ordered by (priority ASC, id ASC)",
    tags: ["ledger", "rules"],
    querySchema: ListRulesQuerySchema,
    responseSchema: ListRulesResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped((tx) => listRulesApi(tx, query));
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/rules",
    scope: "write:transactions",
    summary: "Create a categorization rule with AND filters and RE2 regex (<= 256 chars)",
    tags: ["ledger", "rules"],
    bodySchema: CreateRuleBodySchema,
    responseSchema: RuleResponseSchema,
    handler: async ({ ctx, body, tx }) => {
      const rule = await createRuleApi(tx!, ctx, body);
      return {
        statusCode: 201,
        body: { rule },
      };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/rules/:id",
    scope: "write:transactions",
    summary: "Update a categorization rule",
    tags: ["ledger", "rules"],
    paramsSchema: RuleIdParamsSchema,
    bodySchema: UpdateRuleBodySchema,
    responseSchema: RuleResponseSchema,
    handler: async ({ params, body, tx }) => {
      const rule = await updateRuleApi(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { rule },
      };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/rules/:id",
    scope: "write:transactions",
    summary: "Delete a categorization rule",
    tags: ["ledger", "rules"],
    paramsSchema: RuleIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ params, tx }) => {
      await deleteRuleApi(tx!, params.id);
      return { statusCode: 204 };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/rules/learn/preview",
    scope: "write:transactions",
    idempotent: false,
    summary: "Preview learn-once rule match counts without creating rules or modifying transactions",
    tags: ["ledger", "rules"],
    bodySchema: LearnPreviewBodySchema,
    responseSchema: LearnPreviewResponseSchema,
    handler: async ({ body, withScope: runScoped }) => {
      const preview = await runScoped((tx) => previewLearnApi(tx, body));
      return {
        statusCode: 200,
        body: { preview },
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/rules/learn",
    scope: "write:transactions",
    summary: "Confirm 1-click learn-once rule creation or update without overwriting past transactions",
    tags: ["ledger", "rules"],
    bodySchema: LearnRuleBodySchema,
    responseSchema: LearnRuleResponseSchema,
    handler: async ({ body, tx }) => {
      const result = await learnRuleApi(tx!, body);
      return {
        statusCode: result.action === "created" ? 201 : 200,
        body: result,
      };
    },
  });
}
