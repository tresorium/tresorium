import {
  AttachProjectDocumentBodySchema,
  type CreateProjectBodyDto,
  CreateProjectBodySchema,
  type CreateProjectPartBodyDto,
  CreateProjectPartBodySchema,
  type ListProjectsQueryDto,
  ListProjectsQuerySchema,
  type ListProjectsResponseDto,
  ListProjectsResponseSchema,
  NoContentResponseSchema,
  type ProjectCategoryOverrunDto,
  type ProjectDocumentDto,
  ProjectDocumentIdParamsSchema,
  ProjectDocumentResponseSchema,
  type ProjectDto,
  ProjectIdParamsSchema,
  type ProjectLimitDto,
  type ProjectPartDto,
  ProjectPartIdParamsSchema,
  ProjectPartResponseSchema,
  ProjectResponseSchema,
  ProjectStatusQuerySchema,
  type ProjectStatusResponseDto,
  ProjectStatusResponseSchema,
  type ProjectTopExpenseDto,
  TypicalSpendQuerySchema,
  type TypicalSpendResponseDto,
  TypicalSpendResponseSchema,
  type UpdateProjectBodyDto,
  UpdateProjectBodySchema,
  type UpdateProjectPartBodyDto,
  UpdateProjectPartBodySchema,
} from "@tresorium/contracts";
import {
  allocateLargestRemainder,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  type CalculationReport,
  type CalculationReportSource,
  ConflictError,
  computeProjectStatus,
  convertMoney,
  type Ctx,
  type Day,
  type Id,
  isUuid,
  type MoneyTx,
  NotFoundError,
  normalizeCurrency,
  type Period,
  PROJECT_STATUS_CALC_VERSION,
  type ProjectLifecycleStatus,
  type ProjectPartCalculationInput,
  type ProjectPartKind,
  type ProjectStatus,
  type Quote,
  reducePositiveRatio,
  type Scope,
  type SupportedCurrency,
  typicalSpend as typicalSpendCore,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import {
  enqueueMarketGap,
  type FixOptions,
  fix,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone, resolveTargetScope } from "./accounts.js";
import {
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { registerV1Route } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export type { ProjectStatus };

export interface ProjectAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface RegisterProjectRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

interface WorkspaceMeta {
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
  readonly country: string;
}

interface ProjectDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly icon: string | null;
  readonly color: string | null;
  readonly starts_on: string | null;
  readonly ends_on: string | null;
  readonly currency: string;
  readonly budget_minor: string;
  readonly status: ProjectLifecycleStatus;
  readonly asset_id: string | null;
  readonly exclude_typical: boolean;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface ProjectLimitDbRow {
  readonly id: string;
  readonly project_id: string;
  readonly category_id: string;
  readonly category_name: string;
  readonly limit_minor: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface ProjectPartDbRow {
  readonly id: string;
  readonly project_id: string;
  readonly part_kind: ProjectPartKind;
  readonly transaction_id: string | null;
  readonly split_id: string | null;
  readonly category_id: string | null;
  readonly category_name: string | null;
  readonly label: string | null;
  readonly occurred_on: string;
  readonly original_minor: string;
  readonly original_currency: string;
  readonly project_minor: string | null;
  readonly base_minor: string | null;
  readonly base_currency: string | null;
  readonly project_fx_n: string | null;
  readonly project_fx_d: string | null;
  readonly project_fx_source: string | null;
  readonly project_fx_as_of: string | null;
  readonly base_fx_n: string | null;
  readonly base_fx_d: string | null;
  readonly base_fx_source: string | null;
  readonly base_fx_as_of: string | null;
  readonly scenario_fx_n: string | null;
  readonly scenario_fx_d: string | null;
  readonly scenario_fx_source: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface ProjectDocumentDbRow {
  readonly id: string;
  readonly project_id: string;
  readonly document_id: string;
  readonly original_filename: string | null;
  readonly doc_type: string;
  readonly created_at: Date | string;
  readonly revision: string;
}

export interface ResolvedProjectFxLeg {
  readonly from: SupportedCurrency;
  readonly to: SupportedCurrency;
  readonly n: bigint;
  readonly d: bigint;
  readonly source: string;
  readonly asOf: Day;
}

export interface PreparedProjectPartFx {
  readonly kind: "actual" | "planned";
  readonly projectFound: boolean;
  readonly txFound?: boolean;
  readonly originalCurrency?: SupportedCurrency;
  readonly projectCurrency?: SupportedCurrency;
  readonly baseCurrency?: SupportedCurrency;
  readonly bookedOn?: Day;
  readonly projectFx?: ResolvedProjectFxLeg;
  readonly baseFx?: ResolvedProjectFxLeg;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return assertIsoDay(value.toISOString().slice(0, 10));
  }
  return assertIsoDay(String(value).slice(0, 10));
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  const rawUa = request.headers["user-agent"];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(ua),
  };
}

function scheduleProjectAudit(
  tx: Tx,
  options: ProjectAuditOptions,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  registerAfterCommit(tx, async () => {
    try {
      await audit(
        {
          actor: params.actor,
          action: params.action,
          result: params.result,
          ip: sanitizeAuditIp(options.auditIp),
          userAgent: sanitizeAuditUserAgent(options.auditUserAgent),
          at: new Date().toISOString(),
          scope: params.scope ?? null,
        },
        options.auditDb ? { db: options.auditDb } : {},
      );
    } catch {
      // Post-commit audit logging must never break committed mutations
    }
  });
}

async function getWorkspaceMeta(tx: Tx): Promise<WorkspaceMeta> {
  const res = await tx.client.query<{
    base_currency: string;
    timezone: string;
    country: string;
  }>(
    `SELECT base_currency, timezone, country
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  return {
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: row.timezone?.trim() || "UTC",
    country: row.country?.trim() || "PL",
  };
}

function mapProjectDto(row: ProjectDbRow): ProjectDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    icon: row.icon,
    color: row.color,
    startsOn: toIsoDayOrNull(row.starts_on),
    endsOn: toIsoDayOrNull(row.ends_on),
    currency: normalizeCurrency(row.currency),
    budgetMinor: BigInt(row.budget_minor).toString(10),
    status: row.status,
    assetId: row.asset_id,
    excludeTypical: Boolean(row.exclude_typical),
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapProjectLimitDto(row: ProjectLimitDbRow): ProjectLimitDto {
  return {
    id: row.id,
    projectId: row.project_id,
    categoryId: row.category_id,
    categoryName: row.category_name,
    limitMinor: BigInt(row.limit_minor).toString(10),
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapProjectPartDto(row: ProjectPartDbRow): ProjectPartDto {
  return {
    id: row.id,
    projectId: row.project_id,
    partKind: row.part_kind,
    transactionId: row.transaction_id,
    splitId: row.split_id,
    categoryId: row.category_id,
    categoryName: row.category_name,
    label: row.label,
    occurredOn: assertIsoDay(String(row.occurred_on).slice(0, 10)),
    originalMinor: BigInt(row.original_minor).toString(10),
    originalCurrency: normalizeCurrency(row.original_currency),
    projectMinor:
      row.project_minor !== null ? BigInt(row.project_minor).toString(10) : null,
    baseMinor:
      row.base_minor !== null ? BigInt(row.base_minor).toString(10) : null,
    baseCurrency:
      row.base_currency !== null ? normalizeCurrency(row.base_currency) : null,
    projectFxN: row.project_fx_n !== null ? BigInt(row.project_fx_n).toString(10) : null,
    projectFxD: row.project_fx_d !== null ? BigInt(row.project_fx_d).toString(10) : null,
    projectFxSource: row.project_fx_source,
    projectFxAsOf: toIsoDayOrNull(row.project_fx_as_of),
    baseFxN: row.base_fx_n !== null ? BigInt(row.base_fx_n).toString(10) : null,
    baseFxD: row.base_fx_d !== null ? BigInt(row.base_fx_d).toString(10) : null,
    baseFxSource: row.base_fx_source,
    baseFxAsOf: toIsoDayOrNull(row.base_fx_as_of),
    scenarioFxN:
      row.scenario_fx_n !== null ? BigInt(row.scenario_fx_n).toString(10) : null,
    scenarioFxD:
      row.scenario_fx_d !== null ? BigInt(row.scenario_fx_d).toString(10) : null,
    scenarioFxSource: row.scenario_fx_source,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapProjectDocumentDto(row: ProjectDocumentDbRow): ProjectDocumentDto {
  return {
    id: row.id,
    projectId: row.project_id,
    documentId: row.document_id,
    originalFilename: row.original_filename,
    docType: row.doc_type,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(10),
  };
}

async function assertSameScopeAssetExists(
  tx: Tx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  assetId: Id,
): Promise<void> {
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.properties
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [scope.workspaceId, scope.scopeId, assetId],
  );
  if (res.rows.length === 0) {
    throw new NotFoundError("Linked asset property not found in project scope", {
      code: "ASSET_NOT_FOUND",
    });
  }
}

async function assertSameScopeCategoriesExist(
  tx: Tx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  categoryIds: readonly Id[],
): Promise<void> {
  const unique = [...new Set(categoryIds)];
  if (unique.length === 0) return;
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.categories
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = ANY($3::uuid[])`,
    [scope.workspaceId, scope.scopeId, unique],
  );
  if (res.rows.length !== unique.length) {
    throw new NotFoundError("Category not found in project scope", {
      code: "CATEGORY_NOT_FOUND",
    });
  }
}

async function loadProjectRowById(
  tx: Tx,
  id: Id,
  options: { readonly forUpdate?: boolean } = {},
): Promise<ProjectDbRow> {
  if (!isUuid(id)) {
    throw new ValidationError("Invalid project id: expected UUID", {
      code: "INVALID_UUID",
    });
  }
  const res = await tx.client.query<ProjectDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       icon,
       color,
       starts_on::text AS starts_on,
       ends_on::text AS ends_on,
       currency,
       budget_minor::text AS budget_minor,
       status,
       asset_id,
       exclude_typical,
       created_at,
       updated_at,
       revision::text AS revision
     FROM public.projects
     WHERE id = $1::uuid
     ${options.forUpdate ? "FOR UPDATE" : ""}`,
    [id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Project not found in active scope", {
      code: "PROJECT_NOT_FOUND",
    });
  }
  return row;
}

// =============================================================================
// 1. CRUD Operations: List, Create, Update Projects
// =============================================================================

export async function listProjects(
  tx: Tx,
  query: ListProjectsQueryDto = {},
): Promise<ListProjectsResponseDto> {
  const view: View = parseViewParam(query.view, "all");
  const scopeIds = await visibleScopes(tx, view);
  const meta = await getWorkspaceMeta(tx);

  if (scopeIds.length === 0) {
    return { view, baseCurrency: meta.baseCurrency, projects: [] };
  }

  const includeArchived = query.includeArchived === "true";
  const params: unknown[] = [scopeIds];
  let whereExtra = "";
  if (query.status) {
    params.push(query.status);
    whereExtra += ` AND status = $${params.length}::text`;
  } else if (!includeArchived) {
    whereExtra += ` AND status <> 'archived'`;
  }

  const res = await tx.client.query<ProjectDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       icon,
       color,
       starts_on::text AS starts_on,
       ends_on::text AS ends_on,
       currency,
       budget_minor::text AS budget_minor,
       status,
       asset_id,
       exclude_typical,
       created_at,
       updated_at,
       revision::text AS revision
     FROM public.projects
     WHERE scope_id = ANY($1::uuid[])
       ${whereExtra}
     ORDER BY created_at DESC, id DESC`,
    params,
  );

  return {
    view,
    baseCurrency: meta.baseCurrency,
    projects: res.rows.map(mapProjectDto),
  };
}

export async function createProject(
  tx: Tx,
  ctx: Ctx,
  input: CreateProjectBodyDto,
  auditOptions: ProjectAuditOptions = {},
): Promise<ProjectDto> {
  assertNoCardSecretsInText(input.name, "name");
  const visibility: Visibility = input.visibility ?? "private";
  const scope = await resolveTargetScope(tx, ctx, visibility);
  const currency = normalizeCurrency(input.currency);
  const budgetMinor = assertPgBigInt(
    BigInt(input.budgetMinor),
    "project budgetMinor",
  );
  if (budgetMinor < 0n) {
    throw new ValidationError("Project budgetMinor cannot be negative", {
      code: "INVALID_PROJECT_BUDGET",
    });
  }

  const startsOn = input.startsOn ? assertIsoDay(input.startsOn) : null;
  const endsOn = input.endsOn ? assertIsoDay(input.endsOn) : null;
  if (startsOn && endsOn && endsOn < startsOn) {
    throw new ValidationError("endsOn must be on or after startsOn", {
      code: "INVALID_DATE_RANGE",
    });
  }

  if (input.assetId) {
    await assertSameScopeAssetExists(
      tx,
      { workspaceId: scope.workspace_id, scopeId: scope.scope_id },
      input.assetId,
    );
  }

  const limits = input.limits ?? [];
  if (limits.length > 0) {
    await assertSameScopeCategoriesExist(
      tx,
      { workspaceId: scope.workspace_id, scopeId: scope.scope_id },
      limits.map((l) => l.categoryId),
    );
  }

  const res = await tx.client.query<ProjectDbRow>(
    `INSERT INTO public.projects (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       icon,
       color,
       starts_on,
       ends_on,
       currency,
       budget_minor,
       status,
       asset_id,
       exclude_typical
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::text,
       $6::text,
       $7::text,
       $8::date,
       $9::date,
       $10::text,
       $11::bigint,
       $12::text,
       $13::uuid,
       $14::boolean
     )
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, icon, color, starts_on::text AS starts_on, ends_on::text AS ends_on,
       currency, budget_minor::text AS budget_minor, status, asset_id,
       exclude_typical, created_at, updated_at, revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      input.name.trim(),
      input.icon ? input.icon.trim() : null,
      input.color ? input.color.trim() : null,
      startsOn,
      endsOn,
      currency,
      budgetMinor.toString(10),
      input.status ?? "active",
      input.assetId ?? null,
      input.excludeTypical ?? false,
    ],
  );
  const created = res.rows[0]!;

  for (const lim of limits) {
    const limitMinor = assertPgBigInt(
      BigInt(lim.limitMinor),
      "project limitMinor",
    );
    await tx.client.query(
      `INSERT INTO public.project_limits (
         workspace_id, scope_id, owner_user_id, visibility,
         project_id, category_id, limit_minor
       )
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid, $7::bigint)`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        created.id,
        lim.categoryId,
        limitMinor.toString(10),
      ],
    );
  }

  scheduleProjectAudit(tx, auditOptions, {
    actor: ctx.user_id,
    action: "project.create",
    result: "success",
    scope,
  });

  return mapProjectDto(created);
}

export async function updateProject(
  tx: Tx,
  id: Id,
  input: UpdateProjectBodyDto,
  actorUserId: Id | null = null,
  auditOptions: ProjectAuditOptions = {},
): Promise<ProjectDto> {
  if (input.name !== undefined) {
    assertNoCardSecretsInText(input.name, "name");
  }
  const current = await loadProjectRowById(tx, id, { forUpdate: true });

  if (BigInt(current.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Project was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: current.revision,
      },
    });
  }

  const nextName =
    input.name !== undefined ? input.name.trim() : current.name;
  const nextIcon =
    input.icon !== undefined
      ? input.icon === null
        ? null
        : input.icon.trim()
      : current.icon;
  const nextColor =
    input.color !== undefined
      ? input.color === null
        ? null
        : input.color.trim()
      : current.color;
  const nextStartsOn =
    input.startsOn !== undefined
      ? input.startsOn === null
        ? null
        : assertIsoDay(input.startsOn)
      : toIsoDayOrNull(current.starts_on);
  const nextEndsOn =
    input.endsOn !== undefined
      ? input.endsOn === null
        ? null
        : assertIsoDay(input.endsOn)
      : toIsoDayOrNull(current.ends_on);

  if (nextStartsOn && nextEndsOn && nextEndsOn < nextStartsOn) {
    throw new ValidationError("endsOn must be on or after startsOn", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const nextBudgetMinor =
    input.budgetMinor !== undefined
      ? assertPgBigInt(BigInt(input.budgetMinor), "project budgetMinor")
      : BigInt(current.budget_minor);
  const nextStatus = input.status ?? current.status;
  const nextAssetId =
    input.assetId !== undefined ? input.assetId : current.asset_id;
  const nextExcludeTypical =
    input.excludeTypical !== undefined
      ? input.excludeTypical
      : current.exclude_typical;

  if (nextAssetId !== null && nextAssetId !== current.asset_id) {
    await assertSameScopeAssetExists(
      tx,
      { workspaceId: current.workspace_id, scopeId: current.scope_id },
      nextAssetId,
    );
  }

  if (input.limits !== undefined) {
    await assertSameScopeCategoriesExist(
      tx,
      { workspaceId: current.workspace_id, scopeId: current.scope_id },
      input.limits.map((l) => l.categoryId),
    );
  }

  const updatedRes = await tx.client.query<ProjectDbRow>(
    `UPDATE public.projects
     SET name = $4::text,
         icon = $5::text,
         color = $6::text,
         starts_on = $7::date,
         ends_on = $8::date,
         budget_minor = $9::bigint,
         status = $10::text,
         asset_id = $11::uuid,
         exclude_typical = $12::boolean,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       name, icon, color, starts_on::text AS starts_on, ends_on::text AS ends_on,
       currency, budget_minor::text AS budget_minor, status, asset_id,
       exclude_typical, created_at, updated_at, revision::text AS revision`,
    [
      current.workspace_id,
      current.scope_id,
      current.id,
      nextName,
      nextIcon,
      nextColor,
      nextStartsOn,
      nextEndsOn,
      nextBudgetMinor.toString(10),
      nextStatus,
      nextAssetId,
      nextExcludeTypical,
    ],
  );

  if (input.limits !== undefined) {
    await tx.client.query(
      `DELETE FROM public.project_limits
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND project_id = $3::uuid`,
      [current.workspace_id, current.scope_id, current.id],
    );
    for (const lim of input.limits) {
      const limitMinor = assertPgBigInt(
        BigInt(lim.limitMinor),
        "project limitMinor",
      );
      await tx.client.query(
        `INSERT INTO public.project_limits (
           workspace_id, scope_id, owner_user_id, visibility,
           project_id, category_id, limit_minor
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid, $7::bigint)`,
        [
          current.workspace_id,
          current.scope_id,
          current.owner_user_id,
          current.visibility,
          current.id,
          lim.categoryId,
          limitMinor.toString(10),
        ],
      );
    }
  }

  scheduleProjectAudit(tx, auditOptions, {
    actor: actorUserId,
    action: "project.update",
    result: "success",
    scope: {
      workspace_id: current.workspace_id,
      scope_id: current.scope_id,
      owner_user_id: current.owner_user_id,
      visibility: current.visibility,
    },
  });

  return mapProjectDto(updatedRes.rows[0]!);
}

// =============================================================================
// 2. Project Parts: External FX Preparation (Outside DB Write Locks!) & Locking
// =============================================================================

function validateSuppliedFxLeg(
  from: SupportedCurrency,
  to: SupportedCurrency,
  day: Day,
  input: {
    readonly rateN: string;
    readonly rateD: string;
    readonly source: string;
    readonly asOf?: Day;
  },
): ResolvedProjectFxLeg {
  const ratio = reducePositiveRatio(BigInt(input.rateN), BigInt(input.rateD));
  if (from === to && ratio.n !== ratio.d) {
    throw new ValidationError(
      `Identity currency conversion ${from}/${to} requires a 1:1 ratio`,
      { code: "INVALID_IDENTITY_RATIO" },
    );
  }
  return {
    from,
    to,
    n: ratio.n,
    d: ratio.d,
    source: input.source.trim(),
    asOf: input.asOf ? assertIsoDay(input.asOf) : day,
  };
}

/**
 * Resolves external FX rates for actual project parts strictly OUTSIDE any
 * write DB transaction or row lock (zero HTTP inside DB tx!).
 */
export async function prepareAddProjectPartFx(params: {
  readonly projectId: Id;
  readonly body: CreateProjectPartBodyDto;
  readonly fxOptions?: FixOptions;
  readonly withScope: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
}): Promise<PreparedProjectPartFx> {
  const isActual =
    params.body.partKind === "expense" || params.body.partKind === "refund";
  if (!isActual) {
    return { kind: "planned", projectFound: true };
  }

  const pre = await params.withScope(async (rtx) => {
    const meta = await getWorkspaceMeta(rtx);
    const projRes = await rtx.client.query<{
      id: string;
      workspace_id: string;
      scope_id: string;
      currency: string;
    }>(
      `SELECT id, workspace_id, scope_id, currency
       FROM public.projects
       WHERE id = $1::uuid
       LIMIT 1`,
      [params.projectId],
    );
    const proj = projRes.rows[0];
    if (!proj) {
      return { projectFound: false as const };
    }

    const txRes = await rtx.client.query<{
      id: string;
      currency: string;
      booked_on: string;
      base_currency: string | null;
      fx_snapshot_id: string | null;
      status: "posted" | "voided";
      voided_at: Date | string | null;
      posting_kind: "ordinary" | "balance_adjustment";
    }>(
      `SELECT
         id,
         currency,
         booked_on::text AS booked_on,
         base_currency,
         fx_snapshot_id,
         status,
         voided_at,
         posting_kind
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [proj.workspace_id, proj.scope_id, params.body.transactionId!],
    );
    const txRow = txRes.rows[0];
    if (!txRow) {
      return { projectFound: true as const, txFound: false as const };
    }
    if (
      txRow.status !== "posted" ||
      txRow.voided_at !== null ||
      txRow.posting_kind === "balance_adjustment"
    ) {
      return {
        projectFound: true as const,
        txFound: true as const,
        ineligible: true as const,
      };
    }

    const originalCurrency = normalizeCurrency(txRow.currency);
    const projectCurrency = normalizeCurrency(proj.currency);
    const bookedOn = assertIsoDay(String(txRow.booked_on).slice(0, 10));

    let txSnapshot: ResolvedProjectFxLeg | null = null;
    if (txRow.fx_snapshot_id) {
      const snapRes = await rtx.client.query<{
        from_currency: string;
        to_currency: string;
        rate_n: string;
        rate_d: string;
        source: string;
        effective_day: string;
      }>(
        `SELECT
           from_currency,
           to_currency,
           rate_n::text AS rate_n,
           rate_d::text AS rate_d,
           source,
           effective_day::text AS effective_day
         FROM public.fx_snapshots
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid
         LIMIT 1`,
        [proj.workspace_id, proj.scope_id, txRow.fx_snapshot_id],
      );
      const snap = snapRes.rows[0];
      if (
        snap &&
        normalizeCurrency(snap.from_currency) === originalCurrency &&
        normalizeCurrency(snap.to_currency) === meta.baseCurrency
      ) {
        const reduced = reducePositiveRatio(
          BigInt(snap.rate_n),
          BigInt(snap.rate_d),
        );
        txSnapshot = {
          from: originalCurrency,
          to: meta.baseCurrency,
          n: reduced.n,
          d: reduced.d,
          source: snap.source,
          asOf: assertIsoDay(String(snap.effective_day).slice(0, 10)),
        };
      }
    }

    return {
      projectFound: true as const,
      txFound: true as const,
      ineligible: false as const,
      originalCurrency,
      projectCurrency,
      baseCurrency: meta.baseCurrency,
      country: meta.country,
      bookedOn,
      txSnapshot,
    };
  });

  if (!pre.projectFound) {
    return { kind: "actual", projectFound: false };
  }
  if (!pre.txFound) {
    return { kind: "actual", projectFound: true, txFound: false };
  }
  if (pre.ineligible) {
    // Skip external FX calls for voided or balance_adjustment transactions;
    // addProjectPart will reject them cleanly under row lock with 409/422.
    return { kind: "actual", projectFound: true, txFound: true };
  }

  const shortScopedDb: MoneyTx = {
    query: (sql, queryParams) =>
      params.withScope((rtx) =>
        rtx.client.query(sql, queryParams as unknown[]),
      ),
  };
  const fxOptions: FixOptions = params.fxOptions ?? {};
  const durableGapRecorder: MarketGapRecorder = async (gap) => {
    await params.withScope((gtx) => enqueueMarketGap(gtx, gap));
  };

  const resolveLeg = async (
    from: SupportedCurrency,
    to: SupportedCurrency,
    supplied?: {
      readonly rateN: string;
      readonly rateD: string;
      readonly source: string;
      readonly asOf?: Day;
    },
    frozenFallback?: ResolvedProjectFxLeg | null,
  ): Promise<ResolvedProjectFxLeg> => {
    if (supplied) {
      return validateSuppliedFxLeg(from, to, pre.bookedOn, supplied);
    }
    if (from === to) {
      return {
        from,
        to,
        n: 1n,
        d: 1n,
        source: "identity",
        asOf: pre.bookedOn,
      };
    }
    if (frozenFallback) {
      return frozenFallback;
    }
    const quote = await fix(pre.bookedOn, from, to, "ledger", {
      country: pre.country,
      ...fxOptions,
      db: fxOptions.db ?? shortScopedDb,
      gapRecorder: fxOptions.gapRecorder ?? durableGapRecorder,
    });
    const reduced = reducePositiveRatio(quote.value.n, quote.value.d);
    return {
      from,
      to,
      n: reduced.n,
      d: reduced.d,
      source: quote.source,
      asOf: quote.effectiveDay,
    };
  };

  const sameProjectAndBase = pre.projectCurrency === pre.baseCurrency;
  const projectFrozenFallback = sameProjectAndBase ? pre.txSnapshot : null;

  const assertMatchesFrozenTxSnapshot = (
    legName: "projectFx" | "baseFx",
    supplied: {
      readonly rateN: string;
      readonly rateD: string;
      readonly source: string;
      readonly asOf?: Day;
    },
    to: SupportedCurrency,
    frozen: ResolvedProjectFxLeg,
  ): void => {
    const validated = validateSuppliedFxLeg(
      pre.originalCurrency,
      to,
      pre.bookedOn,
      supplied,
    );
    if (validated.n !== frozen.n || validated.d !== frozen.d) {
      throw new ValidationError(
        `Supplied ${legName} conflicts with the transaction's frozen FX snapshot`,
        {
          code: "FX_CONFLICTS_WITH_FROZEN_TRANSACTION",
          details: {
            leg: legName,
            frozenRateN: frozen.n.toString(10),
            frozenRateD: frozen.d.toString(10),
            suppliedRateN: validated.n.toString(10),
            suppliedRateD: validated.d.toString(10),
          },
        },
      );
    }
  };

  let projectFx: ResolvedProjectFxLeg;
  let baseFx: ResolvedProjectFxLeg;
  if (sameProjectAndBase && pre.txSnapshot) {
    if (params.body.projectFx) {
      assertMatchesFrozenTxSnapshot(
        "projectFx",
        params.body.projectFx,
        pre.projectCurrency,
        pre.txSnapshot,
      );
    }
    if (params.body.baseFx) {
      assertMatchesFrozenTxSnapshot(
        "baseFx",
        params.body.baseFx,
        pre.baseCurrency,
        pre.txSnapshot,
      );
    }
    projectFx = pre.txSnapshot;
    baseFx = pre.txSnapshot;
  } else if (sameProjectAndBase && !params.body.projectFx && !params.body.baseFx) {
    const sharedLeg = await resolveLeg(
      pre.originalCurrency,
      pre.baseCurrency,
      undefined,
      pre.txSnapshot,
    );
    projectFx = sharedLeg;
    baseFx = sharedLeg;
  } else {
    if (pre.txSnapshot && params.body.baseFx) {
      assertMatchesFrozenTxSnapshot(
        "baseFx",
        params.body.baseFx,
        pre.baseCurrency,
        pre.txSnapshot,
      );
    }
    projectFx = await resolveLeg(
      pre.originalCurrency,
      pre.projectCurrency,
      params.body.projectFx,
      projectFrozenFallback,
    );
    baseFx = pre.txSnapshot
      ? pre.txSnapshot
      : await resolveLeg(
          pre.originalCurrency,
          pre.baseCurrency,
          params.body.baseFx,
          null,
        );
  }

  return {
    kind: "actual",
    projectFound: true,
    txFound: true,
    originalCurrency: pre.originalCurrency,
    projectCurrency: pre.projectCurrency,
    baseCurrency: pre.baseCurrency,
    bookedOn: pre.bookedOn,
    projectFx,
    baseFx,
  };
}

