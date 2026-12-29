import {
  type DocumentSearchFacetsDto,
  type DocumentSearchHitDto,
  type DocumentSummaryDto,
  type DocumentTypeDto,
  type DocumentWarrantyAlertDto,
  DocumentWarrantyAlertIdParamsSchema,
  DocumentWarrantyAlertResponseSchema,
  type DocumentWarrantyAlertStatusDto,
  type DocumentWarrantyAlertWindowDto,
  type DocumentWarrantyFacetsDto,
  type DocumentWarrantyFilterStatusDto,
  type DocumentWarrantyKindDto,
  EvaluateDocumentWarrantyAlertsBodySchema,
  type EvaluateDocumentWarrantyAlertsResponseDto,
  EvaluateDocumentWarrantyAlertsResponseSchema,
  type ListDocumentWarrantyAlertsQueryDto,
  ListDocumentWarrantyAlertsQuerySchema,
  type ListDocumentWarrantyAlertsResponseDto,
  ListDocumentWarrantyAlertsResponseSchema,
  type SearchDocumentsQueryDto,
  SearchDocumentsQuerySchema,
  type SearchDocumentsResponseDto,
  SearchDocumentsResponseSchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  ConflictError,
  type Ctx,
  type Day,
  diffCalendarDays,
  enabled,
  ForbiddenError,
  type Id,
  isUuid,
  NotFoundError,
  type Scope,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone } from "../accounts.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "../audit.js";
import {
  enqueue,
  getJobHandler,
  type JobHandler,
  type JobRuntime,
  registerJobHandler,
} from "../jobs.js";
import { registerV1Route } from "../routes.js";
import {
  DEFAULT_VIEW,
  parseViewParam,
  visibleScopes,
} from "../visibility.js";
import {
  DOCUMENT_REINDEX_JOB_KIND,
  refreshDocumentSearchTsv,
} from "./match.js";
import { DocumentIntegrityError } from "./store.js";

export { DOCUMENT_REINDEX_JOB_KIND };

export const DOCUMENT_INDEX_SEARCH_JOB_KIND = "documents.index_search" as const;
export const DOCUMENT_WARRANTY_ALERTS_JOB_KIND =
  "documents.warranty_alerts" as const;
export const DOCUMENT_WARRANTY_REMINDERS_JOB_KIND =
  "documents.warranty_reminders" as const;

export const DOCUMENT_WARRANTY_ALERT_WINDOWS = [30, 7] as const;

const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 100;
const MAX_MATCHED_ITEM_LABELS = 5;

export interface DocumentSearchOptions {
  readonly docType?: DocumentTypeDto;
  readonly warrantyStatus?: DocumentWarrantyFilterStatusDto;
  readonly hasWarranty?: boolean;
  readonly from?: Day;
  readonly to?: Day;
  readonly asOf?: Day;
  readonly limit?: number;
  readonly offset?: number;
  /** Optional document IDs excluded at SQL level across hits, totalCount, and facets (used by AI/MCP isolation). */
  readonly excludeDocumentIds?: readonly Id[];
}

export interface SearchArchiveDetailedOptions {
  readonly excludeDocumentIds?: readonly Id[];
}

export interface EvaluateDocumentWarrantyAlertsOptions {
  readonly asOf?: Day;
  readonly view?: View;
  readonly scopeIds?: readonly Id[];
  readonly documentId?: Id;
}

export interface RegisterDocumentSearchRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly getJobRuntime?: () => JobRuntime | null;
}

interface SafeDocumentSummaryRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly doc_type: DocumentTypeDto;
  readonly mime_type: "image/webp" | "application/pdf";
  readonly plain_size_bytes: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly plain_sha256: Buffer | null;
  readonly original_filename: string | null;
  readonly captured_on: string | null;
  readonly currency: string | null;
  readonly total_minor: string | null;
  readonly vendor_name: string | null;
  readonly notes: string | null;
  readonly warranty_until: string | null;
  readonly statutory_warranty_until: string | null;
  readonly counterparty_tax_id: string | null;
  readonly net_minor: string | null;
  readonly vat_minor: string | null;
  readonly vat_rate_bps: number | null;
  readonly source_settlement_id: string | null;
  readonly asset_id: string | null;
  readonly version: number;
  readonly revision: string;
  readonly created_at: Date | string;
  readonly rank?: number | string;
}

interface WarrantyAlertJoinedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly document_id: string;
  readonly asset_id: string | null;
  readonly doc_asset_id: string | null;
  readonly doc_type: DocumentTypeDto;
  readonly vendor_name: string | null;
  readonly original_filename: string | null;
  readonly warranty_kind: DocumentWarrantyKindDto;
  readonly due_on: string;
  readonly window_days: number;
  readonly status: DocumentWarrantyAlertStatusDto;
  readonly notified_at: Date | string;
  readonly cancelled_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function canCtxWrite(ctx: Ctx): boolean {
  return ctx.role === "owner" || ctx.role === "member";
}

function assertWriterCtx(ctx: Ctx, actionDescription: string): void {
  if (!canCtxWrite(ctx)) {
    throw new ForbiddenError(`Viewers cannot ${actionDescription}`, {
      code: "FORBIDDEN",
    });
  }
}

function buildDocumentTargetPath(documentId: Id): string {
  return `/receipts/${documentId}`;
}

