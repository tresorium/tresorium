import path from "node:path";
import {
  API_PREFIX,
  type DocumentMatchCandidateDto,
  type DocumentSummaryDto,
  type DocumentTypeDto,
  type PostTresoReceiptStageResponseDto,
  PostTresoReceiptStageResponseSchema,
  ReceiptStageAiPolicySchema,
  ReceiptStageQuerySchema,
  type SanitizeDocumentFieldsDto,
  SanitizeDocumentFieldsSchema,
  validateInput,
  validateOutput,
  ViewSchema,
  z,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertNoForbiddenCardKeys,
  assertPgBigInt,
  type BankRow,
  type Ctx,
  type Day,
  DomainError,
  enabled,
  ForbiddenError,
  type Id,
  type Instant,
  normalizeCurrency,
  NotFoundError,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  type View,
  type Visibility,
  type WorkspaceKind,
} from "@tresorium/core";
import { normalizeFingerprintText } from "@tresorium/core/reconcile";
import { classify, loadActiveScopeRules } from "@tresorium/core/rules";
import { type ScopeDb, type Tx, withScope } from "@tresorium/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { authorize } from "../access.js";
import { getTodayInTimeZone, resolveTargetScope } from "../accounts.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "../audit.js";
import type { AiFetchOptions } from "../documents/aiTransport.js";
import {
  extractStagedDocumentForTreso,
  type LocalAiAdapterProfile,
  type TresoStagedDocumentOcrResult,
} from "../documents/extract.js";
import {
  DocumentIngestError,
  MAX_DOCUMENT_BYTES,
  sanitize,
  type SanitizedDocument,
  type SanitizedOutputMime,
} from "../documents/ingest.js";
import { suggestDetailed } from "../documents/match.js";
import {
  type DocumentStorageBackend,
  loadReadyDocumentRow,
  mapDocumentRowToSummary,
  put,
  revokeAndDeleteDocument,
} from "../documents/store.js";
import {
  assertWorkspaceWritable,
  withStorageQuotaLock,
} from "../entitlements.js";
import {
  getV1RuntimeContext,
  registerV1CustomRouteMetadata,
} from "../routes.js";
import type { KekKeyring } from "../vault.js";
import {
  readActiveMembershipEpoch,
  rejectForeignScopeOverride,
} from "../visibility.js";
import { createPendingActionProposal } from "./actionRegistry.js";
import {
  enforceTresoRateLimit,
  type TresoRateLimitConfig,
} from "./localRoutes.js";

const RECENT_UNLINKED_LOOKBACK_DAYS = 14;
const MAX_STAGE_CANDIDATES = 5;

const TRESO_STAGE_EXTRA_FIELDS = new Set(["view", "skipOcr", "noAi", "aiPolicy"]);

const BoolFlagSchema = z.enum(["true", "false", "1", "0"]);

const ReceiptStageExtraFieldsSchema = z.strictObject({
  view: ViewSchema.optional(),
  skipOcr: BoolFlagSchema.optional(),
  noAi: BoolFlagSchema.optional(),
  aiPolicy: ReceiptStageAiPolicySchema.optional(),
});

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".jpg",
  ".jpeg",
  ".jpe",
  ".png",
  ".webp",
]);

export interface RegisterReceiptStageRouteOptions {
  readonly scopePool?: ScopeDb;
  readonly keyring?: KekKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly documentBufferDir?: string;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly localAiOrigin?: string;
  readonly localAiProfile?: LocalAiAdapterProfile;
  readonly aiFetchOptions?: Partial<
    Pick<
      AiFetchOptions,
      "dnsLookup" | "tlsCa" | "testDialOverride" | "connectTlsSocket" | "timeoutMs"
    >
  >;
  readonly now?: () => Instant;
  readonly rateLimits?: TresoRateLimitConfig;
}

interface ParsedReceiptStageMultipart {
  readonly sanitized: SanitizedDocument;
  readonly fields: SanitizeDocumentFieldsDto;
  readonly extraFields: z.infer<typeof ReceiptStageExtraFieldsSchema>;
  readonly uploadedFilename: string | null;
}

interface WorkspaceStageMeta {
  readonly kind: WorkspaceKind;
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
  readonly country: string;
}

interface ActiveScopeAccountRow {
  readonly id: string;
  readonly kind: string;
  readonly currency: string;
  readonly name: string;
}