export async function addProjectPart(
  tx: Tx,
  projectId: Id,
  input: CreateProjectPartBodyDto,
  prepared: PreparedProjectPartFx,
  actorUserId: Id | null = null,
  auditOptions: ProjectAuditOptions = {},
): Promise<ProjectPartDto> {
  if (input.label) {
    assertNoCardSecretsInText(input.label, "label");
  }

  // Deterministic lock order step 1: lock project FOR UPDATE
  const project = await loadProjectRowById(tx, projectId, { forUpdate: true });
  const projectCurrency = normalizeCurrency(project.currency);
  const requestedMinor = assertPgBigInt(BigInt(input.minor), "part minor");
  if (requestedMinor <= 0n) {
    throw new ValidationError("Project part minor must be strictly positive", {
      code: "INVALID_PROJECT_PART_AMOUNT",
    });
  }

  const isActual = input.partKind === "expense" || input.partKind === "refund";

  if (!isActual) {
    const origCcy = normalizeCurrency(input.currency!);
    const occurredOn = assertIsoDay(input.occurredOn!);
    const label = input.label!.trim();
    if (input.categoryId) {
      await assertSameScopeCategoriesExist(
        tx,
        { workspaceId: project.workspace_id, scopeId: project.scope_id },
        [input.categoryId],
      );
    }

    let scenarioFxN: string | null = null;
    let scenarioFxD: string | null = null;
    let scenarioFxSource: string | null = null;
    let projectMinor: bigint | null = null;

    if (input.scenarioFx) {
      const reduced = reducePositiveRatio(
        BigInt(input.scenarioFx.rateN),
        BigInt(input.scenarioFx.rateD),
      );
      if (origCcy === projectCurrency && reduced.n !== reduced.d) {
        throw new ValidationError(
          `Identity scenario FX ${origCcy}/${projectCurrency} requires a 1:1 ratio`,
          { code: "INVALID_IDENTITY_RATIO" },
        );
      }
      scenarioFxN = reduced.n.toString(10);
      scenarioFxD = reduced.d.toString(10);
      scenarioFxSource = input.scenarioFx.source.trim();
      const converted = convertMoney(
        { minor: requestedMinor, currency: origCcy },
        {
          instrument: `${origCcy}/${projectCurrency}`,
          currency: projectCurrency,
          value: reduced,
          at: `${occurredOn}T00:00:00.000Z`,
          source: scenarioFxSource,
          basis: "fixing",
        },
      );
      if (converted.minor <= 0n) {
        throw new ValidationError(
          "Scenario FX conversion rounded to zero minor units",
          { code: "CONVERTED_AMOUNT_ZERO" },
        );
      }
      projectMinor = converted.minor;
    } else if (origCcy === projectCurrency) {
      projectMinor = requestedMinor;
    }

    const insertRes = await tx.client.query<{ id: string }>(
      `INSERT INTO public.project_parts (
         workspace_id, scope_id, owner_user_id, visibility,
         project_id, part_kind, transaction_id, split_id, category_id,
         label, occurred_on, original_minor, original_currency,
         project_minor, scenario_fx_n, scenario_fx_d, scenario_fx_source
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text,
         $5::uuid, $6::text, NULL, NULL, $7::uuid,
         $8::text, $9::date, $10::bigint, $11::text,
         $12::bigint, $13::numeric, $14::numeric, $15::text
       )
       RETURNING id`,
      [
        project.workspace_id,
        project.scope_id,
        project.owner_user_id,
        project.visibility,
        project.id,
        input.partKind,
        input.categoryId ?? null,
        label,
        occurredOn,
        requestedMinor.toString(10),
        origCcy,
        projectMinor !== null ? projectMinor.toString(10) : null,
        scenarioFxN,
        scenarioFxD,
        scenarioFxSource,
      ],
    );

    scheduleProjectAudit(tx, auditOptions, {
      actor: actorUserId,
      action: "project.part_add",
      result: "success",
      scope: {
        workspace_id: project.workspace_id,
        scope_id: project.scope_id,
        owner_user_id: project.owner_user_id,
        visibility: project.visibility,
      },
    });

    return loadProjectPartDtoById(tx, insertRes.rows[0]!.id);
  }

  // Deterministic lock order step 2: lock transaction FOR UPDATE in same (workspace_id, scope_id)
  const txId = input.transactionId!;
  const txRes = await tx.client.query<{
    id: string;
    booked_on: string;
    amount_minor: string;
    currency: string;
    category_id: string | null;
    payee: string;
    title: string;
    status: "posted" | "voided";
    voided_at: Date | string | null;
    posting_kind: "ordinary" | "balance_adjustment";
  }>(
    `SELECT
       id,
       booked_on::text AS booked_on,
       amount_minor::text AS amount_minor,
       currency,
       category_id,
       payee,
       title,
       status,
       voided_at,
       posting_kind
     FROM public.transactions
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     FOR UPDATE`,
    [project.workspace_id, project.scope_id, txId],
  );
  const txRow = txRes.rows[0];
  if (!txRow) {
    throw new NotFoundError("Transaction not found in project scope", {
      code: "TRANSACTION_NOT_FOUND",
    });
  }

  if (txRow.status !== "posted" || txRow.voided_at !== null) {
    throw new ConflictError(
      "Cannot allocate a voided or non-posted transaction to a project",
      { code: "TRANSACTION_VOIDED" },
    );
  }
  if (txRow.posting_kind === "balance_adjustment") {
    throw new ValidationError(
      "Balance adjustment transactions cannot be allocated to a project",
      { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
    );
  }

  const txCurrency = normalizeCurrency(txRow.currency);
  const txBookedOn = assertIsoDay(String(txRow.booked_on).slice(0, 10));
  const txAmountMinor = assertPgBigInt(
    BigInt(txRow.amount_minor),
    "tx amount_minor",
  );

  // Re-verify prepared FX matches locked transaction & workspace state
  const meta = await getWorkspaceMeta(tx);
  if (
    !prepared.projectFx ||
    !prepared.baseFx ||
    prepared.originalCurrency !== txCurrency ||
    prepared.projectCurrency !== projectCurrency ||
    prepared.baseCurrency !== meta.baseCurrency ||
    prepared.bookedOn !== txBookedOn
  ) {
    throw new ConflictError(
      "Transaction currency or booking date changed concurrently while preparing FX",
      { code: "CONCURRENT_TRANSACTION_CHANGE" },
    );
  }

  // Verify split if provided
  let splitRow: {
    id: string;
    transaction_id: string;
    amount_minor: string;
    category_id: string;
  } | null = null;

  if (input.splitId) {
    const spRes = await tx.client.query<{
      id: string;
      transaction_id: string;
      amount_minor: string;
      category_id: string;
    }>(
      `SELECT id, transaction_id, amount_minor::text AS amount_minor, category_id
       FROM public.splits
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [project.workspace_id, project.scope_id, input.splitId],
    );
    splitRow = spRes.rows[0] ?? null;
    if (!splitRow) {
      throw new NotFoundError("Split not found in project scope", {
        code: "SPLIT_NOT_FOUND",
      });
    }
    if (splitRow.transaction_id !== txRow.id) {
      throw new ValidationError(
        "Split does not belong to the specified transaction",
        { code: "SPLIT_TRANSACTION_MISMATCH" },
      );
    }
  }

  // Sign compatibility check
  const sourceSignedAmount = splitRow
    ? assertPgBigInt(BigInt(splitRow.amount_minor), "split amount_minor")
    : txAmountMinor;
  if (
    (input.partKind === "expense" && sourceSignedAmount >= 0n) ||
    (input.partKind === "refund" && sourceSignedAmount <= 0n)
  ) {
    throw new ValidationError(
      `Part kind "${input.partKind}" is incompatible with source amount sign`,
      { code: "PROJECT_PART_SIGN_MISMATCH" },
    );
  }

  // Anti-over-allocation check across ALL projects under transaction FOR UPDATE lock
  const existingAllocRes = await tx.client.query<{
    split_id: string | null;
    part_kind: ProjectPartKind;
    original_minor: string;
  }>(
    `SELECT split_id, part_kind, original_minor::text AS original_minor
     FROM public.project_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND transaction_id = $3::uuid`,
    [project.workspace_id, project.scope_id, txRow.id],
  );

  let allocatedSplit = 0n;
  let allocatedWholeTxSameKind = 0n;
  let allocatedAllSameKind = 0n;
  for (const row of existingAllocRes.rows) {
    const amt = BigInt(row.original_minor);
    if (row.split_id === null && row.part_kind === input.partKind) {
      allocatedWholeTxSameKind += amt;
    }
    if (splitRow && row.split_id === splitRow.id) {
      allocatedSplit += amt;
    }
    if (row.part_kind === input.partKind) {
      allocatedAllSameKind += amt;
    }
  }

  const absTx = txAmountMinor < 0n ? -txAmountMinor : txAmountMinor;
  if (splitRow) {
    const absSplit =
      sourceSignedAmount < 0n ? -sourceSignedAmount : sourceSignedAmount;
    if (allocatedSplit + requestedMinor > absSplit) {
      throw new ConflictError(
        "Allocated project parts would exceed the source split amount",
        {
          code: "PROJECT_OVER_ALLOCATION",
          details: {
            transactionId: txRow.id,
            splitId: splitRow.id,
            sourceMinor: absSplit.toString(10),
            alreadyAllocatedMinor: allocatedSplit.toString(10),
            requestedMinor: requestedMinor.toString(10),
          },
        },
      );
    }
    if (allocatedWholeTxSameKind > 0n && allocatedAllSameKind + requestedMinor > absTx) {
      throw new ConflictError(
        "Combined whole-transaction and split allocations would exceed transaction amount",
        {
          code: "PROJECT_OVER_ALLOCATION",
          details: {
            transactionId: txRow.id,
            sourceMinor: absTx.toString(10),
            alreadyAllocatedMinor: allocatedAllSameKind.toString(10),
            requestedMinor: requestedMinor.toString(10),
          },
        },
      );
    }
  } else if (allocatedAllSameKind + requestedMinor > absTx) {
    throw new ConflictError(
      "Allocated project parts would exceed the source transaction amount",
      {
        code: "PROJECT_OVER_ALLOCATION",
        details: {
          transactionId: txRow.id,
          sourceMinor: absTx.toString(10),
          alreadyAllocatedMinor: allocatedAllSameKind.toString(10),
          requestedMinor: requestedMinor.toString(10),
        },
      },
    );
  }

  // Exact 3-currency conversion via convertMoney (zero floats!)
  const projectConverted = convertMoney(
    { minor: requestedMinor, currency: txCurrency },
    {
      instrument: `${txCurrency}/${projectCurrency}`,
      currency: projectCurrency,
      value: { n: prepared.projectFx.n, d: prepared.projectFx.d },
      at: `${prepared.projectFx.asOf}T00:00:00.000Z`,
      source: prepared.projectFx.source,
      basis: "fixing",
    },
  );
  const baseConverted = convertMoney(
    { minor: requestedMinor, currency: txCurrency },
    {
      instrument: `${txCurrency}/${meta.baseCurrency}`,
      currency: meta.baseCurrency,
      value: { n: prepared.baseFx.n, d: prepared.baseFx.d },
      at: `${prepared.baseFx.asOf}T00:00:00.000Z`,
      source: prepared.baseFx.source,
      basis: "fixing",
    },
  );

  if (projectConverted.minor <= 0n || baseConverted.minor <= 0n) {
    throw new ValidationError(
      "Converted project or base currency amount rounded to zero minor units",
      { code: "CONVERTED_AMOUNT_ZERO" },
    );
  }

  const effectiveCategoryId =
    input.categoryId !== undefined
      ? input.categoryId
      : (splitRow?.category_id ?? txRow.category_id ?? null);
  if (effectiveCategoryId) {
    await assertSameScopeCategoriesExist(
      tx,
      { workspaceId: project.workspace_id, scopeId: project.scope_id },
      [effectiveCategoryId],
    );
  }

  const fallbackLabel =
    [txRow.payee?.trim(), txRow.title?.trim()]
      .filter((s): s is string => Boolean(s && s.length > 0))
      .join(" — ")
      .slice(0, 200) || null;
  const effectiveLabel =
    input.label !== undefined
      ? input.label === null
        ? null
        : input.label.trim()
      : fallbackLabel;

  const insertRes = await tx.client.query<{ id: string }>(
    `INSERT INTO public.project_parts (
       workspace_id, scope_id, owner_user_id, visibility,
       project_id, part_kind, transaction_id, split_id, category_id,
       label, occurred_on, original_minor, original_currency,
       project_minor, base_minor, base_currency,
       project_fx_n, project_fx_d, project_fx_source, project_fx_as_of,
       base_fx_n, base_fx_d, base_fx_source, base_fx_as_of
     )
     VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text,
       $5::uuid, $6::text, $7::uuid, $8::uuid, $9::uuid,
       $10::text, $11::date, $12::bigint, $13::text,
       $14::bigint, $15::bigint, $16::text,
       $17::numeric, $18::numeric, $19::text, $20::date,
       $21::numeric, $22::numeric, $23::text, $24::date
     )
     RETURNING id`,
    [
      project.workspace_id,
      project.scope_id,
      project.owner_user_id,
      project.visibility,
      project.id,
      input.partKind,
      txRow.id,
      splitRow?.id ?? null,
      effectiveCategoryId,
      effectiveLabel,
      txBookedOn,
      requestedMinor.toString(10),
      txCurrency,
      projectConverted.minor.toString(10),
      baseConverted.minor.toString(10),
      meta.baseCurrency,
      prepared.projectFx.n.toString(10),
      prepared.projectFx.d.toString(10),
      prepared.projectFx.source,
      prepared.projectFx.asOf,
      prepared.baseFx.n.toString(10),
      prepared.baseFx.d.toString(10),
      prepared.baseFx.source,
      prepared.baseFx.asOf,
    ],
  );

  scheduleProjectAudit(tx, auditOptions, {
    actor: actorUserId,
    action: "project.part_add",
    result: "success",
    scope: {
      workspace_id: project.workspace_id,
      scope_id: project.scope_id,
      owner_user_id: project.owner_user_id,
      visibility: project.visibility,
    },
  });

  return loadProjectPartDtoById(tx, insertRes.rows[0]!.id);
}

async function loadProjectPartDtoById(tx: Tx, partId: Id): Promise<ProjectPartDto> {
  const res = await tx.client.query<ProjectPartDbRow>(
    `SELECT
       pp.id,
       pp.project_id,
       pp.part_kind,
       pp.transaction_id,
       pp.split_id,
       pp.category_id,
       c.name AS category_name,
       pp.label,
       pp.occurred_on::text AS occurred_on,
       pp.original_minor::text AS original_minor,
       pp.original_currency,
       pp.project_minor::text AS project_minor,
       pp.base_minor::text AS base_minor,
       pp.base_currency,
       pp.project_fx_n::text AS project_fx_n,
       pp.project_fx_d::text AS project_fx_d,
       pp.project_fx_source,
       pp.project_fx_as_of::text AS project_fx_as_of,
       pp.base_fx_n::text AS base_fx_n,
       pp.base_fx_d::text AS base_fx_d,
       pp.base_fx_source,
       pp.base_fx_as_of::text AS base_fx_as_of,
       pp.scenario_fx_n::text AS scenario_fx_n,
       pp.scenario_fx_d::text AS scenario_fx_d,
       pp.scenario_fx_source,
       pp.created_at,
       pp.updated_at,
       pp.revision::text AS revision
     FROM public.project_parts AS pp
     LEFT JOIN public.categories AS c
       ON c.workspace_id = pp.workspace_id
      AND c.scope_id = pp.scope_id
      AND c.id = pp.category_id
     WHERE pp.id = $1::uuid
     LIMIT 1`,
    [partId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Project part not found in active scope", {
      code: "PROJECT_PART_NOT_FOUND",
    });
  }
  return mapProjectPartDto(row);
}

export async function updateProjectPart(
  tx: Tx,
  projectId: Id,
  partId: Id,
  input: UpdateProjectPartBodyDto,
  actorUserId: Id | null = null,
  auditOptions: ProjectAuditOptions = {},
): Promise<ProjectPartDto> {
  if (input.label !== undefined) {
    assertNoCardSecretsInText(input.label, "label");
  }
  const project = await loadProjectRowById(tx, projectId, { forUpdate: true });
  const projectCurrency = normalizeCurrency(project.currency);

  const partRes = await tx.client.query<ProjectPartDbRow>(
    `SELECT
       pp.id,
       pp.project_id,
       pp.part_kind,
       pp.transaction_id,
       pp.split_id,
       pp.category_id,
       NULL::text AS category_name,
       pp.label,
       pp.occurred_on::text AS occurred_on,
       pp.original_minor::text AS original_minor,
       pp.original_currency,
       pp.project_minor::text AS project_minor,
       pp.base_minor::text AS base_minor,
       pp.base_currency,
       pp.project_fx_n::text AS project_fx_n,
       pp.project_fx_d::text AS project_fx_d,
       pp.project_fx_source,
       pp.project_fx_as_of::text AS project_fx_as_of,
       pp.base_fx_n::text AS base_fx_n,
       pp.base_fx_d::text AS base_fx_d,
       pp.base_fx_source,
       pp.base_fx_as_of::text AS base_fx_as_of,
       pp.scenario_fx_n::text AS scenario_fx_n,
       pp.scenario_fx_d::text AS scenario_fx_d,
       pp.scenario_fx_source,
       pp.created_at,
       pp.updated_at,
       pp.revision::text AS revision
     FROM public.project_parts AS pp
     WHERE pp.workspace_id = $1::uuid
       AND pp.scope_id = $2::uuid
       AND pp.project_id = $3::uuid
       AND pp.id = $4::uuid
     FOR UPDATE`,
    [project.workspace_id, project.scope_id, project.id, partId],
  );
  const current = partRes.rows[0];
  if (!current) {
    throw new NotFoundError("Project part not found in project", {
      code: "PROJECT_PART_NOT_FOUND",
    });
  }

  if (BigInt(current.revision) !== BigInt(input.revision)) {
    throw new ConflictError("Project part was modified concurrently", {
      code: "REVISION_CONFLICT",
      details: {
        expectedRevision: input.revision,
        currentRevision: current.revision,
      },
    });
  }

  if (current.part_kind === "expense" || current.part_kind === "refund") {
    throw new ValidationError(
      "Historical ledger project allocations are immutable; unlink and re-allocate instead",
      { code: "HISTORICAL_PROJECT_PART_IMMUTABLE" },
    );
  }

  const nextLabel =
    input.label !== undefined ? input.label.trim() : (current.label ?? "");
  const nextOccurredOn =
    input.occurredOn !== undefined
      ? assertIsoDay(input.occurredOn)
      : assertIsoDay(String(current.occurred_on).slice(0, 10));
  const nextMinor =
    input.minor !== undefined
      ? assertPgBigInt(BigInt(input.minor), "part minor")
      : BigInt(current.original_minor);
  const currentCurrency = normalizeCurrency(current.original_currency);
  const nextCurrency =
    input.currency !== undefined
      ? normalizeCurrency(input.currency)
      : currentCurrency;
  const currencyChanged =
    input.currency !== undefined && nextCurrency !== currentCurrency;
  const nextCategoryId =
    input.categoryId !== undefined ? input.categoryId : current.category_id;

  if (nextCategoryId) {
    await assertSameScopeCategoriesExist(
      tx,
      { workspaceId: project.workspace_id, scopeId: project.scope_id },
      [nextCategoryId],
    );
  }

  let nextScenarioN: string | null = current.scenario_fx_n;
  let nextScenarioD: string | null = current.scenario_fx_d;
  let nextScenarioSource: string | null = current.scenario_fx_source;

  if (input.scenarioFx !== undefined) {
    if (input.scenarioFx === null) {
      nextScenarioN = null;
      nextScenarioD = null;
      nextScenarioSource = null;
    } else {
      const reduced = reducePositiveRatio(
        BigInt(input.scenarioFx.rateN),
        BigInt(input.scenarioFx.rateD),
      );
      nextScenarioN = reduced.n.toString(10);
      nextScenarioD = reduced.d.toString(10);
      nextScenarioSource = input.scenarioFx.source.trim();
    }
  } else if (currencyChanged) {
    // Currency changed without supplying a new scenario FX rate:
    // drop the previous currency's scenario rate so it is never silently misapplied.
    nextScenarioN = null;
    nextScenarioD = null;
    nextScenarioSource = null;
  }

  if (
    nextScenarioN !== null &&
    nextScenarioD !== null &&
    nextCurrency === projectCurrency &&
    BigInt(nextScenarioN) !== BigInt(nextScenarioD)
  ) {
    throw new ValidationError(
      `Identity scenario FX ${nextCurrency}/${projectCurrency} requires a 1:1 ratio`,
      { code: "INVALID_IDENTITY_RATIO" },
    );
  }

  let nextProjectMinor: bigint | null = null;
  if (nextScenarioN !== null && nextScenarioD !== null && nextScenarioSource !== null) {
    const converted = convertMoney(
      { minor: nextMinor, currency: nextCurrency },
      {
        instrument: `${nextCurrency}/${projectCurrency}`,
        currency: projectCurrency,
        value: { n: BigInt(nextScenarioN), d: BigInt(nextScenarioD) },
        at: `${nextOccurredOn}T00:00:00.000Z`,
        source: nextScenarioSource,
        basis: "fixing",
      },
    );
    if (converted.minor <= 0n) {
      throw new ValidationError(
        "Scenario FX conversion rounded to zero minor units",
        { code: "CONVERTED_AMOUNT_ZERO" },
      );
    }
    nextProjectMinor = converted.minor;
  } else if (nextCurrency === projectCurrency) {
    nextProjectMinor = nextMinor;
  }

  await tx.client.query(
    `UPDATE public.project_parts
     SET label = $4::text,
         occurred_on = $5::date,
         original_minor = $6::bigint,
         original_currency = $7::text,
         category_id = $8::uuid,
         project_minor = $9::bigint,
         scenario_fx_n = $10::numeric,
         scenario_fx_d = $11::numeric,
         scenario_fx_source = $12::text,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [
      project.workspace_id,
      project.scope_id,
      current.id,
      nextLabel,
      nextOccurredOn,
      nextMinor.toString(10),
      nextCurrency,
      nextCategoryId,
      nextProjectMinor !== null ? nextProjectMinor.toString(10) : null,
      nextScenarioN,
      nextScenarioD,
      nextScenarioSource,
    ],
  );

  scheduleProjectAudit(tx, auditOptions, {
    actor: actorUserId,
    action: "project.part_update",
    result: "success",
    scope: {
      workspace_id: project.workspace_id,
      scope_id: project.scope_id,
      owner_user_id: project.owner_user_id,
      visibility: project.visibility,
    },
  });

  return loadProjectPartDtoById(tx, current.id);
}

export async function deleteProjectPart(
  tx: Tx,
  projectId: Id,
  partId: Id,
  actorUserId: Id | null = null,
  auditOptions: ProjectAuditOptions = {},
): Promise<void> {
  const project = await loadProjectRowById(tx, projectId, { forUpdate: true });
  const delRes = await tx.client.query<{ id: string }>(
    `DELETE FROM public.project_parts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND project_id = $3::uuid
       AND id = $4::uuid
     RETURNING id`,
    [project.workspace_id, project.scope_id, project.id, partId],
  );
  if (delRes.rows.length === 0) {
    throw new NotFoundError("Project part not found in project", {
      code: "PROJECT_PART_NOT_FOUND",
    });
  }

  scheduleProjectAudit(tx, auditOptions, {
    actor: actorUserId,
    action: "project.part_delete",
    result: "success",
    scope: {
      workspace_id: project.workspace_id,
      scope_id: project.scope_id,
      owner_user_id: project.owner_user_id,
      visibility: project.visibility,
    },
  });
}

// =============================================================================
// 3. Project Documents (Same-Scope Attachment Links)
// =============================================================================

export async function attachProjectDocument(
  tx: Tx,
  projectId: Id,
  documentId: Id,
  actorUserId: Id | null = null,
  auditOptions: ProjectAuditOptions = {},
): Promise<ProjectDocumentDto> {
  const project = await loadProjectRowById(tx, projectId, { forUpdate: true });
  const docRes = await tx.client.query<{
    id: string;
    original_filename: string | null;
    doc_type: string;
  }>(
    `SELECT id, original_filename, doc_type
     FROM public.documents
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
       AND status = 'ready'
       AND deleted_at IS NULL
     LIMIT 1`,
    [project.workspace_id, project.scope_id, documentId],
  );
  const doc = docRes.rows[0];
  if (!doc) {
    throw new NotFoundError("Document not found in project scope", {
      code: "DOCUMENT_NOT_FOUND",
    });
  }

  const insRes = await tx.client.query<{
    id: string;
    project_id: string;
    document_id: string;
    created_at: Date | string;
    revision: string;
  }>(
    `INSERT INTO public.project_documents (
       workspace_id, scope_id, owner_user_id, visibility,
       project_id, document_id
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::uuid)
     RETURNING id, project_id, document_id, created_at, revision::text AS revision`,
    [
      project.workspace_id,
      project.scope_id,
      project.owner_user_id,
      project.visibility,
      project.id,
      doc.id,
    ],
  );

  scheduleProjectAudit(tx, auditOptions, {
    actor: actorUserId,
    action: "project.document_attach",
    result: "success",
    scope: {
      workspace_id: project.workspace_id,
      scope_id: project.scope_id,
      owner_user_id: project.owner_user_id,
      visibility: project.visibility,
    },
  });

  const row = insRes.rows[0]!;
  return {
    id: row.id,
    projectId: row.project_id,
    documentId: row.document_id,
    originalFilename: doc.original_filename,
    docType: doc.doc_type,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(10),
  };
}

export async function detachProjectDocument(
  tx: Tx,
  projectId: Id,
  documentId: Id,
  actorUserId: Id | null = null,
  auditOptions: ProjectAuditOptions = {},
): Promise<void> {
  const project = await loadProjectRowById(tx, projectId, { forUpdate: true });
  const delRes = await tx.client.query<{ id: string }>(
    `DELETE FROM public.project_documents
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND project_id = $3::uuid
       AND document_id = $4::uuid
     RETURNING id`,
    [project.workspace_id, project.scope_id, project.id, documentId],
  );
  if (delRes.rows.length === 0) {
    throw new NotFoundError("Project document link not found", {
      code: "DOCUMENT_NOT_FOUND",
    });
  }

  scheduleProjectAudit(tx, auditOptions, {
    actor: actorUserId,
    action: "project.document_detach",
    result: "success",
    scope: {
      workspace_id: project.workspace_id,
      scope_id: project.scope_id,
      owner_user_id: project.owner_user_id,
      visibility: project.visibility,
    },
  });
}

// =============================================================================
// 4. Status & Typical Spend Calculations (Produced Contracts!)
// =============================================================================

async function loadCachedQuotesToProjectCurrency(
  tx: Tx,
  scopeId: Id,
  targetCurrency: SupportedCurrency,
  foreignCurrencies: readonly SupportedCurrency[],
  asOf: Day,
): Promise<Map<SupportedCurrency, Quote>> {
  const quotes = new Map<SupportedCurrency, Quote>();
  if (foreignCurrencies.length === 0) return quotes;

  const instruments: string[] = [];
  for (const ccy of foreignCurrencies) {
    instruments.push(`${ccy}/${targetCurrency}`, ccy);
  }

  const mqRes = await tx.client.query<{
    from_currency: string;
    effective_day: string;
    value_n: string;
    value_d: string;
    source: string;
  }>(
    `SELECT DISTINCT ON (from_currency)
       from_currency,
       effective_day::text AS effective_day,
       value_n::text AS value_n,
       value_d::text AS value_d,
       source
     FROM (
       SELECT
         CASE
           WHEN position('/' in instrument) > 0
           THEN split_part(upper(instrument), '/', 1)
           ELSE upper(instrument)
         END AS from_currency,
         effective_day,
         quoted_at,
         value_n,
         value_d,
         source
       FROM public.market_quotes
       WHERE currency = $1::text
         AND instrument = ANY($2::text[])
         AND basis = 'fixing'
         AND is_current = true
         AND interval = '1day'
         AND effective_day <= $3::date
     ) AS q
     WHERE from_currency = ANY($4::text[])
     ORDER BY from_currency ASC, effective_day DESC, quoted_at DESC`,
    [targetCurrency, instruments, asOf, [...foreignCurrencies]],
  );

  for (const row of mqRes.rows) {
    const fromCcy = normalizeCurrency(row.from_currency);
    const day = assertIsoDay(String(row.effective_day).slice(0, 10));
    quotes.set(fromCcy, {
      instrument: `${fromCcy}/${targetCurrency}`,
      currency: targetCurrency,
      value: { n: BigInt(row.value_n), d: BigInt(row.value_d) },
      at: `${day}T00:00:00.000Z`,
      source: row.source,
      basis: "fixing",
    });
  }

  const remaining = foreignCurrencies.filter((c) => !quotes.has(c));
  if (remaining.length > 0) {
    const snapRes = await tx.client.query<{
      from_currency: string;
      effective_day: string;
      rate_n: string;
      rate_d: string;
      source: string;
    }>(
      `SELECT DISTINCT ON (from_currency)
         from_currency,
         effective_day::text AS effective_day,
         rate_n::text AS rate_n,
         rate_d::text AS rate_d,
         source
       FROM public.fx_snapshots
       WHERE scope_id = $1::uuid
         AND to_currency = $2::text
         AND from_currency = ANY($3::text[])
         AND effective_day <= $4::date
       ORDER BY from_currency ASC, effective_day DESC, quoted_at DESC`,
      [scopeId, targetCurrency, remaining, asOf],
    );
    for (const row of snapRes.rows) {
      const fromCcy = normalizeCurrency(row.from_currency);
      const day = assertIsoDay(String(row.effective_day).slice(0, 10));
      quotes.set(fromCcy, {
        instrument: `${fromCcy}/${targetCurrency}`,
        currency: targetCurrency,
        value: { n: BigInt(row.rate_n), d: BigInt(row.rate_d) },
        at: `${day}T00:00:00.000Z`,
        source: row.source,
        basis: "fixing",
      });
    }
  }

  return quotes;
}

async function computeProjectStatusContext(
  tx: Tx,
  id: Id,
  asOf?: Day,
  options: {
    readonly excludeTransactionIds?: readonly Id[];
    readonly excludeDocumentIds?: readonly Id[];
  } = {},
): Promise<{
  readonly project: ProjectDbRow;
  readonly baseCurrency: SupportedCurrency;
  readonly report: CalculationReport<ProjectStatus>;
  readonly actualSummary: {
    readonly spentMinor: bigint;
    readonly receivedMinor: bigint;
    readonly remainingMinor: bigint;
    readonly baseSpentMinor: bigint;
    readonly baseReceivedMinor: bigint;
    readonly baseCurrency: SupportedCurrency;
  };
  readonly linkedPersonalReceivablesMinor: bigint;
  readonly categoryOverruns: readonly ProjectCategoryOverrunDto[];
  readonly topExpenses: readonly ProjectTopExpenseDto[];
  readonly limits: readonly ProjectLimitDto[];
  readonly parts: readonly ProjectPartDto[];
  readonly documents: readonly ProjectDocumentDto[];
}> {
  const project = await loadProjectRowById(tx, id);
  const meta = await getWorkspaceMeta(tx);
  const effectiveAsOf = asOf
    ? assertIsoDay(asOf)
    : getTodayInTimeZone(meta.timezone);
  const projectCurrency = normalizeCurrency(project.currency);
  const excludedTxIds =
    options.excludeTransactionIds && options.excludeTransactionIds.length > 0
      ? [...new Set(options.excludeTransactionIds.filter((tid) => isUuid(tid)))]
      : [];
  const excludedDocIds =
    options.excludeDocumentIds && options.excludeDocumentIds.length > 0
      ? [...new Set(options.excludeDocumentIds.filter((did) => isUuid(did)))]
      : [];

  // Strictly sequential queries on single pg.Client!
  const limitsRes = await tx.client.query<ProjectLimitDbRow>(
    `SELECT
       pl.id,
       pl.project_id,
       pl.category_id,
       c.name AS category_name,
       pl.limit_minor::text AS limit_minor,
       pl.created_at,
       pl.updated_at,
       pl.revision::text AS revision
     FROM public.project_limits AS pl
     JOIN public.categories AS c
       ON c.workspace_id = pl.workspace_id
      AND c.scope_id = pl.scope_id
      AND c.id = pl.category_id
     WHERE pl.workspace_id = $1::uuid
       AND pl.scope_id = $2::uuid
       AND pl.project_id = $3::uuid
     ORDER BY c.name ASC, pl.id ASC`,
    [project.workspace_id, project.scope_id, project.id],
  );

  const partsRes = await tx.client.query<ProjectPartDbRow>(
    `SELECT
       pp.id,
       pp.project_id,
       pp.part_kind,
       pp.transaction_id,
       pp.split_id,
       pp.category_id,
       c.name AS category_name,
       pp.label,
       pp.occurred_on::text AS occurred_on,
       pp.original_minor::text AS original_minor,
       pp.original_currency,
       pp.project_minor::text AS project_minor,
       pp.base_minor::text AS base_minor,
       pp.base_currency,
       pp.project_fx_n::text AS project_fx_n,
       pp.project_fx_d::text AS project_fx_d,
       pp.project_fx_source,
       pp.project_fx_as_of::text AS project_fx_as_of,
       pp.base_fx_n::text AS base_fx_n,
       pp.base_fx_d::text AS base_fx_d,
       pp.base_fx_source,
       pp.base_fx_as_of::text AS base_fx_as_of,
       pp.scenario_fx_n::text AS scenario_fx_n,
       pp.scenario_fx_d::text AS scenario_fx_d,
       pp.scenario_fx_source,
       pp.created_at,
       pp.updated_at,
       pp.revision::text AS revision
     FROM public.project_parts AS pp
     LEFT JOIN public.categories AS c
       ON c.workspace_id = pp.workspace_id
      AND c.scope_id = pp.scope_id
      AND c.id = pp.category_id
     WHERE pp.workspace_id = $1::uuid
       AND pp.scope_id = $2::uuid
       AND pp.project_id = $3::uuid
       AND (
         pp.part_kind IN ('planned_expense', 'expected_refund')
         OR pp.occurred_on <= $4::date
       )${
         excludedTxIds.length > 0
           ? "\n       AND (pp.transaction_id IS NULL OR NOT (pp.transaction_id = ANY($5::uuid[])))"
           : ""
       }
     ORDER BY pp.occurred_on DESC, pp.created_at DESC, pp.id DESC`,
    excludedTxIds.length > 0
      ? [project.workspace_id, project.scope_id, project.id, effectiveAsOf, excludedTxIds]
      : [project.workspace_id, project.scope_id, project.id, effectiveAsOf],
  );

  const docsRes = await tx.client.query<ProjectDocumentDbRow>(
    `SELECT
       pd.id,
       pd.project_id,
       pd.document_id,
       d.original_filename,
       d.doc_type,
       pd.created_at,
       pd.revision::text AS revision
     FROM public.project_documents AS pd
     JOIN public.documents AS d
       ON d.workspace_id = pd.workspace_id
      AND d.scope_id = pd.scope_id
      AND d.id = pd.document_id
     WHERE pd.workspace_id = $1::uuid
       AND pd.scope_id = $2::uuid
       AND pd.project_id = $3::uuid
       AND d.status = 'ready'
       AND d.deleted_at IS NULL${
         excludedDocIds.length > 0
           ? "\n       AND NOT (pd.document_id = ANY($4::uuid[]))"
           : ""
       }
     ORDER BY pd.created_at DESC, pd.id DESC`,
    excludedDocIds.length > 0
      ? [project.workspace_id, project.scope_id, project.id, excludedDocIds]
      : [project.workspace_id, project.scope_id, project.id],
  );

  const plannedForeignCurrencies = new Set<SupportedCurrency>();
  for (const row of partsRes.rows) {
    if (
      (row.part_kind === "planned_expense" ||
        row.part_kind === "expected_refund") &&
      row.scenario_fx_n === null
    ) {
      const ccy = normalizeCurrency(row.original_currency);
      if (ccy !== projectCurrency) {
        plannedForeignCurrencies.add(ccy);
      }
    }
  }

  const cachedQuotes = await loadCachedQuotesToProjectCurrency(
    tx,
    project.scope_id,
    projectCurrency,
    [...plannedForeignCurrencies],
    effectiveAsOf,
  );

  const categoryNames = new Map<Id, string>();
  for (const lim of limitsRes.rows) {
    categoryNames.set(lim.category_id, lim.category_name);
  }
  for (const p of partsRes.rows) {
    if (p.category_id && p.category_name) {
      categoryNames.set(p.category_id, p.category_name);
    }
  }

  const calcParts: ProjectPartCalculationInput[] = partsRes.rows.map((row) => ({
    id: row.id,
    partKind: row.part_kind,
    originalMinor: BigInt(row.original_minor),
    originalCurrency: normalizeCurrency(row.original_currency),
    projectMinor: row.project_minor !== null ? BigInt(row.project_minor) : null,
    baseMinor: row.base_minor !== null ? BigInt(row.base_minor) : null,
    categoryId: row.category_id,
    occurredOn: assertIsoDay(String(row.occurred_on).slice(0, 10)),
    label: row.label,
    transactionId: row.transaction_id,
    splitId: row.split_id,
    projectFxSource: row.project_fx_source,
    baseFxSource: row.base_fx_source,
    scenarioFx:
      row.scenario_fx_n !== null &&
      row.scenario_fx_d !== null &&
      row.scenario_fx_source !== null
        ? {
            n: BigInt(row.scenario_fx_n),
            d: BigInt(row.scenario_fx_d),
            source: row.scenario_fx_source,
          }
        : null,
  }));

  const calc = computeProjectStatus({
    budgetMinor: BigInt(project.budget_minor),
    projectCurrency,
    baseCurrency: meta.baseCurrency,
    parts: calcParts,
    cachedQuotesToProject: cachedQuotes,
    limits: limitsRes.rows.map((l) => ({
      categoryId: l.category_id,
      categoryName: l.category_name,
      limitMinor: BigInt(l.limit_minor),
    })),
    categoryNames,
  });

  // Determine provenance period
  let earliestPartDay: Day | null = null;
  let latestPartDay: Day | null = null;
  for (const p of calcParts) {
    if (earliestPartDay === null || p.occurredOn < earliestPartDay) {
      earliestPartDay = p.occurredOn;
    }
    if (latestPartDay === null || p.occurredOn > latestPartDay) {
      latestPartDay = p.occurredOn;
    }
  }
  const startsOn = toIsoDayOrNull(project.starts_on);
  const endsOn = toIsoDayOrNull(project.ends_on);
  const periodFrom = startsOn ?? earliestPartDay ?? effectiveAsOf;
  const rawPeriodTo = endsOn ?? latestPartDay ?? effectiveAsOf;
  const periodTo = rawPeriodTo >= periodFrom ? rawPeriodTo : periodFrom;

  const sources: CalculationReportSource[] = [
    {
      id: `project:${project.id}`,
      day: effectiveAsOf,
      version: BigInt(project.revision).toString(10),
    },
  ];

  // Surface remaining OPEN linked personal_loans ('expense') receivables up to effectiveAsOf
  // (after repayments, offsets, AND write-offs!) and non-duplicated personal_settlements repayments
  // without double-counting explicit project refund parts or losing independent manual expected_refund parts.
  let linkedPersonalReceivablesMinor = 0n;
  let linkedAdditionalReceivedMinor = 0n;
  let linkedAdditionalBaseReceivedMinor = 0n;
  const linkedOpenByCategory = new Map<string, bigint>();
  let linkedOpenUncat = 0n;
  const actualExpenseParts = partsRes.rows.filter(
    (p) =>
      p.part_kind === "expense" &&
      p.transaction_id !== null &&
      p.project_minor !== null,
  );
  if (actualExpenseParts.length > 0) {
    const actualTxIds = [
      ...new Set(actualExpenseParts.map((p) => p.transaction_id!)),
    ].sort();
    const plRes = await tx.client.query<{
      id: string;
      revision: string;
      occurred_on: string;
      transaction_id: string;
      split_id: string | null;
      principal_minor: string;
      tx_amount_minor: string;
      split_amount_minor: string | null;
    }>(
      `SELECT
         pl.id::text AS id,
         pl.revision::text AS revision,
         pl.occurred_on::text AS occurred_on,
         pl.transaction_id::text AS transaction_id,
         pl.split_id::text AS split_id,
         pl.principal_minor::text AS principal_minor,
         t.amount_minor::text AS tx_amount_minor,
         s.amount_minor::text AS split_amount_minor
       FROM public.personal_loans AS pl
       JOIN public.transactions AS t
         ON t.workspace_id = pl.workspace_id
        AND t.scope_id = pl.scope_id
        AND t.id = pl.transaction_id
       LEFT JOIN public.splits AS s
         ON s.workspace_id = pl.workspace_id
        AND s.scope_id = pl.scope_id
        AND s.id = pl.split_id
       WHERE pl.workspace_id = $1::uuid
         AND pl.scope_id = $2::uuid
         AND pl.kind = 'expense'
         AND pl.occurred_on <= $3::date
         AND pl.transaction_id = ANY($4::uuid[])
       ORDER BY pl.id ASC`,
      [project.workspace_id, project.scope_id, effectiveAsOf, actualTxIds],
    );

    if (plRes.rows.length > 0) {
      const claimIds = plRes.rows.map((r) => r.id);
      const psRes = await tx.client.query<{
        id: string;
        revision: string;
        claim_id: string;
        counter_claim_id: string | null;
        kind: "bank" | "cash" | "offset" | "write_off";
        settled_on: string;
        amount_minor: string;
        settled_claim_minor: string;
        transaction_id: string | null;
      }>(
        `SELECT
           ps.id::text AS id,
           ps.revision::text AS revision,
           ps.claim_id::text AS claim_id,
           ps.counter_claim_id::text AS counter_claim_id,
           ps.kind,
           ps.settled_on::text AS settled_on,
           ps.amount_minor::text AS amount_minor,
           ps.settled_claim_minor::text AS settled_claim_minor,
           ps.transaction_id::text AS transaction_id
         FROM public.personal_settlements AS ps
         WHERE ps.workspace_id = $1::uuid
           AND ps.scope_id = $2::uuid
           AND ps.settled_on <= $3::date
           AND (ps.claim_id = ANY($4::uuid[]) OR ps.counter_claim_id = ANY($4::uuid[]))${
             excludedTxIds.length > 0
               ? "\n           AND (ps.transaction_id IS NULL OR NOT (ps.transaction_id = ANY($5::uuid[])))"
               : ""
           }
         ORDER BY ps.settled_on ASC, ps.id ASC`,
        excludedTxIds.length > 0
          ? [project.workspace_id, project.scope_id, effectiveAsOf, claimIds, excludedTxIds]
          : [project.workspace_id, project.scope_id, effectiveAsOf, claimIds],
      );

      // Track explicit refund project_parts by transaction_id so repayments already recorded
      // as project refund parts are NEVER double-counted into received!
      // Deduplication MUST happen AFTER prorating each claim's repaid amount to the project's
      // attributable expense share (never before proration on partial project allocations).
      const refundPartAvailByTx = new Map<string, bigint>();
      for (const p of partsRes.rows) {
        if (p.part_kind === "refund" && p.transaction_id !== null) {
          const orig = assertPgBigInt(BigInt(p.original_minor), "refund part orig");
          refundPartAvailByTx.set(
            p.transaction_id,
            assertPgBigInt(
              (refundPartAvailByTx.get(p.transaction_id) ?? 0n) + orig,
              "refund part orig sum",
            ),
          );
        }
      }

      interface RepaidPiece {
        readonly claimAmt: bigint;
        readonly payAmt: bigint;
        readonly repayTxId: string | null;
      }

      const takeRepaidPieces = (
        pieces: readonly RepaidPiece[],
        targetClaimTotal: bigint,
      ): { taken: RepaidPiece[]; remaining: RepaidPiece[] } => {
        if (targetClaimTotal <= 0n || pieces.length === 0) {
          return {
            taken: [],
            remaining: pieces.map((p) => ({ ...p })),
          };
        }
        const total = pieces.reduce(
          (acc, p) => assertPgBigInt(acc + p.claimAmt, "repaid pieces sum"),
          0n,
        );
        if (total <= 0n) {
          return { taken: [], remaining: [] };
        }
        if (targetClaimTotal >= total) {
          return {
            taken: pieces.map((p) => ({ ...p })),
            remaining: [],
          };
        }
        const allocs = allocateLargestRemainder(
          targetClaimTotal,
          pieces.map((p) => p.claimAmt),
        );
        const taken: RepaidPiece[] = [];
        const remaining: RepaidPiece[] = [];
        for (let i = 0; i < pieces.length; i += 1) {
          const piece = pieces[i]!;
          const nextClaim = allocs[i]!;
          const remClaim = piece.claimAmt - nextClaim;
          const nextPay =
            nextClaim <= 0n
              ? 0n
              : nextClaim >= piece.claimAmt
                ? piece.payAmt
                : piece.payAmt === piece.claimAmt
                  ? nextClaim
                  : allocateLargestRemainder(piece.payAmt, [
                      nextClaim,
                      remClaim,
                    ])[0]!;
          const remPay = piece.payAmt - nextPay;
          if (nextClaim > 0n) {
            taken.push({
              claimAmt: nextClaim,
              payAmt: nextPay,
              repayTxId: piece.repayTxId,
            });
          }
          if (remClaim > 0n) {
            remaining.push({
              claimAmt: remClaim,
              payAmt: remPay,
              repayTxId: piece.repayTxId,
            });
          }
        }
        return { taken, remaining };
      };

      const scaleRepaidPieces = (
        pieces: readonly RepaidPiece[],
        targetClaimTotal: bigint,
      ): RepaidPiece[] => takeRepaidPieces(pieces, targetClaimTotal).taken;

      const gcdBigInt = (a: bigint, b: bigint): bigint => {
        let x = a < 0n ? -a : a;
        let y = b < 0n ? -b : b;
        while (y !== 0n) {
          const t = x % y;
          x = y;
          y = t;
        }
        return x;
      };

      const lcmBigInt = (a: bigint, b: bigint): bigint =>
        a === 0n || b === 0n ? 0n : (a / gcdBigInt(a, b)) * b;

      interface PendingPoolPiece {
        readonly piece: RepaidPiece;
        readonly attrClaim: bigint;
      }

      const computePoolAttributedPieces = (
        projRepaidTotal: bigint,
        pieces: readonly RepaidPiece[],
      ): PendingPoolPiece[] => {
        if (projRepaidTotal <= 0n || pieces.length === 0) return [];
        const poolRepaidSum = pieces.reduce(
          (acc, p) => assertPgBigInt(acc + p.claimAmt, "pool repaid pieces sum"),
          0n,
        );
        if (poolRepaidSum <= 0n) return [];
        const cappedProjRepaid =
          projRepaidTotal <= poolRepaidSum ? projRepaidTotal : poolRepaidSum;
        const attrByPiece =
          cappedProjRepaid >= poolRepaidSum
            ? pieces.map((p) => p.claimAmt)
            : allocateLargestRemainder(
                cappedProjRepaid,
                pieces.map((p) => p.claimAmt),
              );
        const out: PendingPoolPiece[] = [];
        for (let i = 0; i < pieces.length; i += 1) {
          const attrClaim = attrByPiece[i]!;
          if (attrClaim > 0n) {
            out.push({ piece: pieces[i]!, attrClaim });
          }
        }
        return out;
      };

      const accumulateDedupedRepaymentsInProjectCurrency = (
        pools: ReadonlyArray<{ readonly pieces: readonly PendingPoolPiece[] }>,
        poolGrossProj: readonly bigint[],
        poolGrossBase: readonly bigint[],
      ): void => {
        interface ConvertedPiece {
          readonly piece: RepaidPiece;
          readonly attrClaim: bigint;
          readonly pieceProj: bigint;
          readonly pieceBase: bigint;
        }
        const byRepayTx = new Map<string, ConvertedPiece[]>();

        for (let poolIdx = 0; poolIdx < pools.length; poolIdx += 1) {
          const pieces = pools[poolIdx]!.pieces;
          const grossProj = poolGrossProj[poolIdx] ?? 0n;
          const grossBase = poolGrossBase[poolIdx] ?? 0n;
          if (pieces.length === 0) {
            continue;
          }
          const weights = pieces.map((it) => it.attrClaim);
          const projAllocs =
            grossProj <= 0n
              ? pieces.map(() => 0n)
              : pieces.length === 1
                ? [grossProj]
                : allocateLargestRemainder(grossProj, weights);
          const baseAllocs =
            grossBase <= 0n
              ? pieces.map(() => 0n)
              : pieces.length === 1
                ? [grossBase]
                : allocateLargestRemainder(grossBase, weights);

          for (let i = 0; i < pieces.length; i += 1) {
            const item = pieces[i]!;
            const pieceProj = projAllocs[i]!;
            const pieceBase = baseAllocs[i]!;
            if (item.attrClaim <= 0n) {
              continue;
            }
            const repayTxId = item.piece.repayTxId;
            const avail =
              repayTxId !== null ? (refundPartAvailByTx.get(repayTxId) ?? 0n) : 0n;
            if (repayTxId !== null && item.piece.payAmt > 0n && avail > 0n) {
              const arr = byRepayTx.get(repayTxId) ?? [];
              arr.push({
                piece: item.piece,
                attrClaim: item.attrClaim,
                pieceProj,
                pieceBase,
              });
              byRepayTx.set(repayTxId, arr);
            } else {
              if (pieceProj > 0n) {
                linkedAdditionalReceivedMinor = assertPgBigInt(
                  linkedAdditionalReceivedMinor + pieceProj,
                  "linkedAdditionalReceivedMinor uncovered",
                );
              }
              if (pieceBase > 0n) {
                linkedAdditionalBaseReceivedMinor = assertPgBigInt(
                  linkedAdditionalBaseReceivedMinor + pieceBase,
                  "linkedAdditionalBaseReceivedMinor uncovered",
                );
              }
            }
          }
        }

        for (const repayTxId of [...byRepayTx.keys()].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        )) {
          const avail = refundPartAvailByTx.get(repayTxId) ?? 0n;
          const items = byRepayTx.get(repayTxId)!;
          let totalAttrProj = 0n;
          let totalAttrBase = 0n;
          const reducedRatios: Array<{ readonly n: bigint; readonly d: bigint }> = [];
          let commonDen = 1n;

          for (const item of items) {
            totalAttrProj = assertPgBigInt(
              totalAttrProj + item.pieceProj,
              "repayTx totalAttrProj",
            );
            totalAttrBase = assertPgBigInt(
              totalAttrBase + item.pieceBase,
              "repayTx totalAttrBase",
            );
            const r = reducePositiveRatio(item.piece.payAmt, item.piece.claimAmt);
            reducedRatios.push(r);
            commonDen = lcmBigInt(commonDen, r.d);
          }

          if (avail <= 0n) {
            linkedAdditionalReceivedMinor = assertPgBigInt(
              linkedAdditionalReceivedMinor + totalAttrProj,
              "linkedAdditionalReceivedMinor zero avail",
            );
            linkedAdditionalBaseReceivedMinor = assertPgBigInt(
              linkedAdditionalBaseReceivedMinor + totalAttrBase,
              "linkedAdditionalBaseReceivedMinor zero avail",
            );
            continue;
          }

          let totalScaledNeed = 0n;
          for (let i = 0; i < items.length; i += 1) {
            const r = reducedRatios[i]!;
            totalScaledNeed +=
              items[i]!.attrClaim * r.n * (commonDen / r.d);
          }
          const scaledAvail = avail * commonDen;

          if (scaledAvail >= totalScaledNeed) {
            // Explicit refund covers 100% of all attributable pieces on this repayment tx.
            continue;
          }

          // Deduplicate ONCE in project/base currency using the exact uncovered payment fraction
          // (totalScaledNeed - scaledAvail) / totalScaledNeed — zero multi-currency group drift,
          // order-independent, and exact across arbitrary ratio combinations.
          const uncoveredScaled = totalScaledNeed - scaledAvail;
          if (totalAttrProj > 0n) {
            const extraProj =
              (2n * totalAttrProj * uncoveredScaled + totalScaledNeed) /
              (2n * totalScaledNeed);
            if (extraProj > 0n) {
              linkedAdditionalReceivedMinor = assertPgBigInt(
                linkedAdditionalReceivedMinor + extraProj,
                "linkedAdditionalReceivedMinor partial",
              );
            }
          }
          if (totalAttrBase > 0n) {
            const extraBase =
              (2n * totalAttrBase * uncoveredScaled + totalScaledNeed) /
              (2n * totalScaledNeed);
            if (extraBase > 0n) {
              linkedAdditionalBaseReceivedMinor = assertPgBigInt(
                linkedAdditionalBaseReceivedMinor + extraBase,
                "linkedAdditionalBaseReceivedMinor partial",
              );
            }
          }
        }
      };

      const settledTotalByClaim = new Map<string, bigint>();
      const repaidPiecesByClaim = new Map<string, RepaidPiece[]>();
      const claimIdSet = new Set(claimIds);

      for (const ps of psRes.rows) {
        sources.push({
          id: `personal_settlement:${ps.id}`,
          day: assertIsoDay(String(ps.settled_on).slice(0, 10)),
          version: BigInt(ps.revision).toString(10),
        });
        const payAmt = assertPgBigInt(BigInt(ps.amount_minor), "ps amount_minor");
        const claimAmt = assertPgBigInt(
          BigInt(ps.settled_claim_minor),
          "ps settled_claim_minor",
        );

        if (claimIdSet.has(ps.claim_id)) {
          settledTotalByClaim.set(
            ps.claim_id,
            assertPgBigInt(
              (settledTotalByClaim.get(ps.claim_id) ?? 0n) + claimAmt,
              "claim settled total",
            ),
          );
          if (ps.kind !== "write_off" && claimAmt > 0n) {
            const list = repaidPiecesByClaim.get(ps.claim_id) ?? [];
            list.push({
              claimAmt,
              payAmt,
              repayTxId: ps.transaction_id,
            });
            repaidPiecesByClaim.set(ps.claim_id, list);
          }
        }
        if (ps.counter_claim_id !== null && claimIdSet.has(ps.counter_claim_id)) {
          settledTotalByClaim.set(
            ps.counter_claim_id,
            assertPgBigInt(
              (settledTotalByClaim.get(ps.counter_claim_id) ?? 0n) + payAmt,
              "counter claim settled total",
            ),
          );
          if (ps.kind !== "write_off" && payAmt > 0n) {
            const list = repaidPiecesByClaim.get(ps.counter_claim_id) ?? [];
            list.push({
              claimAmt: payAmt,
              payAmt,
              repayTxId: null,
            });
            repaidPiecesByClaim.set(ps.counter_claim_id, list);
          }
        }
      }

      interface LoanSourcePool {
        transactionId: string;
        open: bigint;
        repaid: bigint;
        repaidPieces: RepaidPiece[];
        absSource: bigint;
      }

      const splitLoanMap = new Map<string, LoanSourcePool>();
      const splitIdsByTx = new Map<string, Set<string>>();
      const wholeTxLoanMap = new Map<
        string,
        { open: bigint; repaid: bigint; repaidPieces: RepaidPiece[]; absSource: bigint }
      >();
      const txAbsAmountMap = new Map<string, bigint>();

      for (const row of plRes.rows) {
        sources.push({
          id: `personal_loan:${row.id}`,
          day: assertIsoDay(String(row.occurred_on).slice(0, 10)),
          version: BigInt(row.revision).toString(10),
        });
        const principal = assertPgBigInt(
          BigInt(row.principal_minor),
          "project linked personal loan principal",
        );
        const settled = settledTotalByClaim.get(row.id) ?? 0n;
        const open = principal > settled ? principal - settled : 0n;
        const rawPieces = repaidPiecesByClaim.get(row.id) ?? [];
        const rawRepaidTotal = rawPieces.reduce(
          (acc, p) => assertPgBigInt(acc + p.claimAmt, "claim repaid sum"),
          0n,
        );
        const repaid = rawRepaidTotal <= principal ? rawRepaidTotal : principal;
        const boundedPieces = scaleRepaidPieces(rawPieces, repaid);

        const rawTx = BigInt(row.tx_amount_minor);
        const absTx = rawTx < 0n ? -rawTx : rawTx;
        txAbsAmountMap.set(row.transaction_id, absTx);

        if (row.split_id !== null && row.split_amount_minor !== null) {
          const rawSplit = BigInt(row.split_amount_minor);
          const absSplit = rawSplit < 0n ? -rawSplit : rawSplit;
          const cur = splitLoanMap.get(row.split_id) ?? {
            transactionId: row.transaction_id,
            open: 0n,
            repaid: 0n,
            repaidPieces: [],
            absSource: absSplit,
          };
          cur.open = assertPgBigInt(cur.open + open, "project split loan open");
          cur.repaid = assertPgBigInt(
            cur.repaid + repaid,
            "project split loan repaid",
          );
          cur.repaidPieces.push(...boundedPieces);
          splitLoanMap.set(row.split_id, cur);
          const txSplits = splitIdsByTx.get(row.transaction_id) ?? new Set<string>();
          txSplits.add(row.split_id);
          splitIdsByTx.set(row.transaction_id, txSplits);
        } else {
          const cur = wholeTxLoanMap.get(row.transaction_id) ?? {
            open: 0n,
            repaid: 0n,
            repaidPieces: [],
            absSource: absTx,
          };
          cur.open = assertPgBigInt(cur.open + open, "project tx loan open");
          cur.repaid = assertPgBigInt(cur.repaid + repaid, "project tx loan repaid");
          cur.repaidPieces.push(...boundedPieces);
          wholeTxLoanMap.set(row.transaction_id, cur);
        }
      }

      const convertGroupOpenAndRepaid = (
        parts: readonly ProjectPartDbRow[],
        totalGroupOpenOrig: bigint,
        totalGroupRepaidOrig: bigint,
      ): { readonly repaidProj: bigint; readonly repaidBase: bigint } => {
        if (
          parts.length === 0 ||
          (totalGroupOpenOrig <= 0n && totalGroupRepaidOrig <= 0n)
        ) {
          return { repaidProj: 0n, repaidBase: 0n };
        }
        const sortedParts = [...parts].sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        );
        const origWeights = sortedParts.map((p) =>
          assertPgBigInt(BigInt(p.original_minor), "project part orig"),
        );
        const sumOrig = origWeights.reduce(
          (acc, w) => assertPgBigInt(acc + w, "project part orig sum"),
          0n,
        );
        if (sumOrig <= 0n) return { repaidProj: 0n, repaidBase: 0n };

        const gOpen =
          totalGroupOpenOrig <= sumOrig ? totalGroupOpenOrig : sumOrig;
        const maxRepaid = sumOrig > gOpen ? sumOrig - gOpen : 0n;
        const gRepaid =
          totalGroupRepaidOrig <= maxRepaid ? totalGroupRepaidOrig : maxRepaid;
        const gTotal = assertPgBigInt(gOpen + gRepaid, "group total orig");
        if (gTotal <= 0n) return { repaidProj: 0n, repaidBase: 0n };

        const partTotals =
          gTotal >= sumOrig
            ? origWeights
            : allocateLargestRemainder(gTotal, origWeights);

        let partOpens: bigint[];
        let partRepaids: bigint[];
        if (gOpen > 0n && gRepaid > 0n) {
          partOpens = allocateLargestRemainder(gOpen, partTotals);
          partRepaids = partTotals.map((tot, i) => tot - partOpens[i]!);
        } else if (gOpen > 0n) {
          partOpens = partTotals;
          partRepaids = partTotals.map(() => 0n);
        } else {
          partOpens = partTotals.map(() => 0n);
          partRepaids = partTotals;
        }

        let groupRepaidProj = 0n;
        let groupRepaidBase = 0n;

        for (let i = 0; i < sortedParts.length; i += 1) {
          const part = sortedParts[i]!;
          const partOrig = origWeights[i]!;
          const partProj = assertPgBigInt(
            BigInt(part.project_minor!),
            "project part proj",
          );
          const attrOpenOrig = partOpens[i]!;
          const attrRepaidOrig = partRepaids[i]!;
          if (
            (attrOpenOrig <= 0n && attrRepaidOrig <= 0n) ||
            partOrig <= 0n
          ) {
            continue;
          }
          const remOrig =
            partOrig > attrOpenOrig + attrRepaidOrig
              ? partOrig - attrOpenOrig - attrRepaidOrig
              : 0n;
          if (partProj > 0n) {
            const projAllocs = allocateLargestRemainder(partProj, [
              attrOpenOrig,
              attrRepaidOrig,
              remOrig,
            ]);
            const attrProjOpen = projAllocs[0]!;
            const attrProjRepaid = projAllocs[1]!;

            if (attrProjOpen > 0n) {
              linkedPersonalReceivablesMinor = assertPgBigInt(
                linkedPersonalReceivablesMinor + attrProjOpen,
                "linkedPersonalReceivablesMinor",
              );
              if (part.category_id !== null) {
                linkedOpenByCategory.set(
                  part.category_id,
                  assertPgBigInt(
                    (linkedOpenByCategory.get(part.category_id) ?? 0n) +
                      attrProjOpen,
                    "linkedOpenByCategory",
                  ),
                );
              } else {
                linkedOpenUncat = assertPgBigInt(
                  linkedOpenUncat + attrProjOpen,
                  "linkedOpenUncat",
                );
              }
            }

            if (attrProjRepaid > 0n) {
              groupRepaidProj = assertPgBigInt(
                groupRepaidProj + attrProjRepaid,
                "groupRepaidProj",
              );
            }
          }

          if (attrRepaidOrig > 0n && part.base_minor !== null) {
            const partBase = assertPgBigInt(
              BigInt(part.base_minor),
              "project part base",
            );
            if (partBase > 0n) {
              const attrBaseRepaid = allocateLargestRemainder(partBase, [
                attrOpenOrig,
                attrRepaidOrig,
                remOrig,
              ])[1]!;
              if (attrBaseRepaid > 0n) {
                groupRepaidBase = assertPgBigInt(
                  groupRepaidBase + attrBaseRepaid,
                  "groupRepaidBase",
                );
              }
            }
          }
        }
        return { repaidProj: groupRepaidProj, repaidBase: groupRepaidBase };
      };

      const splitOpenAndRepaid = (
        projTotal: bigint,
        poolOpen: bigint,
        poolRepaid: bigint,
      ): { readonly projOpen: bigint; readonly projRepaid: bigint } => {
        if (projTotal <= 0n) return { projOpen: 0n, projRepaid: 0n };
        if (poolOpen > 0n && poolRepaid > 0n) {
          const pair = allocateLargestRemainder(projTotal, [
            poolOpen,
            poolRepaid,
          ]);
          return { projOpen: pair[0]!, projRepaid: pair[1]! };
        }
        if (poolOpen > 0n) {
          return { projOpen: projTotal, projRepaid: 0n };
        }
        return { projOpen: 0n, projRepaid: projTotal };
      };

      interface TxAttributionContext {
        readonly splitMatchedBySplitId: ReadonlyMap<string, ProjectPartDbRow[]>;
        readonly wholeTxParts: readonly ProjectPartDbRow[];
        readonly fallbackSplitParts: readonly ProjectPartDbRow[];
        readonly groupOpenOrig: Map<string, bigint>;
        readonly groupRepaidOrig: Map<string, bigint>;
        readonly groupRepaidContribs: Map<
          string,
          Array<{ readonly poolIdx: number; readonly orig: bigint }>
        >;
      }

      interface PendingAttributedPool {
        readonly txCtx: TxAttributionContext;
        readonly projOpen: bigint;
        readonly projRepaid: bigint;
        readonly pieces: readonly PendingPoolPiece[];
        readonly buckets: ReadonlyArray<{ readonly key: string; readonly weight: bigint }>;
      }

      const txAttributionContexts: TxAttributionContext[] = [];
      const pendingAttributedPools: PendingAttributedPool[] = [];

      const addGroupOrig = (
        txCtx: TxAttributionContext,
        poolIdx: number,
        groupKey: string,
        openDelta: bigint,
        repaidDelta: bigint,
      ): void => {
        if (openDelta > 0n) {
          txCtx.groupOpenOrig.set(
            groupKey,
            assertPgBigInt(
              (txCtx.groupOpenOrig.get(groupKey) ?? 0n) + openDelta,
              "groupOpenOrig",
            ),
          );
        }
        if (repaidDelta > 0n) {
          txCtx.groupRepaidOrig.set(
            groupKey,
            assertPgBigInt(
              (txCtx.groupRepaidOrig.get(groupKey) ?? 0n) + repaidDelta,
              "groupRepaidOrig",
            ),
          );
          const list = txCtx.groupRepaidContribs.get(groupKey) ?? [];
          list.push({ poolIdx, orig: repaidDelta });
          txCtx.groupRepaidContribs.set(groupKey, list);
        }
      };

      const distributeOpenAndRepaidAcrossBuckets = (
        txCtx: TxAttributionContext,
        poolIdx: number,
        projOpen: bigint,
        grossRepaid: bigint,
        buckets: ReadonlyArray<{ readonly key: string; readonly weight: bigint }>,
      ): void => {
        if (buckets.length === 0 || (projOpen <= 0n && grossRepaid <= 0n)) {
          return;
        }
        if (buckets.length === 1) {
          const b = buckets[0]!;
          addGroupOrig(txCtx, poolIdx, b.key, projOpen, grossRepaid);
          return;
        }

        const weights = buckets.map((b) => b.weight);
        const openAllocs =
          projOpen > 0n
            ? allocateLargestRemainder(projOpen, weights)
            : buckets.map(() => 0n);

        // Partition each bucket's remaining capacity (weight - openAlloc) for repaid so
        // open + repaid NEVER exceeds any bucket's weight and never clips downstream.
        const remCaps = buckets.map((b, i) => {
          const openAmt = openAllocs[i]!;
          return b.weight > openAmt ? b.weight - openAmt : 0n;
        });
        const nonZeroIdx: number[] = [];
        const nonZeroWeights: bigint[] = [];
        for (let i = 0; i < remCaps.length; i += 1) {
          if (remCaps[i]! > 0n) {
            nonZeroIdx.push(i);
            nonZeroWeights.push(remCaps[i]!);
          }
        }
        const repaidAllocs = buckets.map(() => 0n);
        if (grossRepaid > 0n && nonZeroIdx.length > 0) {
          const allocs =
            nonZeroIdx.length === 1
              ? [grossRepaid]
              : allocateLargestRemainder(grossRepaid, nonZeroWeights);
          for (let j = 0; j < nonZeroIdx.length; j += 1) {
            repaidAllocs[nonZeroIdx[j]!] = allocs[j]!;
          }
        }

        for (let i = 0; i < buckets.length; i += 1) {
          addGroupOrig(
            txCtx,
            poolIdx,
            buckets[i]!.key,
            openAllocs[i]!,
            repaidAllocs[i]!,
          );
        }
      };

      const collectTxPoolAttributions = (
        txId: string,
        absTx: bigint,
        splitMatchedBySplitId: ReadonlyMap<string, ProjectPartDbRow[]>,
        wholeTxParts: readonly ProjectPartDbRow[],
        fallbackSplitParts: readonly ProjectPartDbRow[],
      ): void => {
        const sumPartsOrig = (parts: readonly ProjectPartDbRow[]): bigint =>
          parts.reduce(
            (acc, p) =>
              assertPgBigInt(acc + BigInt(p.original_minor), "parts orig sum"),
            0n,
          );

        const matchedOrigBySplitId = new Map<string, bigint>();
        let sumMatchedOrig = 0n;
        for (const [splitId, spParts] of splitMatchedBySplitId.entries()) {
          const orig = sumPartsOrig(spParts);
          matchedOrigBySplitId.set(splitId, orig);
          sumMatchedOrig = assertPgBigInt(
            sumMatchedOrig + orig,
            "sumMatchedOrig",
          );
        }
        const sumWholeOrig = sumPartsOrig(wholeTxParts);
        const sumFbOrig = sumPartsOrig(fallbackSplitParts);

        const txCtx: TxAttributionContext = {
          splitMatchedBySplitId,
          wholeTxParts,
          fallbackSplitParts,
          groupOpenOrig: new Map<string, bigint>(),
          groupRepaidOrig: new Map<string, bigint>(),
          groupRepaidContribs: new Map<
            string,
            Array<{ readonly poolIdx: number; readonly orig: bigint }>
          >(),
        };
        txAttributionContexts.push(txCtx);

        // -----------------------------------------------------------------------
        // Pool A: Split-level claims (conserving matched split parts + whole-tx overlap)
        // -----------------------------------------------------------------------
        const sortedTxSplitIds = [...(splitIdsByTx.get(txId) ?? [])].sort(
          (a, b) => (a < b ? -1 : a > b ? 1 : 0),
        );
        const attrToSplitById = new Map<string, bigint>();
        const remSplitEntries: Array<{ readonly splitId: string; readonly remL: bigint }> =
          [];
        let remSplitTotalPool = 0n;
        let totalSplitClaimTotalOnTx = 0n;

        for (const splitId of sortedTxSplitIds) {
          const sp = splitLoanMap.get(splitId)!;
          const spTotal = assertPgBigInt(sp.open + sp.repaid, "spTotal");
          if (spTotal <= 0n) continue;
          totalSplitClaimTotalOnTx = assertPgBigInt(
            totalSplitClaimTotalOnTx + spTotal,
            "totalSplitClaimTotalOnTx",
          );
          const origP = matchedOrigBySplitId.get(splitId) ?? 0n;
          const cappedP = origP <= sp.absSource ? origP : sp.absSource;
          const remA = sp.absSource > cappedP ? sp.absSource - cappedP : 0n;
          const rawAttrToSplit =
            cappedP <= 0n
              ? 0n
              : cappedP >= sp.absSource
                ? spTotal
                : allocateLargestRemainder(spTotal, [cappedP, remA])[0]!;
          const attrToSplit = rawAttrToSplit <= origP ? rawAttrToSplit : origP;
          attrToSplitById.set(splitId, attrToSplit);
          const remL = spTotal > attrToSplit ? spTotal - attrToSplit : 0n;
          if (remL > 0n) {
            remSplitEntries.push({ splitId, remL });
            remSplitTotalPool = assertPgBigInt(
              remSplitTotalPool + remL,
              "remSplitTotalPool",
            );
          }
        }

        const nonSplitProjectCap =
          absTx > assertPgBigInt(sumMatchedOrig + sumFbOrig, "sumSplitProjOrig")
            ? absTx - sumMatchedOrig - sumFbOrig
            : 0n;
        let attrWholeFromAllSplits = 0n;
        const attrWholeBySplitId = new Map<string, bigint>();
        if (
          wholeTxParts.length > 0 &&
          nonSplitProjectCap > 0n &&
          remSplitTotalPool > 0n &&
          sumWholeOrig > 0n
        ) {
          const cappedWhole =
            sumWholeOrig <= nonSplitProjectCap
              ? sumWholeOrig
              : nonSplitProjectCap;
          const rawAttrWhole =
            cappedWhole >= nonSplitProjectCap
              ? remSplitTotalPool
              : allocateLargestRemainder(remSplitTotalPool, [
                  cappedWhole,
                  nonSplitProjectCap - cappedWhole,
                ])[0]!;
          attrWholeFromAllSplits =
            rawAttrWhole <= cappedWhole ? rawAttrWhole : cappedWhole;
          if (attrWholeFromAllSplits > 0n) {
            const splitRemAllocs = allocateLargestRemainder(
              attrWholeFromAllSplits,
              remSplitEntries.map((e) => e.remL),
            );
            for (let i = 0; i < remSplitEntries.length; i += 1) {
              const alloc = splitRemAllocs[i]!;
              if (alloc > 0n) {
                attrWholeBySplitId.set(remSplitEntries[i]!.splitId, alloc);
              }
            }
          }
        }

        for (const splitId of sortedTxSplitIds) {
          const sp = splitLoanMap.get(splitId)!;
          const spTotal = assertPgBigInt(sp.open + sp.repaid, "spTotal");
          if (spTotal <= 0n) continue;
          const attrToSplit = attrToSplitById.get(splitId) ?? 0n;
          const attrWhole = attrWholeBySplitId.get(splitId) ?? 0n;
          const projTotal = assertPgBigInt(
            attrToSplit + attrWhole,
            "projTotal_s",
          );
          if (projTotal <= 0n) continue;

          const { projOpen, projRepaid } = splitOpenAndRepaid(
            projTotal,
            sp.open,
            sp.repaid,
          );
          const activeBuckets: Array<{ readonly key: string; readonly weight: bigint }> = [];
          if (attrToSplit > 0n) {
            activeBuckets.push({ key: `matched:${splitId}`, weight: attrToSplit });
          }
          if (attrWhole > 0n) {
            activeBuckets.push({ key: "whole", weight: attrWhole });
          }
          pendingAttributedPools.push({
            txCtx,
            projOpen,
            projRepaid,
            pieces: computePoolAttributedPieces(projRepaid, sp.repaidPieces),
            buckets: activeBuckets,
          });
        }

        // -----------------------------------------------------------------------
        // Pool B: Whole-transaction claims (conserving remaining capacity across ALL groups)
        // -----------------------------------------------------------------------
        const wholeTxLoanEntry = wholeTxLoanMap.get(txId);
        const wholeOpen = wholeTxLoanEntry?.open ?? 0n;
        const wholeRepaid = wholeTxLoanEntry?.repaid ?? 0n;
        const wholeTotal = assertPgBigInt(wholeOpen + wholeRepaid, "wholeTotal");

        if (wholeTotal > 0n && wholeTxLoanEntry) {
          const projectBuckets: Array<{
            readonly key: string;
            readonly cap: bigint;
          }> = [];
          let capProject = 0n;

          for (const splitId of [...splitMatchedBySplitId.keys()].sort((a, b) =>
            a < b ? -1 : a > b ? 1 : 0,
          )) {
            const origP = matchedOrigBySplitId.get(splitId) ?? 0n;
            const used = attrToSplitById.get(splitId) ?? 0n;
            const capM = origP > used ? origP - used : 0n;
            if (capM > 0n) {
              projectBuckets.push({ key: `matched:${splitId}`, cap: capM });
              capProject = assertPgBigInt(capProject + capM, "capProject");
            }
          }

          const capW =
            sumWholeOrig > attrWholeFromAllSplits
              ? sumWholeOrig - attrWholeFromAllSplits
              : 0n;
          if (capW > 0n && wholeTxParts.length > 0) {
            projectBuckets.push({ key: "whole", cap: capW });
            capProject = assertPgBigInt(capProject + capW, "capProject");
          }

          const capF = sumFbOrig;
          if (capF > 0n && fallbackSplitParts.length > 0) {
            projectBuckets.push({ key: "fallback", cap: capF });
            capProject = assertPgBigInt(capProject + capF, "capProject");
          }

          if (capProject > 0n) {
            const txRemCap =
              absTx > totalSplitClaimTotalOnTx
                ? absTx - totalSplitClaimTotalOnTx
                : 0n;
            const unallocRemCap =
              txRemCap > capProject ? txRemCap - capProject : 0n;
            const sumWeights = assertPgBigInt(
              capProject + unallocRemCap,
              "poolB sumWeights",
            );
            const targetWhole =
              wholeTotal <= sumWeights ? wholeTotal : sumWeights;
            const allWeights =
              unallocRemCap > 0n
                ? [...projectBuckets.map((b) => b.cap), unallocRemCap]
                : projectBuckets.map((b) => b.cap);
            const bucketAllocs = allocateLargestRemainder(
              targetWhole,
              allWeights,
            );

            const attributedProjectBuckets: Array<{
              readonly key: string;
              readonly weight: bigint;
            }> = [];
            let projTotalWhole = 0n;
            for (let i = 0; i < projectBuckets.length; i += 1) {
              const attr = bucketAllocs[i]!;
              if (attr > 0n) {
                attributedProjectBuckets.push({
                  key: projectBuckets[i]!.key,
                  weight: attr,
                });
                projTotalWhole = assertPgBigInt(
                  projTotalWhole + attr,
                  "projTotalWhole",
                );
              }
            }

            if (projTotalWhole > 0n) {
              const { projOpen, projRepaid } = splitOpenAndRepaid(
                projTotalWhole,
                wholeOpen,
                wholeRepaid,
              );
              pendingAttributedPools.push({
                txCtx,
                projOpen,
                projRepaid,
                pieces: computePoolAttributedPieces(
                  projRepaid,
                  wholeTxLoanEntry.repaidPieces,
                ),
                buckets: attributedProjectBuckets,
              });
            }
          }
        }
      };

      // Group actual expense parts by transaction_id for deterministic proration
      const partsByTx = new Map<string, ProjectPartDbRow[]>();
      for (const part of actualExpenseParts) {
        const partOrig = assertPgBigInt(
          BigInt(part.original_minor),
          "project part orig",
        );
        if (partOrig <= 0n) continue;
        const list = partsByTx.get(part.transaction_id!) ?? [];
        list.push(part);
        partsByTx.set(part.transaction_id!, list);
      }

      // Phase 1: Collect per-transaction pool attributions without mutating explicit refund balances
      for (const [txId, txParts] of [...partsByTx.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        const absTx = txAbsAmountMap.get(txId);
        if (absTx === undefined || absTx <= 0n) continue;

        const splitMatchedBySplitId = new Map<string, ProjectPartDbRow[]>();
        const wholeTxParts: ProjectPartDbRow[] = [];
        const fallbackSplitParts: ProjectPartDbRow[] = [];

        for (const p of txParts) {
          if (p.split_id !== null && splitLoanMap.has(p.split_id)) {
            const arr = splitMatchedBySplitId.get(p.split_id) ?? [];
            arr.push(p);
            splitMatchedBySplitId.set(p.split_id, arr);
          } else if (p.split_id === null) {
            wholeTxParts.push(p);
          } else {
            fallbackSplitParts.push(p);
          }
        }

        collectTxPoolAttributions(
          txId,
          absTx,
          splitMatchedBySplitId,
          wholeTxParts,
          fallbackSplitParts,
        );
      }

      // Phase 2: Distribute open + gross repaid conservatively across buckets, then convert ONCE
      for (let poolIdx = 0; poolIdx < pendingAttributedPools.length; poolIdx += 1) {
        const pool = pendingAttributedPools[poolIdx]!;
        distributeOpenAndRepaidAcrossBuckets(
          pool.txCtx,
          poolIdx,
          pool.projOpen,
          pool.projRepaid,
          pool.buckets,
        );
      }

      const poolGrossProj: bigint[] = pendingAttributedPools.map(() => 0n);
      const poolGrossBase: bigint[] = pendingAttributedPools.map(() => 0n);
      const assignGroupGrossToPools = (
        txCtx: TxAttributionContext,
        gk: string,
        repaidProj: bigint,
        repaidBase: bigint,
      ): void => {
        const contribs = txCtx.groupRepaidContribs.get(gk);
        if (!contribs || contribs.length === 0) return;
        if (repaidProj <= 0n && repaidBase <= 0n) return;
        const weights = contribs.map((c) => c.orig);
        const projAllocs =
          repaidProj <= 0n
            ? contribs.map(() => 0n)
            : contribs.length === 1
              ? [repaidProj]
              : allocateLargestRemainder(repaidProj, weights);
        const baseAllocs =
          repaidBase <= 0n
            ? contribs.map(() => 0n)
            : contribs.length === 1
              ? [repaidBase]
              : allocateLargestRemainder(repaidBase, weights);
        for (let i = 0; i < contribs.length; i += 1) {
          const idx = contribs[i]!.poolIdx;
          if (projAllocs[i]! > 0n) {
            poolGrossProj[idx] = assertPgBigInt(
              poolGrossProj[idx]! + projAllocs[i]!,
              "poolGrossProj",
            );
          }
          if (baseAllocs[i]! > 0n) {
            poolGrossBase[idx] = assertPgBigInt(
              poolGrossBase[idx]! + baseAllocs[i]!,
              "poolGrossBase",
            );
          }
        }
      };

      for (const txCtx of txAttributionContexts) {
        for (const [splitId, spParts] of [
          ...txCtx.splitMatchedBySplitId.entries(),
        ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
          const gk = `matched:${splitId}`;
          const conv = convertGroupOpenAndRepaid(
            spParts,
            txCtx.groupOpenOrig.get(gk) ?? 0n,
            txCtx.groupRepaidOrig.get(gk) ?? 0n,
          );
          assignGroupGrossToPools(txCtx, gk, conv.repaidProj, conv.repaidBase);
        }
        const wholeConv = convertGroupOpenAndRepaid(
          txCtx.wholeTxParts,
          txCtx.groupOpenOrig.get("whole") ?? 0n,
          txCtx.groupRepaidOrig.get("whole") ?? 0n,
        );
        assignGroupGrossToPools(
          txCtx,
          "whole",
          wholeConv.repaidProj,
          wholeConv.repaidBase,
        );
        const fbConv = convertGroupOpenAndRepaid(
          txCtx.fallbackSplitParts,
          txCtx.groupOpenOrig.get("fallback") ?? 0n,
          txCtx.groupRepaidOrig.get("fallback") ?? 0n,
        );
        assignGroupGrossToPools(
          txCtx,
          "fallback",
          fbConv.repaidProj,
          fbConv.repaidBase,
        );
      }

      // Phase 3: Deduplicate converted repayments globally by repayment transaction in project/base currency
      accumulateDedupedRepaymentsInProjectCurrency(
        pendingAttributedPools,
        poolGrossProj,
        poolGrossBase,
      );
    }
  }

  let effectiveValue = calc.value;
  let effectiveActualReceived = assertPgBigInt(
    calc.actualReceived + linkedAdditionalReceivedMinor,
    "project effective actual received",
  );
  let effectiveActualBaseReceived = assertPgBigInt(
    calc.actualBaseReceived + linkedAdditionalBaseReceivedMinor,
    "project effective actual base received",
  );
  let effectiveActualRemaining = assertPgBigInt(
    BigInt(project.budget_minor) - calc.actualSpent + effectiveActualReceived,
    "project effective actual remaining",
  );
  const effectiveAssumptions = [...calc.assumptions];
  if (
    effectiveValue !== null &&
    (linkedPersonalReceivablesMinor > 0n ||
      linkedAdditionalReceivedMinor > 0n ||
      linkedAdditionalBaseReceivedMinor > 0n)
  ) {
    // Deduplicate manual expected_refund entries per category so independent manual expected
    // refunds in other categories are NEVER lost, while same-category or uncategorized
    // duplicates are not double-counted against linked personal receivables.
    const manualExpectedByCategory = new Map<string, bigint>();
    let manualExpectedUncat = 0n;
    for (const part of partsRes.rows) {
      if (part.part_kind !== "expected_refund") continue;
      const resolved = calc.resolvedPlannedParts.get(part.id);
      if (!resolved) continue;
      if (part.category_id !== null) {
        manualExpectedByCategory.set(
          part.category_id,
          assertPgBigInt(
            (manualExpectedByCategory.get(part.category_id) ?? 0n) +
              resolved.projectMinor,
            "manualExpectedByCategory",
          ),
        );
      } else {
        manualExpectedUncat = assertPgBigInt(
          manualExpectedUncat + resolved.projectMinor,
          "manualExpectedUncat",
        );
      }
    }

    let effectiveExpected = 0n;
    let unmatchedLinkedPool = linkedOpenUncat;
    const allExpectedCats = new Set([
      ...manualExpectedByCategory.keys(),
      ...linkedOpenByCategory.keys(),
    ]);
    for (const catId of allExpectedCats) {
      const manualAmt = manualExpectedByCategory.get(catId) ?? 0n;
      const linkedAmt = linkedOpenByCategory.get(catId) ?? 0n;
      if (manualAmt > 0n && linkedAmt > 0n) {
        effectiveExpected = assertPgBigInt(
          effectiveExpected + (manualAmt >= linkedAmt ? manualAmt : linkedAmt),
          "dedup cat expected",
        );
      } else if (manualAmt > 0n) {
        effectiveExpected = assertPgBigInt(
          effectiveExpected + manualAmt,
          "independent cat manual expected",
        );
      } else if (linkedAmt > 0n) {
        unmatchedLinkedPool = assertPgBigInt(
          unmatchedLinkedPool + linkedAmt,
          "unmatchedLinkedPool",
        );
      }
    }
    effectiveExpected = assertPgBigInt(
      effectiveExpected +
        (manualExpectedUncat >= unmatchedLinkedPool
          ? manualExpectedUncat
          : unmatchedLinkedPool),
      "dedup uncat expected",
    );

    const effectiveReceived = assertPgBigInt(
      effectiveValue.received + linkedAdditionalReceivedMinor,
      "project effective received with personal settlements",
    );
    const effectiveRemaining = assertPgBigInt(
      BigInt(project.budget_minor) - effectiveValue.spent + effectiveReceived,
      "project effective remaining",
    );
    const effectiveEstimate = assertPgBigInt(
      effectiveValue.spent +
        effectiveValue.planned -
        effectiveReceived -
        effectiveExpected,
      "project effective estimate with personal receivables",
    );
    effectiveValue = {
      ...effectiveValue,
      received: effectiveReceived,
      expected: effectiveExpected,
      remaining: effectiveRemaining,
      estimate: effectiveEstimate,
    };
    effectiveActualReceived = effectiveReceived;
    effectiveActualBaseReceived = assertPgBigInt(
      calc.actualBaseReceived + linkedAdditionalBaseReceivedMinor,
      "project effective base received",
    );
    effectiveActualRemaining = effectiveRemaining;
    effectiveAssumptions.push(
      "Surfaces remaining open linked personal shared-expense receivables and non-duplicated repayments as of asOf without double-counting explicit project refunds or losing independent manual expected_refund parts",
    );
  }
  const seenFxSources = new Set<string>();
  for (const p of partsRes.rows) {
    if (p.project_fx_source && p.project_fx_as_of) {
      const day = assertIsoDay(String(p.project_fx_as_of).slice(0, 10));
      const key = `fx:${p.project_fx_source}:${day}`;
      if (!seenFxSources.has(key)) {
        seenFxSources.add(key);
        sources.push({ id: `fx:${p.project_fx_source}`, day, version: "frozen" });
      }
    }
    if (p.base_fx_source && p.base_fx_as_of) {
      const day = assertIsoDay(String(p.base_fx_as_of).slice(0, 10));
      const key = `fx:${p.base_fx_source}:${day}`;
      if (!seenFxSources.has(key)) {
        seenFxSources.add(key);
        sources.push({ id: `fx:${p.base_fx_source}`, day, version: "frozen" });
      }
    }
    if (p.scenario_fx_source) {
      const key = `scenario:${p.scenario_fx_source}`;
      if (!seenFxSources.has(key)) {
        seenFxSources.add(key);
        sources.push({
          id: `scenario:${p.scenario_fx_source}`,
          day: effectiveAsOf,
          version: "scenario",
        });
      }
    }
  }
  for (const q of calc.usedCachedQuotes) {
    const qDay = assertIsoDay(q.at.slice(0, 10));
    const key = `cached:${q.source}:${qDay}`;
    if (!seenFxSources.has(key)) {
      seenFxSources.add(key);
      sources.push({
        id: `fx:${q.source}`,
        day: qDay,
        version: "cached",
      });
    }
  }

  const report: CalculationReport<ProjectStatus> = {
    value: effectiveValue,
    period: { from: periodFrom, to: periodTo },
    currency: projectCurrency,
    complete: calc.complete,
    missing: calc.missing,
    sources,
    asOf: effectiveAsOf,
    version: PROJECT_STATUS_CALC_VERSION,
    assumptions: effectiveAssumptions,
  };

  return {
    project,
    baseCurrency: meta.baseCurrency,
    report,
    actualSummary: {
      spentMinor: calc.actualSpent,
      receivedMinor: effectiveActualReceived,
      remainingMinor: effectiveActualRemaining,
      baseSpentMinor: calc.actualBaseSpent,
      baseReceivedMinor: effectiveActualBaseReceived,
      baseCurrency: meta.baseCurrency,
    },
    linkedPersonalReceivablesMinor,
    categoryOverruns: calc.categoryOverruns.map((o) => ({
      categoryId: o.categoryId,
      categoryName: o.categoryName,
      limitMinor: o.limitMinor.toString(10),
      spentMinor: o.spentMinor.toString(10),
      receivedMinor: o.receivedMinor.toString(10),
      netSpentMinor: o.netSpentMinor.toString(10),
      plannedMinor: o.plannedMinor !== null ? o.plannedMinor.toString(10) : null,
      expectedMinor:
        o.expectedMinor !== null ? o.expectedMinor.toString(10) : null,
      overrunMinor: o.overrunMinor.toString(10),
      isOverrun: o.isOverrun,
      projectedNetMinor:
        o.projectedNetMinor !== null ? o.projectedNetMinor.toString(10) : null,
      projectedOverrunMinor:
        o.projectedOverrunMinor !== null
          ? o.projectedOverrunMinor.toString(10)
          : null,
    })),
    topExpenses: calc.topExpenses.map((e) => ({
      partId: e.partId,
      transactionId: e.transactionId,
      splitId: e.splitId,
      label: e.label,
      categoryId: e.categoryId,
      categoryName: e.categoryName,
      occurredOn: e.occurredOn,
      originalMinor: e.originalMinor.toString(10),
      originalCurrency: e.originalCurrency,
      projectMinor: e.projectMinor.toString(10),
      projectCurrency: e.projectCurrency,
      baseMinor: e.baseMinor.toString(10),
      baseCurrency: e.baseCurrency,
      projectFxSource: e.projectFxSource,
      baseFxSource: e.baseFxSource,
    })),
    limits: limitsRes.rows.map(mapProjectLimitDto),
    parts: partsRes.rows.map((row) => {
      const dto = mapProjectPartDto(row);
      if (
        (row.part_kind === "planned_expense" ||
          row.part_kind === "expected_refund") &&
        row.scenario_fx_n === null
      ) {
        const resolved = calc.resolvedPlannedParts.get(row.id);
        if (resolved) {
          if (resolved.cachedQuote) {
            const reduced = reducePositiveRatio(
              resolved.cachedQuote.value.n,
              resolved.cachedQuote.value.d,
            );
            return {
              ...dto,
              projectMinor: resolved.projectMinor.toString(10),
              projectFxN: reduced.n.toString(10),
              projectFxD: reduced.d.toString(10),
              projectFxSource: resolved.cachedQuote.source,
              projectFxAsOf: assertIsoDay(resolved.cachedQuote.at.slice(0, 10)),
            };
          }
          if (dto.projectMinor === null) {
            return {
              ...dto,
              projectMinor: resolved.projectMinor.toString(10),
            };
          }
        }
      }
      return dto;
    }),
    documents: docsRes.rows.map(mapProjectDocumentDto),
  };
}

/**
 * Produced M3v2-22 interface: computes exact 3-currency project status as a
 * `CalculationReport<ProjectStatus>` under active RLS.
 */
export async function getProjectStatus(
  tx: Tx,
  id: Id,
  asOf: Day,
  options: {
    readonly excludeTransactionIds?: readonly Id[];
    readonly excludeDocumentIds?: readonly Id[];
  } = {},
): Promise<CalculationReport<ProjectStatus>> {
  const ctx = await computeProjectStatusContext(tx, id, asOf, options);
  return ctx.report;
}

export interface AssetLinkedProjectSummary {
  readonly id: Id;
  readonly name: string;
  readonly currency: SupportedCurrency;
  readonly budgetMinor: bigint;
  readonly status: ProjectLifecycleStatus;
  readonly excludeTypical: boolean;
  readonly projectStatus: ProjectStatus;
}

/**
 * Loads all same-scope projects linked to `assetId` (`projects.asset_id`) with
 * their exact `ProjectStatus` summary for read-only evidence linking (never
 * double-counted in asset ledger costs).
 */
export async function listAssetLinkedProjects(
  tx: Tx,
  scope: { readonly workspaceId: Id; readonly scopeId: Id },
  assetId: Id,
  asOf: Day,
): Promise<readonly AssetLinkedProjectSummary[]> {
  const res = await tx.client.query<{
    id: string;
    name: string;
    currency: string;
    budget_minor: string;
    status: ProjectLifecycleStatus;
    exclude_typical: boolean;
  }>(
    `SELECT
       id,
       name,
       currency,
       budget_minor::text AS budget_minor,
       status,
       exclude_typical
     FROM public.projects
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND asset_id = $3::uuid
     ORDER BY created_at DESC, id DESC`,
    [scope.workspaceId, scope.scopeId, assetId],
  );

  const items: AssetLinkedProjectSummary[] = [];
  for (const row of res.rows) {
    const ctx = await computeProjectStatusContext(tx, row.id, asOf);
    const val: ProjectStatus = ctx.report.value ?? {
      spent: ctx.actualSummary.spentMinor,
      planned: 0n,
      received: ctx.actualSummary.receivedMinor,
      expected: 0n,
      remaining: ctx.actualSummary.remainingMinor,
      estimate: assertPgBigInt(
        ctx.actualSummary.spentMinor - ctx.actualSummary.receivedMinor,
        "project fallback estimate",
      ),
      baseSpent: ctx.actualSummary.baseSpentMinor,
    };
    items.push({
      id: row.id,
      name: row.name,
      currency: normalizeCurrency(row.currency),
      budgetMinor: assertPgBigInt(
        BigInt(row.budget_minor),
        "projects.budget_minor",
      ),
      status: row.status,
      excludeTypical: Boolean(row.exclude_typical),
      projectStatus: val,
    });
  }
  return items;
}

export async function getProjectStatusDetailed(
  tx: Tx,
  id: Id,
  asOf?: Day,
): Promise<ProjectStatusResponseDto> {
  const ctx = await computeProjectStatusContext(tx, id, asOf);
  return {
    project: mapProjectDto(ctx.project),
    report: {
      value: ctx.report.value
        ? {
            spent: ctx.report.value.spent.toString(10),
            planned: ctx.report.value.planned.toString(10),
            received: ctx.report.value.received.toString(10),
            expected: ctx.report.value.expected.toString(10),
            remaining: ctx.report.value.remaining.toString(10),
            estimate: ctx.report.value.estimate.toString(10),
            baseSpent: ctx.report.value.baseSpent.toString(10),
          }
        : null,
      period: ctx.report.period,
      currency: ctx.report.currency,
      complete: ctx.report.complete,
      missing: [...ctx.report.missing],
      sources: [...ctx.report.sources],
      asOf: ctx.report.asOf,
      version: ctx.report.version,
      assumptions: [...ctx.report.assumptions],
    },
    actualSummary: {
      spentMinor: ctx.actualSummary.spentMinor.toString(10),
      receivedMinor: ctx.actualSummary.receivedMinor.toString(10),
      remainingMinor: ctx.actualSummary.remainingMinor.toString(10),
      baseSpentMinor: ctx.actualSummary.baseSpentMinor.toString(10),
      baseReceivedMinor: ctx.actualSummary.baseReceivedMinor.toString(10),
      baseCurrency: ctx.actualSummary.baseCurrency,
    },
    linkedPersonalReceivablesMinor:
      ctx.linkedPersonalReceivablesMinor.toString(10),
    categoryOverruns: [...ctx.categoryOverruns],
    topExpenses: [...ctx.topExpenses],
    limits: [...ctx.limits],
    parts: [...ctx.parts],
    documents: [...ctx.documents],
  };
}

/**
 * Produced M3v2-22 interface: computes typical consumption spending for `period`
 * (`[from, to)`) with or without projects marked `exclude_typical = true`,
 * preserving true historical cashflow, account balances, annual totals, and
 * asset history.
 */
export async function typicalSpend(
  tx: Tx,
  view: View,
  period: Period,
  includeProjects: boolean,
): Promise<CalculationReport<bigint>> {
  const scopeIds = await visibleScopes(tx, view);
  return typicalSpendCore(tx, view, period, includeProjects, { scopeIds });
}

function serializeTypicalSpendReport(report: CalculationReport<bigint>) {
  return {
    value: report.value !== null ? report.value.toString(10) : null,
    period: report.period,
    currency: report.currency,
    complete: report.complete,
    missing: [...report.missing],
    sources: [...report.sources],
    asOf: report.asOf,
    version: report.version,
    assumptions: [...report.assumptions],
  };
}

// =============================================================================
// 5. HTTP v1 Route Registration
// =============================================================================

export function registerProjectRoutes(
  app: FastifyInstance,
  options: RegisterProjectRoutesOptions = {},
): void {
  const auditOpts = (request: FastifyRequest): ProjectAuditOptions => ({
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
    ...getRequestAuditMeta(request),
  });

  registerV1Route(app, {
    method: "GET",
    path: "/projects",
    scope: "read:budgets",
    moduleKey: "projects",
    idempotent: false,
    summary: "List visible projects and trip budgets in the active scope view",
    tags: ["projects"],
    querySchema: ListProjectsQuerySchema,
    responseSchema: ListProjectsResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const body = await runScoped((tx) => listProjects(tx, query));
      return { statusCode: 200, body };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/projects",
    scope: "write:budgets",
    moduleKey: "projects",
    idempotent: true,
    summary:
      "Create a multi-currency project or trip budget with optional category limits and same-scope asset link",
    tags: ["projects"],
    bodySchema: CreateProjectBodySchema,
    responseSchema: ProjectResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      const project = await createProject(tx!, ctx, body, auditOpts(request));
      return { statusCode: 201, body: { project } };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/projects/typical-spend",
    scope: "read:reports",
    moduleKey: "projects",
    idempotent: false,
    summary:
      "Compare typical consumption spending with and without projects marked exclude_typical=true while preserving historical cashflow",
    tags: ["projects", "analytics"],
    querySchema: TypicalSpendQuerySchema,
    responseSchema: TypicalSpendResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const view: View = parseViewParam(query.view, "all");
      const period: Period = { from: query.from, to: query.to };
      const body: TypicalSpendResponseDto = await runScoped(async (tx) => {
        const withoutExcluded = await typicalSpend(tx, view, period, false);
        const withProjects = await typicalSpend(tx, view, period, true);
        const delta =
          withProjects.value !== null && withoutExcluded.value !== null
            ? assertPgBigInt(
                withProjects.value - withoutExcluded.value,
                "excluded projects delta",
              ).toString(10)
            : null;
        return {
          view,
          period,
          baseCurrency: withoutExcluded.currency,
          withoutExcludedProjects: serializeTypicalSpendReport(withoutExcluded),
          withProjects: serializeTypicalSpendReport(withProjects),
          excludedProjectsDeltaMinor: delta,
        };
      });
      return { statusCode: 200, body };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/projects/:id",
    scope: "write:budgets",
    moduleKey: "projects",
    idempotent: true,
    summary:
      "Update project metadata, budget, status, exclude_typical flag, asset link, or category limits with optimistic revision lock",
    tags: ["projects"],
    paramsSchema: ProjectIdParamsSchema,
    bodySchema: UpdateProjectBodySchema,
    responseSchema: ProjectResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const project = await updateProject(
        tx!,
        params.id,
        body,
        ctx.user_id,
        auditOpts(request),
      );
      return { statusCode: 200, body: { project } };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/projects/:id/status",
    scope: "read:finance",
    moduleKey: "projects",
    idempotent: false,
    summary:
      "Compute 3-currency project status, provenance report, category overruns, top expenses, parts, and attached documents",
    tags: ["projects"],
    paramsSchema: ProjectIdParamsSchema,
    querySchema: ProjectStatusQuerySchema,
    responseSchema: ProjectStatusResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        getProjectStatusDetailed(tx, params.id, query.asOf),
      );
      return { statusCode: 200, body };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/projects/:id/parts",
    scope: "write:budgets",
    moduleKey: "projects",
    idempotent: true,
    summary:
      "Allocate a posted ledger transaction/split part with frozen 3-currency FX or add a planned/expected item with optional scenario FX",
    tags: ["projects"],
    paramsSchema: ProjectIdParamsSchema,
    bodySchema: CreateProjectPartBodySchema,
    responseSchema: ProjectPartResponseSchema,
    prepare: ({ params, body, withScope: runScoped }) =>
      prepareAddProjectPartFx({
        projectId: params.id,
        body,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: runScoped,
      }),
    handler: async ({ request, ctx, params, body, prepared, tx }) => {
      const part = await addProjectPart(
        tx!,
        params.id,
        body,
        prepared,
        ctx.user_id,
        auditOpts(request),
      );
      return { statusCode: 201, body: { part } };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/projects/:id/parts/:partId",
    scope: "write:budgets",
    moduleKey: "projects",
    idempotent: true,
    summary:
      "Update a planned/expected project entry or its scenario FX rate without altering historical allocations",
    tags: ["projects"],
    paramsSchema: ProjectPartIdParamsSchema,
    bodySchema: UpdateProjectPartBodySchema,
    responseSchema: ProjectPartResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const part = await updateProjectPart(
        tx!,
        params.id,
        params.partId,
        body,
        ctx.user_id,
        auditOpts(request),
      );
      return { statusCode: 200, body: { part } };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/projects/:id/parts/:partId",
    scope: "write:budgets",
    moduleKey: "projects",
    idempotent: true,
    summary: "Remove a project allocation or planned item from a project",
    tags: ["projects"],
    paramsSchema: ProjectPartIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, ctx, params, tx }) => {
      await deleteProjectPart(
        tx!,
        params.id,
        params.partId,
        ctx.user_id,
        auditOpts(request),
      );
      return { statusCode: 204 };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/projects/:id/documents",
    scope: "write:budgets",
    moduleKey: "projects",
    idempotent: true,
    summary: "Attach a same-scope ready document to a project",
    tags: ["projects"],
    paramsSchema: ProjectIdParamsSchema,
    bodySchema: AttachProjectDocumentBodySchema,
    responseSchema: ProjectDocumentResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const document = await attachProjectDocument(
        tx!,
        params.id,
        body.documentId,
        ctx.user_id,
        auditOpts(request),
      );
      return { statusCode: 201, body: { document } };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/projects/:id/documents/:documentId",
    scope: "write:budgets",
    moduleKey: "projects",
    idempotent: true,
    summary: "Detach a document link from a project",
    tags: ["projects"],
    paramsSchema: ProjectDocumentIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, ctx, params, tx }) => {
      await detachProjectDocument(
        tx!,
        params.id,
        params.documentId,
        ctx.user_id,
        auditOpts(request),
      );
      return { statusCode: 204 };
    },
  });
}