async function getWorkspaceTimezone(tx: Tx): Promise<string> {
  const res = await tx.client.query<{ timezone: string }>(
    `SELECT timezone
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
  return row.timezone;
}

function mapSafeDocumentRowToSummary(
  row: SafeDocumentSummaryRow,
): DocumentSummaryDto {
  if (!row.plain_sha256 || row.plain_sha256.byteLength !== 32) {
    throw new DocumentIntegrityError("Document record is missing plain SHA-256");
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    docType: row.doc_type,
    mimeType: row.mime_type,
    plainSizeBytes: Number(row.plain_size_bytes),
    width: row.width !== null ? Number(row.width) : null,
    height: row.height !== null ? Number(row.height) : null,
    sha256Hex: Buffer.from(row.plain_sha256).toString("hex"),
    originalFilename: row.original_filename ?? null,
    capturedOn: row.captured_on ? String(row.captured_on).slice(0, 10) : null,
    currency: row.currency ?? null,
    totalMinor: row.total_minor !== null ? String(row.total_minor) : null,
    vendorName: row.vendor_name ?? null,
    notes: row.notes ?? null,
    warrantyUntil: row.warranty_until
      ? String(row.warranty_until).slice(0, 10)
      : null,
    statutoryWarrantyUntil: row.statutory_warranty_until
      ? String(row.statutory_warranty_until).slice(0, 10)
      : null,
    counterpartyTaxId: row.counterparty_tax_id ?? null,
    netMinor: row.net_minor !== null ? String(row.net_minor) : null,
    vatMinor: row.vat_minor !== null ? String(row.vat_minor) : null,
    vatRateBps: row.vat_rate_bps !== null ? Number(row.vat_rate_bps) : null,
    sourceSettlementId: row.source_settlement_id ?? null,
    assetId: row.asset_id ?? null,
    version: Number(row.version),
    revision: BigInt(row.revision ?? "1").toString(10),
    createdAt: toIsoInstant(row.created_at),
  };
}

function mapWarrantyAlertRow(
  row: WarrantyAlertJoinedRow,
  asOf: Day,
): DocumentWarrantyAlertDto {
  const windowDays = Number(row.window_days);
  if (windowDays !== 30 && windowDays !== 7) {
    throw new ValidationError(
      `Invalid document warranty alert window_days: ${String(row.window_days)}`,
      { code: "VALIDATION_ERROR" },
    );
  }
  const dueOn = assertIsoDay(String(row.due_on).slice(0, 10));
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    documentId: row.document_id,
    assetId: row.asset_id ?? row.doc_asset_id ?? null,
    docType: row.doc_type,
    vendorName: row.vendor_name ?? null,
    originalFilename: row.original_filename ?? null,
    warrantyKind: row.warranty_kind,
    dueOn,
    windowDays: windowDays as DocumentWarrantyAlertWindowDto,
    daysRemaining: diffCalendarDays(asOf, dueOn),
    status: row.status,
    targetPath: buildDocumentTargetPath(row.document_id),
    notifiedAt: toIsoInstant(row.notified_at),
    cancelledAt: row.cancelled_at ? toIsoInstant(row.cancelled_at) : null,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

// =============================================================================
// 1. Pure Calendar Warranty Window Calculation (UTC-only, zero DST drift)
// =============================================================================

/**
 * Computes which reminder window (`30` or `7`) applies for `dueOn` as of `asOf`:
 * - `8 <= daysRemaining <= 30` -> `30`
 * - `0 <= daysRemaining <= 7`  -> `7`
 * - otherwise (`daysRemaining < 0` or `daysRemaining > 30`) -> `null`
 *
 * Uses pure UTC `YYYY-MM-DD` calendar math (`diffCalendarDays`) so February-end
 * warranties in both non-leap (28th) and leap (29th) years trigger strictly
 * once per window with zero timezone/DST drift.
 */
export function computeWarrantyAlertWindow(
  dueOn: Day,
  asOf: Day,
): DocumentWarrantyAlertWindowDto | null {
  const safeDue = assertIsoDay(dueOn);
  const safeAsOf = assertIsoDay(asOf);
  const daysRemaining = diffCalendarDays(safeAsOf, safeDue);
  if (daysRemaining < 0 || daysRemaining > 30) {
    return null;
  }
  if (daysRemaining <= 7) {
    return 7;
  }
  return 30;
}

// =============================================================================
// 2. PostgreSQL `simple` FTS & Zero-Leakage Scoped Search
// =============================================================================

interface BuiltSearchWhere {
  readonly sql: string;
  readonly params: unknown[];
  readonly queryParamIndex: number | null;
}

function buildWarrantyStatusPredicate(
  warrantyStatus: DocumentWarrantyFilterStatusDto | undefined,
  asOfParamRef: string,
): string | null {
  switch (warrantyStatus) {
    case "active":
      return `((d.warranty_until IS NOT NULL AND d.warranty_until >= ${asOfParamRef}::date) OR (d.statutory_warranty_until IS NOT NULL AND d.statutory_warranty_until >= ${asOfParamRef}::date))`;
    case "expiring_30":
      return `((d.warranty_until IS NOT NULL AND d.warranty_until BETWEEN ${asOfParamRef}::date AND (${asOfParamRef}::date + 30)) OR (d.statutory_warranty_until IS NOT NULL AND d.statutory_warranty_until BETWEEN ${asOfParamRef}::date AND (${asOfParamRef}::date + 30)))`;
    case "expiring_7":
      return `((d.warranty_until IS NOT NULL AND d.warranty_until BETWEEN ${asOfParamRef}::date AND (${asOfParamRef}::date + 7)) OR (d.statutory_warranty_until IS NOT NULL AND d.statutory_warranty_until BETWEEN ${asOfParamRef}::date AND (${asOfParamRef}::date + 7)))`;
    case "expired":
      return `((d.warranty_until IS NOT NULL OR d.statutory_warranty_until IS NOT NULL) AND (d.warranty_until IS NULL OR d.warranty_until < ${asOfParamRef}::date) AND (d.statutory_warranty_until IS NULL OR d.statutory_warranty_until < ${asOfParamRef}::date))`;
    default:
      return null;
  }
}

function buildSearchWhereClause(params: {
  readonly scopeIds: readonly Id[];
  readonly trimmedQuery: string;
  readonly asOf: Day;
  readonly docType?: DocumentTypeDto;
  readonly warrantyStatus?: DocumentWarrantyFilterStatusDto;
  readonly hasWarranty?: boolean;
  readonly from?: Day;
  readonly to?: Day;
  readonly excludeDocumentIds?: readonly Id[];
}): BuiltSearchWhere {
  const values: unknown[] = [[...params.scopeIds]];
  const clauses: string[] = [
    "d.scope_id = ANY($1::uuid[])",
    "d.status = 'ready'",
    "d.deleted_at IS NULL",
    "d.staging_state = 'committed'",
  ];

  if (params.excludeDocumentIds && params.excludeDocumentIds.length > 0) {
    const excluded = [...new Set(params.excludeDocumentIds)];
    values.push(excluded);
    clauses.push(`NOT (d.id = ANY($${values.length}::uuid[]))`);
  }

  let queryParamIndex: number | null = null;
  if (params.trimmedQuery.length > 0) {
    values.push(params.trimmedQuery);
    queryParamIndex = values.length;
    clauses.push(`d.search_tsv @@ plainto_tsquery('simple', $${queryParamIndex}::text)`);
  }

  if (params.docType !== undefined) {
    values.push(params.docType);
    clauses.push(`d.doc_type = $${values.length}::text`);
  }

  if (params.hasWarranty === true) {
    clauses.push(
      "(d.warranty_until IS NOT NULL OR d.statutory_warranty_until IS NOT NULL)",
    );
  } else if (params.hasWarranty === false) {
    clauses.push(
      "(d.warranty_until IS NULL AND d.statutory_warranty_until IS NULL)",
    );
  }

  if (params.warrantyStatus && params.warrantyStatus !== "all") {
    values.push(params.asOf);
    const asOfRef = `$${values.length}`;
    const predicate = buildWarrantyStatusPredicate(params.warrantyStatus, asOfRef);
    if (predicate) {
      clauses.push(predicate);
    }
  }

  if (params.from !== undefined) {
    values.push(assertIsoDay(params.from));
    clauses.push(
      `COALESCE(d.captured_on, (d.created_at AT TIME ZONE 'UTC')::date) >= $${values.length}::date`,
    );
  }

  if (params.to !== undefined) {
    values.push(assertIsoDay(params.to));
    clauses.push(
      `COALESCE(d.captured_on, (d.created_at AT TIME ZONE 'UTC')::date) <= $${values.length}::date`,
    );
  }

  return {
    sql: clauses.join(" AND "),
    params: values,
    queryParamIndex,
  };
}

/**
 * Brief domain interface: `search(tx: Tx, text: string, view: View): Promise<Id[]>`.
 *
 * Executes PostgreSQL `simple` full-text search against `public.documents.search_tsv`
 * strictly narrowed to `visibleScopes(tx, view)` and `status = 'ready' AND deleted_at IS NULL`.
 * Never leaks hits, counts, or suggestions from another member's private scope.
 */
export async function search(
  tx: Tx,
  text: string,
  view: View = DEFAULT_VIEW,
  options: DocumentSearchOptions = {},
): Promise<Id[]> {
  const safeView = parseViewParam(view, DEFAULT_VIEW);
  const scopeIds = await visibleScopes(tx, safeView);
  if (scopeIds.length === 0) {
    return [];
  }

  const trimmedQuery = typeof text === "string" ? text.trim() : "";
  const asOf = options.asOf
    ? assertIsoDay(options.asOf)
    : getTodayInTimeZone(await getWorkspaceTimezone(tx));

  if (options.from && options.to && options.from > options.to) {
    throw new ValidationError("to date must be on or after from date", {
      code: "VALIDATION_ERROR",
    });
  }

  const limit = Math.max(
    1,
    Math.min(MAX_SEARCH_LIMIT, Math.trunc(options.limit ?? DEFAULT_SEARCH_LIMIT)),
  );
  const offset = Math.max(0, Math.min(10_000, Math.trunc(options.offset ?? 0)));

  const where = buildSearchWhereClause({
    scopeIds,
    trimmedQuery,
    asOf,
    ...(options.docType !== undefined ? { docType: options.docType } : {}),
    ...(options.warrantyStatus !== undefined
      ? { warrantyStatus: options.warrantyStatus }
      : {}),
    ...(options.hasWarranty !== undefined
      ? { hasWarranty: options.hasWarranty }
      : {}),
    ...(options.from !== undefined ? { from: options.from } : {}),
    ...(options.to !== undefined ? { to: options.to } : {}),
    ...(options.excludeDocumentIds !== undefined
      ? { excludeDocumentIds: options.excludeDocumentIds }
      : {}),
  });

  const orderBySql =
    where.queryParamIndex !== null
      ? `ts_rank_cd(d.search_tsv, plainto_tsquery('simple', $${where.queryParamIndex}::text)) DESC, d.captured_on DESC NULLS LAST, d.created_at DESC, d.id DESC`
      : `d.captured_on DESC NULLS LAST, d.created_at DESC, d.id DESC`;

  const sqlParams = [...where.params, limit, offset];
  const limitIdx = where.params.length + 1;
  const offsetIdx = where.params.length + 2;

  const res = await tx.client.query<{ id: string }>(
    `SELECT d.id
     FROM public.documents AS d
     WHERE ${where.sql}
     ORDER BY ${orderBySql}
     LIMIT $${limitIdx}::integer
     OFFSET $${offsetIdx}::integer`,
    sqlParams,
  );

  return res.rows.map((r) => r.id);
}

/**
 * Full archive search returning visible hits, total visible count, and strictly
 * visible doc-type & warranty facets computed ONLY over `visibleScopes(tx, view)`
 * and `status = 'ready' AND deleted_at IS NULL`. Never selects or exposes
 * `storage_key`, cryptographic envelope columns, or raw `search_tsv`.
 */
export async function searchArchiveDetailed(
  tx: Tx,
  ctx: Ctx,
  query: SearchDocumentsQueryDto = {},
  internalOptions: SearchArchiveDetailedOptions = {},
): Promise<SearchDocumentsResponseDto> {
  const safeView = parseViewParam(query.view, DEFAULT_VIEW);
  const trimmedQuery = typeof query.q === "string" ? query.q.trim() : "";
  const timezone = await getWorkspaceTimezone(tx);
  const asOf = query.asOf
    ? assertIsoDay(query.asOf)
    : getTodayInTimeZone(timezone);
  const moduleEnabled = await enabled(tx, "receipts_invoices");
  const canWrite = canCtxWrite(ctx);

  const scopeIds = await visibleScopes(tx, safeView);
  const emptyFacets: DocumentSearchFacetsDto = {
    receipt: 0,
    invoice: 0,
    bill: 0,
  };
  const emptyWarrantyFacets: DocumentWarrantyFacetsDto = {
    active: 0,
    expiring30: 0,
    expiring7: 0,
    expired: 0,
  };

  if (scopeIds.length === 0) {
    return {
      view: safeView,
      query: trimmedQuery,
      asOf,
      moduleEnabled,
      canWrite,
      totalCount: 0,
      facets: emptyFacets,
      warrantyFacets: emptyWarrantyFacets,
      items: [],
    };
  }

  const hasWarranty =
    query.hasWarranty === "true"
      ? true
      : query.hasWarranty === "false"
        ? false
        : undefined;
  const limit = Math.max(
    1,
    Math.min(MAX_SEARCH_LIMIT, Math.trunc(query.limit ?? DEFAULT_SEARCH_LIMIT)),
  );
  const offset = Math.max(0, Math.min(10_000, Math.trunc(query.offset ?? 0)));

  const excludeDocumentIds = internalOptions.excludeDocumentIds;
  const mainWhere = buildSearchWhereClause({
    scopeIds,
    trimmedQuery,
    asOf,
    ...(query.docType !== undefined ? { docType: query.docType } : {}),
    ...(query.warrantyStatus !== undefined
      ? { warrantyStatus: query.warrantyStatus }
      : {}),
    ...(hasWarranty !== undefined ? { hasWarranty } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
    ...(excludeDocumentIds !== undefined ? { excludeDocumentIds } : {}),
  });

  // 1. Total visible hit count for the active filters
  const countRes = await tx.client.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM public.documents AS d
     WHERE ${mainWhere.sql}`,
    mainWhere.params,
  );
  const totalCount = Number.parseInt(countRes.rows[0]?.total ?? "0", 10);

  // 2. Visible doc-type facets (computed strictly over visibleScopes + active text/date/warranty filters)
  const docTypeFacetWhere = buildSearchWhereClause({
    scopeIds,
    trimmedQuery,
    asOf,
    ...(query.warrantyStatus !== undefined
      ? { warrantyStatus: query.warrantyStatus }
      : {}),
    ...(hasWarranty !== undefined ? { hasWarranty } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
    ...(excludeDocumentIds !== undefined ? { excludeDocumentIds } : {}),
  });
  const docTypeFacetsRes = await tx.client.query<{
    doc_type: DocumentTypeDto;
    cnt: string;
  }>(
    `SELECT d.doc_type, COUNT(*)::text AS cnt
     FROM public.documents AS d
     WHERE ${docTypeFacetWhere.sql}
     GROUP BY d.doc_type`,
    docTypeFacetWhere.params,
  );
  const facets: { receipt: number; invoice: number; bill: number } = {
    receipt: 0,
    invoice: 0,
    bill: 0,
  };
  for (const row of docTypeFacetsRes.rows) {
    const n = Number.parseInt(row.cnt, 10);
    if (row.doc_type === "receipt") facets.receipt = n;
    else if (row.doc_type === "invoice") facets.invoice = n;
    else if (row.doc_type === "bill") facets.bill = n;
  }

  // 3. Visible warranty-status facets (computed strictly over visibleScopes + active text/date/docType filters)
  const warrantyFacetWhere = buildSearchWhereClause({
    scopeIds,
    trimmedQuery,
    asOf,
    ...(query.docType !== undefined ? { docType: query.docType } : {}),
    ...(hasWarranty !== undefined ? { hasWarranty } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
    ...(excludeDocumentIds !== undefined ? { excludeDocumentIds } : {}),
  });
  const wfParams = [...warrantyFacetWhere.params, asOf];
  const wfAsOfIdx = `$${wfParams.length}`;
  const warrantyFacetsRes = await tx.client.query<{
    active_cnt: string;
    expiring30_cnt: string;
    expiring7_cnt: string;
    expired_cnt: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE ${buildWarrantyStatusPredicate("active", wfAsOfIdx)})::text AS active_cnt,
       COUNT(*) FILTER (WHERE ${buildWarrantyStatusPredicate("expiring_30", wfAsOfIdx)})::text AS expiring30_cnt,
       COUNT(*) FILTER (WHERE ${buildWarrantyStatusPredicate("expiring_7", wfAsOfIdx)})::text AS expiring7_cnt,
       COUNT(*) FILTER (WHERE ${buildWarrantyStatusPredicate("expired", wfAsOfIdx)})::text AS expired_cnt
     FROM public.documents AS d
     WHERE ${warrantyFacetWhere.sql}`,
    wfParams,
  );
  const wfRow = warrantyFacetsRes.rows[0];
  const warrantyFacets: DocumentWarrantyFacetsDto = {
    active: Number.parseInt(wfRow?.active_cnt ?? "0", 10),
    expiring30: Number.parseInt(wfRow?.expiring30_cnt ?? "0", 10),
    expiring7: Number.parseInt(wfRow?.expiring7_cnt ?? "0", 10),
    expired: Number.parseInt(wfRow?.expired_cnt ?? "0", 10),
  };

  if (totalCount === 0) {
    return {
      view: safeView,
      query: trimmedQuery,
      asOf,
      moduleEnabled,
      canWrite,
      totalCount: 0,
      facets,
      warrantyFacets,
      items: [],
    };
  }

  // 4. Paginated safe document rows (strictly excluding storage_key & crypto columns)
  const rankExpr =
    mainWhere.queryParamIndex !== null
      ? `ts_rank_cd(d.search_tsv, plainto_tsquery('simple', $${mainWhere.queryParamIndex}::text))::double precision`
      : `0::double precision`;
  const orderBySql =
    mainWhere.queryParamIndex !== null
      ? `ts_rank_cd(d.search_tsv, plainto_tsquery('simple', $${mainWhere.queryParamIndex}::text)) DESC, d.captured_on DESC NULLS LAST, d.created_at DESC, d.id DESC`
      : `d.captured_on DESC NULLS LAST, d.created_at DESC, d.id DESC`;

  const pageParams = [...mainWhere.params, limit, offset];
  const limitIdx = mainWhere.params.length + 1;
  const offsetIdx = mainWhere.params.length + 2;

  const docsRes = await tx.client.query<SafeDocumentSummaryRow>(
    `SELECT
       d.id, d.workspace_id, d.scope_id, d.owner_user_id, d.visibility,
       d.doc_type, d.mime_type,
       d.plain_size_bytes::text AS plain_size_bytes,
       d.width, d.height,
       d.plain_sha256,
       d.original_filename,
       to_char(d.captured_on, 'YYYY-MM-DD') AS captured_on,
       d.currency,
       d.total_minor::text AS total_minor,
       d.vendor_name,
       d.notes,
       to_char(d.warranty_until, 'YYYY-MM-DD') AS warranty_until,
       to_char(d.statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until,
       d.counterparty_tax_id,
       d.net_minor::text AS net_minor,
       d.vat_minor::text AS vat_minor,
       d.vat_rate_bps,
       d.source_settlement_id,
       d.asset_id,
       d.version,
       d.revision::text AS revision,
       d.created_at,
       ${rankExpr} AS rank
     FROM public.documents AS d
     WHERE ${mainWhere.sql}
     ORDER BY ${orderBySql}
     LIMIT $${limitIdx}::integer
     OFFSET $${offsetIdx}::integer`,
    pageParams,
  );

  const docIds = docsRes.rows.map((r) => r.id);
  const itemCountByDoc = new Map<string, number>();
  const matchedLabelsByDoc = new Map<string, string[]>();
  const fallbackLabelsByDoc = new Map<string, string[]>();
  const activeAlertsByDoc = new Map<string, number>();

  if (docIds.length > 0) {
    const itemsRes =
      trimmedQuery.length > 0
        ? await tx.client.query<{
            document_id: string;
            label: string;
            is_match: boolean;
          }>(
            `SELECT
               ri.document_id,
               ri.label,
               (
                 to_tsvector('simple', concat_ws(' ', ri.label, COALESCE(ri.notes, '')))
                 @@ plainto_tsquery('simple', $3::text)
               ) AS is_match
             FROM public.receipt_items AS ri
             WHERE ri.scope_id = ANY($1::uuid[])
               AND ri.document_id = ANY($2::uuid[])
             ORDER BY ri.document_id ASC, is_match DESC, ri.line_no ASC, ri.id ASC`,
            [scopeIds, docIds, trimmedQuery],
          )
        : await tx.client.query<{
            document_id: string;
            label: string;
            is_match: boolean;
          }>(
            `SELECT
               ri.document_id,
               ri.label,
               false AS is_match
             FROM public.receipt_items AS ri
             WHERE ri.scope_id = ANY($1::uuid[])
               AND ri.document_id = ANY($2::uuid[])
             ORDER BY ri.document_id ASC, ri.line_no ASC, ri.id ASC`,
            [scopeIds, docIds],
          );

    for (const row of itemsRes.rows) {
      itemCountByDoc.set(
        row.document_id,
        (itemCountByDoc.get(row.document_id) ?? 0) + 1,
      );
      if (row.is_match) {
        const list = matchedLabelsByDoc.get(row.document_id) ?? [];
        if (list.length < MAX_MATCHED_ITEM_LABELS) {
          list.push(row.label);
          matchedLabelsByDoc.set(row.document_id, list);
        }
      }
      const fallback = fallbackLabelsByDoc.get(row.document_id) ?? [];
      if (fallback.length < MAX_MATCHED_ITEM_LABELS) {
        fallback.push(row.label);
        fallbackLabelsByDoc.set(row.document_id, fallback);
      }
    }

    const alertsCountRes = await tx.client.query<{
      document_id: string;
      active_count: number;
    }>(
      `SELECT
         document_id,
         COUNT(*)::integer AS active_count
       FROM public.document_warranty_alerts
       WHERE scope_id = ANY($1::uuid[])
         AND document_id = ANY($2::uuid[])
         AND status = 'active'
       GROUP BY document_id`,
      [scopeIds, docIds],
    );
    for (const row of alertsCountRes.rows) {
      activeAlertsByDoc.set(row.document_id, Number(row.active_count));
    }
  }

  const items: DocumentSearchHitDto[] = docsRes.rows.map((row) => {
    const summary = mapSafeDocumentRowToSummary(row);
    const matched = matchedLabelsByDoc.get(row.id);
    const labels =
      matched && matched.length > 0
        ? matched
        : (fallbackLabelsByDoc.get(row.id) ?? []);
    const rawRank = Number(row.rank ?? 0);
    return {
      document: summary,
      rank: Number.isFinite(rawRank) && rawRank >= 0 ? rawRank : 0,
      itemCount: itemCountByDoc.get(row.id) ?? 0,
      matchedItems: labels,
      warrantyDaysRemaining: summary.warrantyUntil
        ? diffCalendarDays(asOf, summary.warrantyUntil)
        : null,
      statutoryWarrantyDaysRemaining: summary.statutoryWarrantyUntil
        ? diffCalendarDays(asOf, summary.statutoryWarrantyUntil)
        : null,
      activeAlertCount: activeAlertsByDoc.get(row.id) ?? 0,
      targetPath: buildDocumentTargetPath(summary.id),
    };
  });

  return {
    view: safeView,
    query: trimmedQuery,
    asOf,
    moduleEnabled,
    canWrite,
    totalCount,
    facets,
    warrantyFacets,
    items,
  };
}

// =============================================================================
// 3. 30/7-Day Warranty & Statutory Rękojmia Alerts Evaluation & Lifecycle
// =============================================================================

const WARRANTY_ALERT_SELECT_SQL = `
  SELECT
    a.id,
    a.workspace_id,
    a.scope_id,
    a.owner_user_id,
    a.visibility,
    a.document_id,
    a.asset_id,
    d.asset_id AS doc_asset_id,
    d.doc_type,
    d.vendor_name,
    d.original_filename,
    a.warranty_kind,
    to_char(a.due_on, 'YYYY-MM-DD') AS due_on,
    a.window_days,
    a.status,
    a.notified_at,
    a.cancelled_at,
    a.created_at,
    a.updated_at,
    a.revision::text AS revision
  FROM public.document_warranty_alerts AS a
  JOIN public.documents AS d
    ON d.workspace_id = a.workspace_id
   AND d.scope_id = a.scope_id
   AND d.id = a.document_id
`;

/**
 * Idempotently evaluates 30-day and 7-day warranty (`warranty_until`) and
 * statutory guarantee (`statutory_warranty_until`) reminders for visible ready
 * documents.
 *
 * Locking & concurrency invariants:
 * - Acquires canonical `FOR SHARE` lock on `public.documents` (`ORDER BY id ASC`)
 *   BEFORE reading or mutating `public.document_warranty_alerts`, eliminating
 *   AB-BA deadlocks with `updateDocumentMetadata()` and `revokeAndDeleteDocument()`
 *   and preventing READ COMMITTED alert resurrection on deleted/modified docs.
 * - Deduplicates via `ON CONFLICT (workspace_id, scope_id, document_id, warranty_kind, due_on, window_days) DO NOTHING`
 *   so every `(document, kind, due_on, window)` produces strictly 1 alert.
 */
export async function evaluateDocumentWarrantyAlerts(
  tx: Tx,
  ctx: Ctx,
  options: EvaluateDocumentWarrantyAlertsOptions = {},
): Promise<EvaluateDocumentWarrantyAlertsResponseDto> {
  assertWriterCtx(ctx, "evaluate document warranty alerts");

  if (options.documentId !== undefined && !isUuid(options.documentId)) {
    throw new ValidationError("Invalid documentId: expected UUID", {
      code: "INVALID_DOCUMENT_ID",
    });
  }

  const timezone = await getWorkspaceTimezone(tx);
  const evaluatedAsOf = options.asOf
    ? assertIsoDay(options.asOf)
    : getTodayInTimeZone(timezone);

  const moduleEnabled = await enabled(tx, "receipts_invoices");
  if (!moduleEnabled) {
    return {
      evaluatedAsOf,
      moduleEnabled: false,
      cancelledStaleCount: 0,
      insertedAlerts: [],
    };
  }

  const scopeIds = options.scopeIds
    ? [...options.scopeIds]
    : await visibleScopes(tx, parseViewParam(options.view, DEFAULT_VIEW));

  if (scopeIds.length === 0) {
    return {
      evaluatedAsOf,
      moduleEnabled: true,
      cancelledStaleCount: 0,
      insertedAlerts: [],
    };
  }

  const targetDocumentId = options.documentId ?? null;

  // 0. Canonical FOR SHARE lock on target documents in deterministic ORDER BY id ASC
  const lockedDocsRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    status: "pending" | "ready" | "revoked" | "deleted";
    deleted_at: Date | string | null;
    warranty_until: string | null;
    statutory_warranty_until: string | null;
    asset_id: string | null;
  }>(
    `SELECT
       d.id,
       d.workspace_id,
       d.scope_id,
       d.owner_user_id,
       d.visibility,
       d.status,
       d.deleted_at,
       to_char(d.warranty_until, 'YYYY-MM-DD') AS warranty_until,
       to_char(d.statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until,
       d.asset_id
     FROM public.documents AS d
     WHERE d.scope_id = ANY($1::uuid[])
       AND d.staging_state = 'committed'
       AND ($2::uuid IS NULL OR d.id = $2::uuid)
       AND (
         d.warranty_until IS NOT NULL
         OR d.statutory_warranty_until IS NOT NULL
         OR EXISTS (
           SELECT 1
           FROM public.document_warranty_alerts AS a
           WHERE a.workspace_id = d.workspace_id
             AND a.scope_id = d.scope_id
             AND a.document_id = d.id
             AND a.status IN ('active', 'acknowledged')
         )
       )
     ORDER BY d.id ASC
     FOR SHARE`,
    [scopeIds, targetDocumentId],
  );

  // 1. Cancel any stale active or acknowledged alerts (deleted/non-ready doc or changed/cleared warranty date)
  const staleRes = await tx.client.query<{ id: string }>(
    `SELECT a.id
     FROM public.document_warranty_alerts AS a
     JOIN public.documents AS d
       ON d.workspace_id = a.workspace_id
      AND d.scope_id = a.scope_id
      AND d.id = a.document_id
     WHERE a.scope_id = ANY($1::uuid[])
       AND ($2::uuid IS NULL OR a.document_id = $2::uuid)
       AND a.status IN ('active', 'acknowledged')
       AND (
         d.status <> 'ready'
         OR d.deleted_at IS NOT NULL
         OR (
           a.warranty_kind = 'warranty'
           AND (d.warranty_until IS NULL OR a.due_on IS DISTINCT FROM d.warranty_until)
         )
         OR (
           a.warranty_kind = 'statutory'
           AND (d.statutory_warranty_until IS NULL OR a.due_on IS DISTINCT FROM d.statutory_warranty_until)
         )
       )
     ORDER BY a.id ASC
     FOR UPDATE OF a`,
    [scopeIds, targetDocumentId],
  );

  const staleIds = staleRes.rows.map((r) => r.id);
  if (staleIds.length > 0) {
    await tx.client.query(
      `UPDATE public.document_warranty_alerts
       SET status = 'cancelled',
           cancelled_at = COALESCE(cancelled_at, now()),
           updated_at = now(),
           revision = revision + 1
       WHERE id = ANY($1::uuid[])
         AND status IN ('active', 'acknowledged')`,
      [staleIds],
    );
  }

  // 2. Insert deduplicated 30d / 7d alerts strictly for ready, non-deleted documents
  const insertedIds: string[] = [];
  for (const doc of lockedDocsRes.rows) {
    if (doc.status !== "ready" || doc.deleted_at !== null) {
      continue;
    }

    const candidates: ReadonlyArray<
      readonly [DocumentWarrantyKindDto, string | null]
    > = [
      ["warranty", doc.warranty_until],
      ["statutory", doc.statutory_warranty_until],
    ];

    for (const [kind, rawDue] of candidates) {
      if (!rawDue) continue;
      const dueOn = assertIsoDay(String(rawDue).slice(0, 10));
      const windowDays = computeWarrantyAlertWindow(dueOn, evaluatedAsOf);
      if (windowDays === null) continue;

      const ins = await tx.client.query<{ id: string }>(
        `INSERT INTO public.document_warranty_alerts (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           document_id,
           asset_id,
           warranty_kind,
           due_on,
           window_days,
           status,
           notified_at
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           $5::uuid,
           $9::uuid,
           $6::text,
           $7::date,
           $8::integer,
           'active',
           now()
         )
         ON CONFLICT (workspace_id, scope_id, document_id, warranty_kind, due_on, window_days)
         DO NOTHING
         RETURNING id`,
        [
          doc.workspace_id,
          doc.scope_id,
          doc.owner_user_id,
          doc.visibility,
          doc.id,
          kind,
          dueOn,
          windowDays,
          doc.asset_id,
        ],
      );
      if (ins.rows[0]?.id) {
        insertedIds.push(ins.rows[0].id);
      }
    }
  }

  let insertedAlerts: DocumentWarrantyAlertDto[] = [];
  if (insertedIds.length > 0) {
    const loaded = await tx.client.query<WarrantyAlertJoinedRow>(
      `${WARRANTY_ALERT_SELECT_SQL}
       WHERE a.id = ANY($1::uuid[])
       ORDER BY a.due_on ASC, a.window_days ASC, a.id ASC`,
      [insertedIds],
    );
    insertedAlerts = loaded.rows.map((r) =>
      mapWarrantyAlertRow(r, evaluatedAsOf),
    );
  }

  return {
    evaluatedAsOf,
    moduleEnabled: true,
    cancelledStaleCount: staleIds.length,
    insertedAlerts,
  };
}

/**
 * Lists visible warranty & statutory guarantee alerts strictly within
 * `visibleScopes(tx, view)` for ready, non-deleted documents (never returns
 * cancelled alerts or alerts for deleted/invisible documents). Remains readable
 * even when `receipts_invoices` module is disabled.
 */
export async function listDocumentWarrantyAlerts(
  tx: Tx,
  ctx: Ctx,
  query: ListDocumentWarrantyAlertsQueryDto = {},
): Promise<ListDocumentWarrantyAlertsResponseDto> {
  const safeView = parseViewParam(query.view, DEFAULT_VIEW);
  const timezone = await getWorkspaceTimezone(tx);
  const asOf = query.asOf
    ? assertIsoDay(query.asOf)
    : getTodayInTimeZone(timezone);
  const includeAcknowledged = query.includeAcknowledged === "true";
  const moduleEnabled = await enabled(tx, "receipts_invoices");
  const canWrite = canCtxWrite(ctx);

  const scopeIds = await visibleScopes(tx, safeView);
  if (scopeIds.length === 0) {
    return {
      view: safeView,
      asOf,
      moduleEnabled,
      canWrite,
      alerts: [],
    };
  }

  const res = await tx.client.query<WarrantyAlertJoinedRow>(
    `${WARRANTY_ALERT_SELECT_SQL}
     WHERE a.scope_id = ANY($1::uuid[])
       AND d.status = 'ready'
       AND d.deleted_at IS NULL
       AND (
         a.status = 'active'
         OR ($2::boolean AND a.status = 'acknowledged')
       )
     ORDER BY a.due_on ASC, a.window_days ASC, a.id ASC`,
    [scopeIds, includeAcknowledged],
  );

  return {
    view: safeView,
    asOf,
    moduleEnabled,
    canWrite,
    alerts: res.rows.map((row) => mapWarrantyAlertRow(row, asOf)),
  };
}

/**
 * Idempotently acknowledges an `'active'` document warranty alert in a visible
 * writable scope. Rejects viewers (403), deleted/invisible documents (404), and
 * cancelled alerts (409).
 */
export async function acknowledgeDocumentWarrantyAlert(
  tx: Tx,
  ctx: Ctx,
  alertId: Id,
  asOfOverride?: Day,
): Promise<{
  readonly alert: DocumentWarrantyAlertDto;
  readonly scope: Scope;
}> {
  assertWriterCtx(ctx, "acknowledge document warranty alerts");
  if (!isUuid(alertId)) {
    throw new NotFoundError("Document warranty alert not found", {
      code: "NOT_FOUND",
    });
  }

  const timezone = await getWorkspaceTimezone(tx);
  const asOf = asOfOverride
    ? assertIsoDay(asOfOverride)
    : getTodayInTimeZone(timezone);

  // Canonical lock order: lock parent public.documents FOR SHARE before locking
  // public.document_warranty_alerts FOR UPDATE (prevents AB-BA deadlock with
  // updateDocumentMetadata / revokeAndDeleteDocument).
  const refRes = await tx.client.query<{ document_id: string }>(
    `SELECT document_id
     FROM public.document_warranty_alerts
     WHERE id = $1::uuid
     LIMIT 1`,
    [alertId],
  );
  const refDocId = refRes.rows[0]?.document_id;
  if (!refDocId) {
    throw new NotFoundError("Document warranty alert not found", {
      code: "NOT_FOUND",
    });
  }

  const docLockRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.documents
     WHERE id = $1::uuid
       AND status = 'ready'
       AND deleted_at IS NULL
       AND staging_state = 'committed'
     FOR SHARE`,
    [refDocId],
  );
  if (docLockRes.rows.length === 0) {
    throw new NotFoundError("Document warranty alert not found", {
      code: "NOT_FOUND",
    });
  }

  const lockedRes = await tx.client.query<WarrantyAlertJoinedRow>(
    `${WARRANTY_ALERT_SELECT_SQL}
     WHERE a.id = $1::uuid
       AND d.status = 'ready'
       AND d.deleted_at IS NULL
       AND d.staging_state = 'committed'
     FOR UPDATE OF a`,
    [alertId],
  );
  const row = lockedRes.rows[0];
  if (!row) {
    throw new NotFoundError("Document warranty alert not found", {
      code: "NOT_FOUND",
    });
  }
  if (row.status === "cancelled") {
    throw new ConflictError(
      "Cancelled warranty alert cannot be acknowledged",
      { code: "WARRANTY_ALERT_CANCELLED" },
    );
  }

  if (row.status === "active") {
    await tx.client.query(
      `UPDATE public.document_warranty_alerts
       SET status = 'acknowledged',
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
         AND status = 'active'`,
      [row.workspace_id, row.scope_id, row.id],
    );
  }

  const reloadedRes = await tx.client.query<WarrantyAlertJoinedRow>(
    `${WARRANTY_ALERT_SELECT_SQL}
     WHERE a.id = $1::uuid
     LIMIT 1`,
    [row.id],
  );
  const reloaded = reloadedRes.rows[0]!;
  const scope: Scope = {
    workspace_id: reloaded.workspace_id,
    scope_id: reloaded.scope_id,
    owner_user_id: reloaded.owner_user_id,
    visibility: reloaded.visibility,
  };

  return {
    alert: mapWarrantyAlertRow(reloaded, asOf),
    scope,
  };
}

// =============================================================================
// 4. Durable M2-04 Background Jobs (Reindex & Scheduled Warranty Evaluation)
// =============================================================================

export async function reindexDocumentSearchTsv(
  tx: Tx,
  documentId: Id,
): Promise<boolean> {
  if (!isUuid(documentId)) {
    return false;
  }

  const res = await tx.client.query<{
    workspace_id: string;
    scope_id: string;
    status: "pending" | "ready" | "revoked" | "deleted";
    deleted_at: Date | string | null;
  }>(
    `SELECT workspace_id, scope_id, status, deleted_at
     FROM public.documents
     WHERE id = $1::uuid
     FOR UPDATE`,
    [documentId],
  );
  const row = res.rows[0];
  if (!row || row.status !== "ready" || row.deleted_at !== null) {
    return false;
  }

  await refreshDocumentSearchTsv(tx, row.workspace_id, row.scope_id, documentId);
  return true;
}

export async function enqueueDocumentReindex(
  tx: Tx,
  scope: Scope,
  documentId: Id,
  effectWindow: string,
  options: { readonly runtime?: JobRuntime | null } = {},
): Promise<void> {
  await enqueue(DOCUMENT_REINDEX_JOB_KIND, documentId, effectWindow, {
    tx,
    scope,
    moduleKey: "receipts_invoices",
    ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
  });
}

export async function enqueueDocumentWarrantyAlerts(
  tx: Tx,
  scope: Scope,
  asOf: Day,
  options: { readonly runtime?: JobRuntime | null } = {},
): Promise<void> {
  const safeAsOf = assertIsoDay(asOf);
  await enqueue(DOCUMENT_WARRANTY_ALERTS_JOB_KIND, scope.scope_id, safeAsOf, {
    tx,
    scope,
    moduleKey: "receipts_invoices",
    ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
  });
}

/**
 * M2-04 durable background job handler for `documents.reindex` (and catalog
 * alias `documents.index_search`). Enforces `receipts_invoices` module gate,
 * writer roles (`owner`/`member`), and live membership `epoch` via M2-04 `runJob`.
 */
export function createDocumentReindexJobHandler(): JobHandler<void> {
  return {
    moduleKey: "receipts_invoices",
    allowedRoles: ["owner", "member"],
    commit: async (tx, exec) => {
      await reindexDocumentSearchTsv(tx, exec.resourceId);
    },
  };
}

/**
 * M2-04 durable background job handler for `documents.warranty_alerts` (and
 * catalog alias `documents.warranty_reminders`). Evaluates 30/7-day warranty &
 * rękojmia reminders idempotently inside the atomic `tresorium_worker` tx.
 */
export function createDocumentWarrantyAlertsJobHandler(): JobHandler<void> {
  return {
    moduleKey: "receipts_invoices",
    allowedRoles: ["owner", "member"],
    commit: async (tx, exec) => {
      const timezone = await getWorkspaceTimezone(tx);
      const maybeDay = exec.effectWindow.trim().slice(0, 10);
      const asOf = /^\d{4}-\d{2}-\d{2}$/.test(maybeDay)
        ? assertIsoDay(maybeDay)
        : getTodayInTimeZone(timezone);
      await evaluateDocumentWarrantyAlerts(tx, exec.ctx, {
        asOf,
        scopeIds: [exec.scope.scope_id],
      });
    },
  };
}

// =============================================================================
// 5. HTTP v1 Routes & Post-Commit Audit Logging
// =============================================================================

function schedulePostCommitAudit(
  tx: Tx,
  options: RegisterDocumentSearchRoutesOptions,
  request: FastifyRequest,
  params: {
    readonly actor: Id;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  const rawUa = request.headers["user-agent"];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  const ip = sanitizeAuditIp(request.ip);
  const userAgent = sanitizeAuditUserAgent(ua);

  const emit = async () => {
    try {
      await audit(
        {
          actor: params.actor,
          action: params.action,
          result: params.result,
          ip,
          userAgent,
          at: new Date().toISOString(),
          scope: params.scope ?? null,
        },
        options.auditDb ? { db: options.auditDb } : {},
      );
    } catch {
      // Post-commit audit logging must never break committed responses
    }
  };

  const registered = registerAfterCommit(tx, emit);
  if (!registered) {
    void emit();
  }
}

export function registerDocumentSearchRoutes(
  app: FastifyInstance,
  options: RegisterDocumentSearchRoutesOptions = {},
): void {
  // Register durable M2-04 worker handlers for document reindexing and warranty alerts
  const reindexHandler = createDocumentReindexJobHandler();
  if (!getJobHandler(DOCUMENT_REINDEX_JOB_KIND)) {
    registerJobHandler(DOCUMENT_REINDEX_JOB_KIND, reindexHandler);
  }
  if (!getJobHandler(DOCUMENT_INDEX_SEARCH_JOB_KIND)) {
    registerJobHandler(DOCUMENT_INDEX_SEARCH_JOB_KIND, reindexHandler);
  }

  const warrantyHandler = createDocumentWarrantyAlertsJobHandler();
  if (!getJobHandler(DOCUMENT_WARRANTY_ALERTS_JOB_KIND)) {
    registerJobHandler(DOCUMENT_WARRANTY_ALERTS_JOB_KIND, warrantyHandler);
  }
  if (!getJobHandler(DOCUMENT_WARRANTY_REMINDERS_JOB_KIND)) {
    registerJobHandler(DOCUMENT_WARRANTY_REMINDERS_JOB_KIND, warrantyHandler);
  }

  // 1. GET /api/v1/documents/search (readable even when receipts_invoices disabled)
  registerV1Route(app, {
    method: "GET",
    path: "/documents/search",
    scope: "read:receipts",
    idempotent: false,
    summary:
      "Full-text search visible archive documents using PostgreSQL simple dictionary with doc-type, date, and warranty filters without leaking private counts",
    tags: ["documents"],
    querySchema: SearchDocumentsQuerySchema,
    responseSchema: SearchDocumentsResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        searchArchiveDetailed(tx, ctx, query),
      );
      return {
        statusCode: 200,
        body,
      };
    },
  });

  // 2. GET /api/v1/documents/warranty-alerts (readable even when receipts_invoices disabled)
  registerV1Route(app, {
    method: "GET",
    path: "/documents/warranty-alerts",
    scope: "read:receipts",
    idempotent: false,
    summary:
      "List active (and optionally acknowledged) 30-day and 7-day warranty and statutory guarantee alerts in active scope view with authorized document deep links",
    tags: ["documents"],
    querySchema: ListDocumentWarrantyAlertsQuerySchema,
    responseSchema: ListDocumentWarrantyAlertsResponseSchema,
    handler: async ({ ctx, query, withScope: runScoped }) => {
      const body = await runScoped((tx) =>
        listDocumentWarrantyAlerts(tx, ctx, query),
      );
      return {
        statusCode: 200,
        body,
      };
    },
  });

  // 3. POST /api/v1/documents/warranty-alerts/evaluate (write:receipts + module gate + idempotent)
  registerV1Route(app, {
    method: "POST",
    path: "/documents/warranty-alerts/evaluate",
    scope: "write:receipts",
    moduleKey: "receipts_invoices",
    idempotent: true,
    summary:
      "Idempotently evaluate 30-day and 7-day warranty and statutory guarantee alert windows for visible ready documents and cancel stale alerts",
    tags: ["documents"],
    bodySchema: EvaluateDocumentWarrantyAlertsBodySchema,
    responseSchema: EvaluateDocumentWarrantyAlertsResponseSchema,
    handler: async ({ request, ctx, body, tx }) => {
      const result = await evaluateDocumentWarrantyAlerts(tx!, ctx, {
        ...(body.asOf !== undefined ? { asOf: body.asOf } : {}),
        ...(body.view !== undefined ? { view: body.view } : {}),
        ...(body.documentId !== undefined
          ? { documentId: body.documentId }
          : {}),
      });
      schedulePostCommitAudit(tx!, options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_WARRANTY_ALERTS_EVALUATE,
        result: "success",
      });
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  // 4. POST /api/v1/documents/warranty-alerts/:id/acknowledge (write:receipts + module gate + idempotent)
  registerV1Route(app, {
    method: "POST",
    path: "/documents/warranty-alerts/:id/acknowledge",
    scope: "write:receipts",
    moduleKey: "receipts_invoices",
    idempotent: true,
    summary:
      "Acknowledge an active document warranty or statutory guarantee reminder alert",
    tags: ["documents"],
    paramsSchema: DocumentWarrantyAlertIdParamsSchema,
    responseSchema: DocumentWarrantyAlertResponseSchema,
    handler: async ({ request, ctx, params, tx }) => {
      const { alert, scope } = await acknowledgeDocumentWarrantyAlert(
        tx!,
        ctx,
        params.id,
      );
      schedulePostCommitAudit(tx!, options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_WARRANTY_ALERT_ACKNOWLEDGE,
        result: "success",
        scope,
      });
      return {
        statusCode: 200,
        body: { alert },
      };
    },
  });
}