function parseBoolFlag(raw: string | undefined): boolean {
  return raw === "true" || raw === "1";
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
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

async function emitStageDocumentAudit(
  options: RegisterReceiptStageRouteOptions,
  request: FastifyRequest,
  params: {
    readonly actor: Id;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): Promise<void> {
  if (!options.auditDb && !options.auditEnabled) return;
  const meta = getRequestAuditMeta(request);
  try {
    await audit(
      {
        actor: params.actor,
        action: AUDIT_ACTIONS.DOCUMENT_UPLOAD,
        result: params.result,
        ip: meta.auditIp,
        userAgent: meta.auditUserAgent,
        at: new Date().toISOString(),
        scope: params.scope ?? null,
      },
      options.auditDb ? { db: options.auditDb } : {},
    );
  } catch {
    // Best-effort post-commit audit must never break committed responses
  }
}

function isMultipartSizeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code =
    "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  const statusCode =
    "statusCode" in err &&
    typeof (err as { statusCode?: unknown }).statusCode === "number"
      ? (err as { statusCode: number }).statusCode
      : 0;
  return code === "FST_REQ_FILE_TOO_LARGE" || statusCode === 413;
}

function assertFilenameCompatibleWithOutputMime(
  filename: string,
  outputMime: SanitizedOutputMime,
): void {
  const base = path.posix.basename(filename.trim().replace(/\\/g, "/"));
  const ext = path.posix.extname(base).toLowerCase();
  if (ext.length === 0) return;
  if (outputMime === "application/pdf") {
    if (ext !== ".pdf") {
      throw new DocumentIngestError(
        "File extension does not match actual binary file signature",
        { statusCode: 422, code: "SPOOFED_FILE_TYPE" },
      );
    }
    return;
  }
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw new DocumentIngestError(
      "File extension does not match actual binary file signature",
      { statusCode: 422, code: "SPOOFED_FILE_TYPE" },
    );
  }
}

/**
 * Hardened multipart/form-data parser for `POST /api/v1/treso/receipt-stage`,
 * mirroring `parseDocumentMultipartUpload` (single `file` part, strict plain-text
 * fields, immediate card-secret & scope-override rejection, EXIF-stripped WebP /
 * validated PDF via `sanitize()`) while additionally accepting `view`, `skipOcr`,
 * and `noAi` form fields alongside `SanitizeDocumentFieldsSchema`.
 */
async function parseReceiptStageMultipart(
  request: FastifyRequest,
): Promise<ParsedReceiptStageMultipart> {
  if (!request.isMultipart()) {
    throw new DocumentIngestError(
      "Expected multipart/form-data receipt upload",
      { statusCode: 415, code: "UNSUPPORTED_MEDIA_TYPE" },
    );
  }

  const rawStandardFields: Record<string, string> = {};
  const rawExtraFields: Record<string, string> = {};
  const seenFieldNames = new Set<string>();
  let sanitized: SanitizedDocument | null = null;
  let uploadedFilename: string | null = null;

  try {
    const parts = request.parts({
      limits: {
        fileSize: MAX_DOCUMENT_BYTES,
        files: 1,
        fields: 20,
        fieldNameSize: 64,
        fieldSize: 4096,
        parts: 22,
      },
    });

    for await (const part of parts) {
      if (part.type === "field") {
        const fieldName = part.fieldname;

        if (typeof part.value !== "string") {
          rejectForeignScopeOverride({ [fieldName]: part.value });
          assertNoForbiddenCardKeys({ [fieldName]: part.value });
          throw new ValidationError(
            "Multipart form fields must be plain text strings",
            { code: "VALIDATION_ERROR" },
          );
        }

        const fieldVal = part.value;
        rejectForeignScopeOverride({ [fieldName]: fieldVal });
        assertNoForbiddenCardKeys({ [fieldName]: fieldVal });
        assertNoCardSecretsInText(fieldVal, fieldName);

        if (part.fieldnameTruncated || part.valueTruncated) {
          throw new ValidationError(
            "Multipart form field exceeds maximum allowed length",
            { code: "VALIDATION_ERROR" },
          );
        }

        if (seenFieldNames.has(fieldName)) {
          throw new ValidationError(
            "Duplicate multipart form field is not allowed",
            { code: "VALIDATION_ERROR" },
          );
        }
        seenFieldNames.add(fieldName);

        const trimmed = fieldVal.trim();
        if (trimmed.length > 0) {
          if (TRESO_STAGE_EXTRA_FIELDS.has(fieldName)) {
            rawExtraFields[fieldName] = trimmed;
          } else {
            rawStandardFields[fieldName] = fieldVal;
          }
        }
      } else {
        if (part.fieldname !== "file" || sanitized !== null) {
          part.file.resume();
          rejectForeignScopeOverride({ [part.fieldname]: "" });
          assertNoForbiddenCardKeys({ [part.fieldname]: "" });
          throw new ValidationError(
            "Upload must contain a single multipart 'file' part",
            { code: "VALIDATION_ERROR" },
          );
        }

        uploadedFilename = part.filename || null;
        if (uploadedFilename) {
          try {
            assertNoCardSecretsInText(uploadedFilename, "originalFilename");
          } catch (err) {
            part.file.resume();
            throw err;
          }
        }

        sanitized = await sanitize(part.file, {
          declaredFilename: uploadedFilename,
          declaredMime: part.mimetype,
        });
      }
    }
  } catch (err) {
    sanitized?.stream.destroy();
    if (err instanceof DomainError) {
      throw err;
    }
    if (isMultipartSizeError(err)) {
      throw new DocumentIngestError(
        `Document exceeds maximum allowed size of ${MAX_DOCUMENT_BYTES} bytes`,
        { statusCode: 413, code: "DOCUMENT_TOO_LARGE", cause: err },
      );
    }
    throw new ValidationError("Invalid multipart upload request", {
      code: "VALIDATION_ERROR",
      cause: err,
    });
  }

  if (sanitized === null) {
    throw new DocumentIngestError("No document file was uploaded", {
      statusCode: 422,
      code: "DOCUMENT_EMPTY",
    });
  }

  let fields: SanitizeDocumentFieldsDto;
  let extraFields: z.infer<typeof ReceiptStageExtraFieldsSchema>;
  try {
    fields = validateInput(SanitizeDocumentFieldsSchema, rawStandardFields);
    extraFields = validateInput(ReceiptStageExtraFieldsSchema, rawExtraFields);
    if (fields.originalFilename) {
      assertFilenameCompatibleWithOutputMime(
        fields.originalFilename,
        sanitized.mime,
      );
    }
  } catch (err) {
    sanitized.stream.destroy();
    throw err;
  }

  return {
    sanitized,
    fields,
    extraFields,
    uploadedFilename,
  };
}

async function loadWorkspaceStageMeta(tx: Tx): Promise<WorkspaceStageMeta> {
  const res = await tx.client.query<{
    kind: WorkspaceKind;
    base_currency: string;
    timezone: string;
    country: string;
  }>(
    `SELECT kind, base_currency, timezone, country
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
    kind: row.kind,
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: row.timezone,
    country: row.country,
  };
}

function resolveStagingTargetVisibility(params: {
  readonly view: View;
  readonly requestedVisibility: Visibility | undefined;
  readonly workspaceKind: WorkspaceKind;
}): Visibility {
  if (params.view === "mine") {
    if (params.requestedVisibility === "shared") {
      throw new ValidationError(
        "View 'mine' restricts receipt staging to private scope",
        { code: "SCOPE_MISMATCH" },
      );
    }
    return "private";
  }
  if (params.view === "ours") {
    if (params.requestedVisibility === "private") {
      throw new ValidationError(
        "View 'ours' restricts receipt staging to shared scope",
        { code: "SCOPE_MISMATCH" },
      );
    }
    return "shared";
  }
  if (params.requestedVisibility !== undefined) {
    return params.requestedVisibility;
  }
  return params.workspaceKind === "household" ? "shared" : "private";
}

async function loadRecentUnlinkedSameScopeTransactions(
  tx: Tx,
  params: {
    readonly scopeId: Id;
    readonly currency: SupportedCurrency;
    readonly today: Day;
    readonly excludeDocumentId: Id;
    readonly limit: number;
  },
): Promise<DocumentMatchCandidateDto[]> {
  const res = await tx.client.query<{
    id: string;
    account_id: string;
    booked_on: string;
    occurred_on: string | null;
    amount_minor: string;
    currency: string;
    payee: string;
    title: string;
    day_distance: number;
    total_allocated_minor: string;
    other_allocated_minor: string;
  }>(
    `SELECT
       t.id,
       t.account_id,
       to_char(t.booked_on, 'YYYY-MM-DD') AS booked_on,
       to_char(t.occurred_on, 'YYYY-MM-DD') AS occurred_on,
       t.amount_minor::text AS amount_minor,
       t.currency,
       t.payee,
       t.title,
       ABS($3::date - t.booked_on)::integer AS day_distance,
       COALESCE(alloc.total_allocated_minor, 0)::text AS total_allocated_minor,
       COALESCE(alloc.other_allocated_minor, 0)::text AS other_allocated_minor
     FROM public.transactions AS t
     LEFT JOIN LATERAL (
       SELECT
         COALESCE(SUM(l.allocated_minor), 0)::bigint AS total_allocated_minor,
         COALESCE(
           SUM(
             CASE
               WHEN l.document_id = $4::uuid THEN 0
               ELSE l.allocated_minor
             END
           ),
           0
         )::bigint AS other_allocated_minor
       FROM public.document_transaction_links AS l
       WHERE l.workspace_id = t.workspace_id
         AND l.scope_id = t.scope_id
         AND l.transaction_id = t.id
     ) AS alloc ON true
     WHERE t.scope_id = $1::uuid
       AND t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.posting_kind = 'ordinary'
       AND t.amount_minor < 0
       AND t.currency = $2::text
       AND t.booked_on BETWEEN ($3::date - $5::integer) AND $3::date
       AND (ABS(t.amount_minor) - COALESCE(alloc.other_allocated_minor, 0)) > 0
       AND NOT EXISTS (
         SELECT 1
         FROM public.transfer_pairs AS tp
         JOIN public.transactions AS lt
           ON lt.workspace_id = tp.workspace_id
          AND lt.scope_id = tp.scope_id
          AND lt.id = tp.left_transaction_id
          AND lt.status = 'posted'
          AND lt.voided_at IS NULL
         JOIN public.transactions AS rt
           ON rt.workspace_id = tp.workspace_id
          AND rt.scope_id = tp.scope_id
          AND rt.id = tp.right_transaction_id
          AND rt.status = 'posted'
          AND rt.voided_at IS NULL
         WHERE tp.workspace_id = t.workspace_id
           AND tp.scope_id = t.scope_id
           AND tp.status = 'confirmed'
           AND (tp.left_transaction_id = t.id OR tp.right_transaction_id = t.id)
       )
     ORDER BY t.booked_on DESC, t.created_at DESC, t.id DESC
     LIMIT $6::integer`,
    [
      params.scopeId,
      params.currency,
      params.today,
      params.excludeDocumentId,
      RECENT_UNLINKED_LOOKBACK_DAYS,
      params.limit,
    ],
  );

  return res.rows.map((row) => {
    const txAbs = absBigInt(BigInt(row.amount_minor));
    const allocated = BigInt(row.total_allocated_minor);
    const remaining = txAbs > allocated ? txAbs - allocated : 0n;
    return {
      transactionId: row.id,
      accountId: row.account_id,
      bookedOn: assertIsoDay(row.booked_on),
      occurredOn: row.occurred_on ? assertIsoDay(row.occurred_on) : null,
      amountMinor: BigInt(row.amount_minor).toString(10),
      currency: normalizeCurrency(row.currency),
      payee: row.payee,
      title: row.title,
      dayDistance: Number(row.day_distance),
      allocatedMinor: allocated.toString(10),
      remainingUnallocatedMinor: remaining.toString(10),
      alreadyLinkedToDocument: false,
    };
  });
}

async function pickPreferredActiveScopeAccount(
  tx: Tx,
  scopeId: Id,
  preferredCurrency: SupportedCurrency | null,
  requireExactCurrency: boolean,
): Promise<ActiveScopeAccountRow | null> {
  const res = await tx.client.query<ActiveScopeAccountRow>(
    `SELECT id, kind, currency, name
     FROM public.accounts
     WHERE scope_id = $1::uuid
       AND archived_at IS NULL
     ORDER BY
       CASE
         WHEN $2::text IS NOT NULL AND currency = $2::text THEN 0
         ELSE 1
       END ASC,
       CASE kind
         WHEN 'checking' THEN 0
         WHEN 'cash' THEN 1
         WHEN 'credit_card' THEN 2
         WHEN 'savings' THEN 3
         ELSE 4
       END ASC,
       created_at ASC,
       id ASC`,
    [scopeId, preferredCurrency],
  );
  if (res.rows.length === 0) return null;
  if (requireExactCurrency && preferredCurrency !== null) {
    const exact = res.rows.find(
      (acc) => normalizeCurrency(acc.currency) === preferredCurrency,
    );
    return exact ?? null;
  }
  return res.rows[0]!;
}

function rankStrongMatchCandidatesByVendor(
  candidates: readonly DocumentMatchCandidateDto[],
  vendor: string | null,
): DocumentMatchCandidateDto[] {
  if (!vendor || vendor.trim().length === 0 || candidates.length <= 1) {
    return [...candidates];
  }
  const needle = normalizeFingerprintText(vendor);
  if (needle.length === 0) return [...candidates];
  return [...candidates].sort((a, b) => {
    const aText = normalizeFingerprintText(`${a.payee} ${a.title}`);
    const bText = normalizeFingerprintText(`${b.payee} ${b.title}`);
    const aHits = aText.includes(needle) ? 0 : 1;
    const bHits = bText.includes(needle) ? 0 : 1;
    if (aHits !== bHits) return aHits - bHits;
    return a.dayDistance - b.dayDistance;
  });
}

function buildProposalTitleAndRationale(params: {
  readonly vendor: string | null;
  readonly docType: DocumentTypeDto;
  readonly commitMode: "create_transaction" | "link_existing" | "archive_only";
  readonly ocr: TresoStagedDocumentOcrResult;
}): { readonly title: string; readonly rationale: string } {
  const baseLabel =
    params.docType === "invoice"
      ? "Invoice"
      : params.docType === "bill"
        ? "Bill"
        : "Receipt";
  const rawTitle = params.vendor
    ? `${baseLabel}: ${params.vendor}`
    : `Staged ${baseLabel.toLowerCase()}`;
  const title = rawTitle.slice(0, 200);

  let rationale: string;
  if (params.ocr.ocrUsed) {
    rationale =
      params.commitMode === "link_existing"
        ? "OCR extracted receipt details and matched an existing same-scope transaction; confirm to link and archive."
        : "OCR extracted receipt details; review fields and confirm to commit.";
  } else if (params.ocr.warningCode !== null) {
    rationale =
      "Document staged safely; automatic OCR was unavailable so review or link to a recent transaction manually.";
  } else {
    rationale =
      "Document staged locally without AI; enter details or link to a recent same-scope transaction.";
  }

  return { title, rationale };
}

export function registerReceiptStageRoute(
  app: FastifyInstance,
  options: RegisterReceiptStageRouteOptions = {},
): void {
  const fullPath = `${API_PREFIX}/treso/receipt-stage`;
  const summary =
    "Sanitize, encrypt, and stage a receipt/invoice/PDF for Treso chat (optional Vision OCR outside DB locks when consent_receipt_ocr is enabled) and emit a pending propose_receipt_commit card";

  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/treso/receipt-stage",
    fullPath,
    scope: "write:receipts",
    authMode: "session_only",
    moduleKey: "receipts_invoices",
    idempotent: false,
    requestContentType: "multipart/form-data",
    querySchema: ReceiptStageQuerySchema,
    bodySchema: SanitizeDocumentFieldsSchema,
    responseSchema: PostTresoReceiptStageResponseSchema,
    responseContentType: "application/json",
    summary,
    tags: ["ai", "documents"],
  });

  app.route({
    method: "POST",
    url: fullPath,
    config: {
      v1OpenApi: {
        method: "POST",
        fullPath,
        scope: "write:receipts",
        authMode: "session_only",
        moduleKey: "receipts_invoices",
        idempotent: false,
        requestContentType: "multipart/form-data",
        querySchema: ReceiptStageQuerySchema,
        bodySchema: SanitizeDocumentFieldsSchema,
        responseSchema: PostTresoReceiptStageResponseSchema,
        responseContentType: "application/json",
        summary,
        tags: ["ai", "documents"],
      },
    },
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);

      const ctx: Ctx = await authorize(request, "write:receipts", {
        requireSessionOnly: true,
      });
      rejectForeignScopeOverride(request.query);
      assertNoForbiddenCardKeys(request.query);

      const v1Runtime = getV1RuntimeContext(app);
      const grant = v1Runtime.entitlementProvider
        ? await assertWorkspaceWritable(
            ctx.workspace_id,
            v1Runtime.entitlementProvider,
            options.now
              ? new Date(options.now())
              : v1Runtime.now
                ? new Date(v1Runtime.now())
                : undefined,
          )
        : null;

      enforceTresoRateLimit(ctx, "receipt_stage", options.rateLimits);

      const query = validateInput(ReceiptStageQuerySchema, request.query);

      const moduleIsEnabled = await withScope(
        ctx,
        (tx) => enabled(tx, "receipts_invoices"),
        options.scopePool ? { pool: options.scopePool } : {},
      );
      if (!moduleIsEnabled) {
        throw new ForbiddenError(
          "Module 'receipts_invoices' is disabled for this workspace",
          { code: "MODULE_DISABLED" },
        );
      }

      const parsed = await parseReceiptStageMultipart(request);
      const { sanitized, fields, extraFields, uploadedFilename } = parsed;

      if (
        query.view !== undefined &&
        extraFields.view !== undefined &&
        query.view !== extraFields.view
      ) {
        sanitized.stream.destroy();
        throw new ValidationError("Conflicting view parameters", {
          code: "VALIDATION_ERROR",
        });
      }
      if (
        query.visibility !== undefined &&
        fields.visibility !== undefined &&
        query.visibility !== fields.visibility
      ) {
        sanitized.stream.destroy();
        throw new ValidationError("Conflicting visibility parameters", {
          code: "VALIDATION_ERROR",
        });
      }

      if (
        query.aiPolicy !== undefined &&
        extraFields.aiPolicy !== undefined &&
        query.aiPolicy !== extraFields.aiPolicy
      ) {
        sanitized.stream.destroy();
        throw new ValidationError("Conflicting aiPolicy parameters", {
          code: "VALIDATION_ERROR",
        });
      }

      const effectiveView: View = extraFields.view ?? query.view ?? "all";
      const requestedVisibility: Visibility | undefined =
        fields.visibility ?? query.visibility;
      const effectiveAiPolicy = extraFields.aiPolicy ?? query.aiPolicy;
      const explicitNoAiOrSkip =
        parseBoolFlag(extraFields.skipOcr) ||
        parseBoolFlag(extraFields.noAi) ||
        parseBoolFlag(query.skipOcr) ||
        parseBoolFlag(query.noAi);
      if (effectiveAiPolicy === "allow_ocr" && explicitNoAiOrSkip) {
        sanitized.stream.destroy();
        throw new ValidationError(
          "Conflicting aiPolicy and skipOcr/noAi parameters",
          { code: "VALIDATION_ERROR" },
        );
      }
      // Fail-closed: default to "local_only" unless caller explicitly requests aiPolicy="allow_ocr"
      const resolvedAiPolicy: "local_only" | "allow_ocr" =
        effectiveAiPolicy === "allow_ocr" && !explicitNoAiOrSkip
          ? "allow_ocr"
          : "local_only";
      const skipOcr = resolvedAiPolicy !== "allow_ocr";

      const vatRateBpsNum =
        fields.vatRateBps !== undefined
          ? Number.parseInt(fields.vatRateBps, 10)
          : null;

      let normalizedFieldTotalMinorBig: bigint | null = null;
      try {
        if (fields.totalMinor !== undefined) {
          const parsedTotal = absBigInt(
            assertPgBigInt(BigInt(fields.totalMinor), "totalMinor"),
          );
          if (parsedTotal > 0n) {
            normalizedFieldTotalMinorBig = parsedTotal;
          }
        }
        if (
          fields.vatMinor !== undefined &&
          assertPgBigInt(BigInt(fields.vatMinor), "vatMinor") < 0n
        ) {
          throw new ValidationError("vatMinor must be non-negative", {
            code: "VALIDATION_ERROR",
          });
        }
      } catch (err) {
        sanitized.stream.destroy();
        throw err;
      }
      const normalizedFieldTotalMinorStr: string | null =
        normalizedFieldTotalMinorBig !== null
          ? normalizedFieldTotalMinorBig.toString(10)
          : null;

      // Step A: Short scoped DB write TX — encrypt & persist document with stagingState: "staged"
      let staged: {
        readonly docId: Id;
        readonly document: DocumentSummaryDto;
        readonly targetScope: Scope;
        readonly workspaceMeta: WorkspaceStageMeta;
        readonly pinnedEpoch: bigint;
      };
      try {
        staged = await withStorageQuotaLock(
          {
            ...(v1Runtime.bootstrapDb
              ? { bootstrapDb: v1Runtime.bootstrapDb }
              : {}),
            ...(grant?.ownerUserId ? { ownerUserId: grant.ownerUserId } : {}),
            incomingBytes: BigInt(sanitized.sizeBytes),
            limitBytes: grant?.limits.storageBytes ?? null,
          },
          () =>
            withScope(
              ctx,
              async (tx) => {
                if (!(await enabled(tx, "receipts_invoices"))) {
                  throw new ForbiddenError(
                    "Module 'receipts_invoices' is disabled for this workspace",
                    { code: "MODULE_DISABLED" },
                  );
                }
                const pinnedEpoch = await readActiveMembershipEpoch(tx);
                const workspaceMeta = await loadWorkspaceStageMeta(tx);
                const targetVisibility = resolveStagingTargetVisibility({
                  view: effectiveView,
                  requestedVisibility,
                  workspaceKind: workspaceMeta.kind,
                });
                const targetScope = await resolveTargetScope(
                  tx,
                  ctx,
                  targetVisibility,
                );

                const docId = await put(tx, targetScope, sanitized.stream, {
                  ...(options.documentStorage
                    ? { storage: options.documentStorage }
                    : {}),
                  ...(options.keyring ? { keyring: options.keyring } : {}),
                  stagingState: "staged",
                  docType: fields.docType ?? "receipt",
                  originalFilename:
                    fields.originalFilename ?? uploadedFilename ?? null,
                  capturedOn: fields.capturedOn ?? null,
                  currency: fields.currency ?? null,
                  totalMinor: normalizedFieldTotalMinorStr,
                  vendorName: fields.vendorName ?? null,
                  notes: fields.notes ?? null,
                  warrantyUntil: fields.warrantyUntil ?? null,
                  statutoryWarrantyUntil: fields.statutoryWarrantyUntil ?? null,
                  counterpartyTaxId: fields.counterpartyTaxId ?? null,
                  netMinor: fields.netMinor ?? null,
                  vatMinor: fields.vatMinor ?? null,
                  vatRateBps: vatRateBpsNum,
                  uploadedByUserId: ctx.user_id,
                  preSanitized: {
                    mime: sanitized.mime,
                    ...(sanitized.width !== undefined
                      ? { width: sanitized.width }
                      : {}),
                    ...(sanitized.height !== undefined
                      ? { height: sanitized.height }
                      : {}),
                    sizeBytes: sanitized.sizeBytes,
                    sha256: sanitized.sha256,
                  },
                });

                const storedRow = await loadReadyDocumentRow(tx, docId);
                if (!storedRow) {
                  throw new NotFoundError(
                    "Staged document not found after publish",
                    { code: "NOT_FOUND" },
                  );
                }
                return {
                  docId,
                  document: mapDocumentRowToSummary(storedRow),
                  targetScope,
                  workspaceMeta,
                  pinnedEpoch,
                };
              },
              options.scopePool ? { pool: options.scopePool } : {},
            ),
        );
      } catch (err) {
        sanitized.stream.destroy();
        await emitStageDocumentAudit(options, request, {
          actor: ctx.user_id,
          result: "denied",
        });
        throw err;
      }

      const auditMeta = getRequestAuditMeta(request);

      // Step B: Optional Vision OCR strictly OUTSIDE any open DB write transaction!
      let ocr: TresoStagedDocumentOcrResult;
      try {
        ocr = await extractStagedDocumentForTreso({
          ctx,
          documentId: staged.docId,
          aiPolicy: resolvedAiPolicy,
          skipOcr,
          options: {
            ...(options.scopePool ? { pool: options.scopePool } : {}),
            ...(options.keyring ? { keyring: options.keyring } : {}),
            ...(options.documentStorage
              ? { storage: options.documentStorage }
              : {}),
            ...(options.documentBufferDir
              ? { bufferDir: options.documentBufferDir }
              : {}),
            ...(options.auditDb ? { auditDb: options.auditDb } : {}),
            ...(options.auditEnabled !== undefined
              ? { auditEnabled: options.auditEnabled }
              : {}),
            auditIp: auditMeta.auditIp,
            auditUserAgent: auditMeta.auditUserAgent,
            expectedEpoch: staged.pinnedEpoch,
            ...(options.localAiOrigin
              ? { localAiOrigin: options.localAiOrigin }
              : {}),
            ...(options.localAiProfile
              ? { localAiProfile: options.localAiProfile }
              : {}),
            ...options.aiFetchOptions,
          },
        });
      } catch (err) {
        // Authorization/epoch drift: clean up orphaned staged document and rethrow
        await withScope(
          ctx,
          async (cleanupTx) => {
            await revokeAndDeleteDocument(cleanupTx, staged.docId, {
              ...(options.documentStorage
                ? { storage: options.documentStorage }
                : {}),
            });
          },
          options.scopePool ? { pool: options.scopePool } : {},
        ).catch(() => undefined);
        throw err;
      }

      const nowDate = options.now ? new Date(options.now()) : new Date();
      const today = getTodayInTimeZone(staged.workspaceMeta.timezone, nowDate);

      // Step C & D: Short DB tx — deterministic categorization, matching, and propose_receipt_commit persistence
      let finalized: {
        readonly proposal: PostTresoReceiptStageResponseDto["proposal"];
        readonly candidates: DocumentMatchCandidateDto[];
      };
      try {
        finalized = await withScope(
          ctx,
          async (tx) => {
            const vendor = fields.vendorName ?? ocr.vendor ?? null;
            const extractedBookedOn = fields.capturedOn ?? ocr.capturedOn ?? null;
            const totalMinorBig =
              normalizedFieldTotalMinorBig !== null
                ? normalizedFieldTotalMinorBig
                : ocr.totalMinor !== null && absBigInt(ocr.totalMinor) > 0n
                  ? absBigInt(ocr.totalMinor)
                  : null;
            const totalMinorStr =
              totalMinorBig !== null ? totalMinorBig.toString(10) : null;

            const explicitCurrency =
              fields.currency !== undefined
                ? normalizeCurrency(fields.currency)
                : ocr.currency !== null
                  ? normalizeCurrency(ocr.currency)
                  : null;
            const matchCurrency: SupportedCurrency =
              explicitCurrency ?? staged.workspaceMeta.baseCurrency;

            const docType: DocumentTypeDto =
              fields.docType ?? ocr.docType ?? "receipt";

            let vatMinorStr: string | null = null;
            if (fields.vatMinor !== undefined) {
              const parsedVat = assertPgBigInt(
                BigInt(fields.vatMinor),
                "vatMinor",
              );
              if (parsedVat < 0n) {
                throw new ValidationError("vatMinor must be non-negative", {
                  code: "VALIDATION_ERROR",
                });
              }
              vatMinorStr = parsedVat.toString(10);
            } else if (ocr.vatMinor !== null) {
              vatMinorStr = ocr.vatMinor.toString(10);
            }
            const warrantyMonths =
              fields.warrantyUntil === undefined ? ocr.warrantyMonths : null;
            const warrantyUntil = fields.warrantyUntil ?? null;

            // Step C1: Deterministic transaction matching in exact doc.scope_id & currency
            let strongCandidates: DocumentMatchCandidateDto[] = [];
            if (
              totalMinorBig !== null &&
              totalMinorBig > 0n &&
              (extractedBookedOn !== null || vendor !== null)
            ) {
              const rawMatches = await suggestDetailed(
                tx,
                extractedBookedOn ?? today,
                { minor: totalMinorBig, currency: matchCurrency },
                {
                  scopeId: staged.targetScope.scope_id,
                  excludeDocumentId: staged.docId,
                  windowDays: 7,
                  onlyAvailable: true,
                  limit: 10,
                },
              );
              strongCandidates = rankStrongMatchCandidatesByVendor(
                rawMatches,
                vendor,
              ).slice(0, MAX_STAGE_CANDIDATES);
            }

            const hasStrongMatch = strongCandidates.length > 0;
            const preferredAccount = !hasStrongMatch
              ? await pickPreferredActiveScopeAccount(
                  tx,
                  staged.targetScope.scope_id,
                  matchCurrency,
                  explicitCurrency !== null,
                )
              : null;
            const fallbackCandidateCurrency: SupportedCurrency =
              explicitCurrency ??
              (preferredAccount
                ? normalizeCurrency(preferredAccount.currency)
                : matchCurrency);
            const candidates: DocumentMatchCandidateDto[] = hasStrongMatch
              ? strongCandidates
              : await loadRecentUnlinkedSameScopeTransactions(tx, {
                  scopeId: staged.targetScope.scope_id,
                  currency: fallbackCandidateCurrency,
                  today,
                  excludeDocumentId: staged.docId,
                  limit: MAX_STAGE_CANDIDATES,
                });

            // Step C2: Default commitMode selection
            let commitMode: "link_existing" | "create_transaction" | "archive_only";
            let accountId: Id | null = null;
            let linkTransactionId: Id | null = null;
            let effectiveCurrency: SupportedCurrency | null = explicitCurrency;

            if (hasStrongMatch) {
              const best = strongCandidates[0]!;
              commitMode = "link_existing";
              linkTransactionId = best.transactionId;
              accountId = best.accountId;
              effectiveCurrency = normalizeCurrency(best.currency);
            } else if (preferredAccount) {
              commitMode = "create_transaction";
              accountId = preferredAccount.id;
              effectiveCurrency =
                explicitCurrency ?? normalizeCurrency(preferredAccount.currency);
            } else {
              commitMode = "archive_only";
              accountId = null;
            }

            // Step C3: Deterministic rule categorization (classify() + loadActiveScopeRules)
            const activeRules = await loadActiveScopeRules(
              tx,
              staged.targetScope.workspace_id,
              staged.targetScope.scope_id,
            );
            let suggestedCategoryId: Id | null = null;
            if (vendor || ocr.items.length > 0) {
              const syntheticRow: BankRow = {
                booked: extractedBookedOn ?? today,
                occurred: null,
                amount: {
                  minor:
                    totalMinorBig !== null && totalMinorBig > 0n
                      ? -totalMinorBig
                      : -100n,
                  currency: effectiveCurrency ?? matchCurrency,
                },
                payee: vendor ?? "",
                title: ocr.items
                  .map((it) => it.label)
                  .join(" ")
                  .slice(0, 300),
                sourceId: null,
              };
              suggestedCategoryId = classify(
                syntheticRow,
                accountId ?? staged.targetScope.scope_id,
                activeRules,
              );
            }
            // Re-verify OCR-referenced category IDs are still active in targetScope
            // (protects against a category being archived concurrently while OCR was in flight)
            const ocrItemCatIds = [
              ...new Set(
                ocr.items
                  .map((it) => it.categoryId)
                  .filter((c): c is Id => c !== null),
              ),
            ];
            let activeOcrCatIdSet = new Set<string>();
            if (ocrItemCatIds.length > 0) {
              const activeCatRes = await tx.client.query<{ id: string }>(
                `SELECT id
                 FROM public.categories
                 WHERE workspace_id = $1::uuid
                   AND scope_id = $2::uuid
                   AND archived_at IS NULL
                   AND id = ANY($3::uuid[])`,
                [
                  staged.targetScope.workspace_id,
                  staged.targetScope.scope_id,
                  ocrItemCatIds,
                ],
              );
              activeOcrCatIdSet = new Set(activeCatRes.rows.map((r) => r.id));
            }

            if (suggestedCategoryId === null && ocr.items.length > 0) {
              const distinctItemCats = [
                ...new Set(
                  ocr.items
                    .map((it) =>
                      it.categoryId && activeOcrCatIdSet.has(it.categoryId)
                        ? it.categoryId
                        : null,
                    )
                    .filter((c): c is Id => c !== null),
                ),
              ];
              if (distinctItemCats.length === 1) {
                suggestedCategoryId = distinctItemCats[0]!;
              }
            }

            const mappedItems =
              ocr.items.length > 0 && ocr.items.every((it) => it.minor >= 0n)
                ? ocr.items.map((it) => ({
                    label: it.label,
                    totalMinor: it.minor.toString(10),
                    categoryId:
                      it.categoryId && activeOcrCatIdSet.has(it.categoryId)
                        ? it.categoryId
                        : null,
                  }))
                : undefined;

            const { title, rationale } = buildProposalTitleAndRationale({
              vendor,
              docType,
              commitMode,
              ocr,
            });

            // Step D: Persist propose_receipt_commit via unified Action Registry
            const proposal = await createPendingActionProposal({
              tx,
              ctx,
              callerView: effectiveView,
              expectedEpoch: staged.pinnedEpoch,
              proposalKind: "propose_receipt_commit",
              sourceMode: "chat_receipt",
              stagedDocumentId: staged.docId,
              rawArgs: {
                title,
                rationale,
                stagedDocumentId: staged.docId,
                commitMode,
                vendor,
                totalMinor: totalMinorStr,
                currency: effectiveCurrency,
                bookedOn:
                  extractedBookedOn ??
                  (commitMode === "create_transaction" ? today : null),
                accountId,
                categoryId: suggestedCategoryId,
                linkTransactionId,
                docType,
                ...(vatMinorStr !== null ? { vatMinor: vatMinorStr } : {}),
                ...(warrantyMonths !== null ? { warrantyMonths } : {}),
                ...(warrantyUntil !== null ? { warrantyUntil } : {}),
                ocrUsed: ocr.ocrUsed,
                ocrWarningCode: ocr.warningCode,
                ...(mappedItems ? { items: mappedItems } : {}),
              },
              options: {
                ...(options.auditDb ? { auditDb: options.auditDb } : {}),
                ...(options.auditEnabled !== undefined
                  ? { auditEnabled: options.auditEnabled }
                  : {}),
                auditIp: auditMeta.auditIp,
                auditUserAgent: auditMeta.auditUserAgent,
              },
            });

            return { proposal, candidates };
          },
          {
            ...(options.scopePool ? { pool: options.scopePool } : {}),
            expectedEpoch: staged.pinnedEpoch,
          },
        );
      } catch (err) {
        // Best-effort cleanup of newly staged file if proposal creation fails (e.g. 50-cap)
        await withScope(
          ctx,
          async (cleanupTx) => {
            await revokeAndDeleteDocument(cleanupTx, staged.docId, {
              ...(options.documentStorage
                ? { storage: options.documentStorage }
                : {}),
            });
          },
          options.scopePool ? { pool: options.scopePool } : {},
        ).catch(() => undefined);
        throw err;
      }

      const responseBody: PostTresoReceiptStageResponseDto = validateOutput(
        PostTresoReceiptStageResponseSchema,
        {
          proposal: finalized.proposal,
          stagedDocumentId: staged.document.id,
          document: staged.document,
          candidates: finalized.candidates,
          ocrUsed: ocr.ocrUsed,
          ocrWarningCode: ocr.warningCode,
          suggestedMatchCount: finalized.candidates.length,
        },
      );

      await emitStageDocumentAudit(options, request, {
        actor: ctx.user_id,
        result: "success",
        scope: staged.targetScope,
      });

      return reply.code(201).send(responseBody);
    },
  });
}
