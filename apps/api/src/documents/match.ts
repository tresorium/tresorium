import {
  type ApplyReceiptItemsBodyDto,
  ApplyReceiptItemsBodySchema,
  type ApplyReceiptItemsResponseDto,
  ApplyReceiptItemsResponseSchema,
  type CreateDocumentTransactionBodyDto,
  CreateDocumentTransactionBodySchema,
  type CreateDocumentTransactionResponseDto,
  CreateDocumentTransactionResponseSchema,
  type DocumentDetailResponseDto,
  DocumentDetailResponseSchema,
  type DocumentDetailTotalsDto,
  DocumentIdParamsSchema,
  type DocumentMatchCandidateDto,
  DocumentSuggestionsQuerySchema,
  type DocumentSuggestionsResponseDto,
  DocumentSuggestionsResponseSchema,
  type DocumentTransactionLinkDto,
  type ReceiptItemDto,
  type ReplaceDocumentLinksBodyDto,
  ReplaceDocumentLinksBodySchema,
  type ReplaceReceiptItemsBodyDto,
  ReplaceReceiptItemsBodySchema,
  type TransactionDto,
  type UpdateDocumentMetadataBodyDto,
  UpdateDocumentMetadataBodySchema,
} from "@tresorium/contracts";
import {
  allocateLargestRemainder,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  ConflictError,
  type Ctx,
  type Day,
  enabled,
  ForbiddenError,
  type Id,
  isUuid,
  type Money,
  NotFoundError,
  normalizeCurrency,
  type Scope,
  split,
  ValidationError,
} from "@tresorium/core";
import { clearCategoryOrigin } from "@tresorium/core/rules";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import type { FixOptions } from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "../audit.js";
import { enqueue } from "../jobs.js";
import { registerV1Route, type ScopedRunner } from "../routes.js";
import {
  createTransaction,
  loadTransactionDtoById,
  type PreparedFxQuote,
  prepareCreateTransactionFx,
} from "../transactions.js";
import {
  type DocumentDbRow,
  loadReadyDocumentRow,
  mapDocumentRowToSummary,
} from "./store.js";

const DEFAULT_SUGGEST_WINDOW_DAYS = 7;
const MAX_SUGGEST_WINDOW_DAYS = 90;
const DEFAULT_SUGGEST_LIMIT = 25;
const MAX_SUGGEST_LIMIT = 100;
const MAX_RECEIPT_ITEMS = 200;
const MAX_DOCUMENT_LINKS = 100;

export const DOCUMENT_REINDEX_JOB_KIND = "documents.reindex" as const;

export interface SuggestOptions {
  readonly scopeId?: Id;
  readonly windowDays?: number;
  readonly allowInflow?: boolean;
  readonly excludeDocumentId?: Id;
  readonly onlyAvailable?: boolean;
  readonly limit?: number;
}

export interface DocumentLinkInput {
  readonly transactionId: Id;
  readonly allocatedMinor: bigint | string;
}

export interface ReceiptItemSaveInput {
  readonly id?: Id;
  readonly revision?: bigint | string;
  readonly label: string;
  readonly quantityMilli?: number;
  readonly grossMinor: bigint | string;
  readonly discountMinor?: bigint | string;
  readonly amountMinor?: bigint | string;
  readonly categoryId?: Id | null;
  readonly assetId?: Id | null;
  readonly notes?: string | null;
}

export interface ApplyItemsOptions {
  readonly transactionId?: Id;
  readonly fallbackCategoryId?: Id;
}

export interface ApplyItemsResult {
  readonly documentId: Id;
  readonly transactionId: Id;
  readonly transaction: TransactionDto;
  readonly itemsNetMinor: bigint;
  readonly appliedSplitsCount: number;
}

export interface CreateDocumentTransactionResult {
  readonly detail: DocumentDetailResponseDto;
  readonly transaction: TransactionDto;
}

export interface RegisterDocumentMatchRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
}

interface ReceiptItemDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly document_id: string;
  readonly line_no: number;
  readonly label: string;
  readonly quantity_milli: number;
  readonly gross_minor: string;
  readonly discount_minor: string;
  readonly amount_minor: string;
  readonly category_id: string | null;
  readonly asset_id: string | null;
  readonly notes: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface DocumentLinkJoinedDbRow {
  readonly id: string;
  readonly document_id: string;
  readonly transaction_id: string;
  readonly allocated_minor: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
  readonly tx_booked_on: string;
  readonly tx_amount_minor: string;
  readonly tx_currency: string;
  readonly tx_payee: string;
  readonly tx_title: string;
  readonly tx_account_id: string;
  readonly tx_status: "posted" | "voided";
}

interface LockedTxRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly account_id: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly status: "posted" | "voided";
  readonly voided_at: Date | string | null;
  readonly posting_kind: "ordinary" | "balance_adjustment";
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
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

function mapReceiptItemRow(row: ReceiptItemDbRow): ReceiptItemDto {
  return {
    id: row.id,
    documentId: row.document_id,
    lineNo: Number(row.line_no),
    label: row.label,
    quantityMilli: Number(row.quantity_milli),
    grossMinor: assertPgBigInt(
      BigInt(row.gross_minor),
      "receipt_items.gross_minor",
    ).toString(10),
    discountMinor: assertPgBigInt(
      BigInt(row.discount_minor),
      "receipt_items.discount_minor",
    ).toString(10),
    amountMinor: assertPgBigInt(
      BigInt(row.amount_minor),
      "receipt_items.amount_minor",
    ).toString(10),
    categoryId: row.category_id,
    assetId: row.asset_id,
    notes: row.notes,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapDocumentLinkRow(
  row: DocumentLinkJoinedDbRow,
): DocumentTransactionLinkDto {
  return {
    id: row.id,
    documentId: row.document_id,
    transactionId: row.transaction_id,
    allocatedMinor: assertPgBigInt(
      BigInt(row.allocated_minor),
      "document_transaction_links.allocated_minor",
    ).toString(10),
    transactionBookedOn: assertIsoDay(String(row.tx_booked_on).slice(0, 10)),
    transactionAmountMinor: assertPgBigInt(
      BigInt(row.tx_amount_minor),
      "transactions.amount_minor",
    ).toString(10),
    transactionCurrency: normalizeCurrency(row.tx_currency),
    transactionPayee: row.tx_payee,
    transactionTitle: row.tx_title,
    transactionAccountId: row.tx_account_id,
    transactionStatus: row.tx_status,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

async function lockReadyDocumentForUpdate(
  tx: Tx,
  documentId: Id,
): Promise<DocumentDbRow> {
  if (!isUuid(documentId)) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  const res = await tx.client.query<DocumentDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       doc_type, counterparty_tax_id,
       net_minor::text AS net_minor,
       vat_minor::text AS vat_minor,
       vat_rate_bps,
       original_filename, mime_type,
       plain_size_bytes::text AS plain_size_bytes,
       width, height,
       to_char(captured_on, 'YYYY-MM-DD') AS captured_on,
       currency,
       total_minor::text AS total_minor,
       vendor_name,
       notes,
       to_char(warranty_until, 'YYYY-MM-DD') AS warranty_until,
       to_char(statutory_warranty_until, 'YYYY-MM-DD') AS statutory_warranty_until,
       uploaded_by_user_id,
       source_document_id, source_settlement_id, asset_id,
       status, storage_backend, storage_key,
       cipher_size_bytes::text AS cipher_size_bytes,
       plain_sha256,
       wrapped_file_key, wrap_nonce, wrap_tag,
       content_nonce, content_tag,
       key_version, version,
       created_at, updated_at, deleted_at,
       revision::text AS revision
     FROM public.documents
     WHERE id = $1::uuid
       AND status = 'ready'
       AND deleted_at IS NULL
     FOR UPDATE`,
    [documentId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  if (row.source_settlement_id !== null) {
    throw new ConflictError(
      "Settlement-managed shared document copy cannot be modified directly",
      { code: "SETTLEMENT_MANAGED_DOCUMENT" },
    );
  }
  return row;
}

async function loadDocumentItems(
  tx: Tx,
  workspaceId: Id,
  scopeId: Id,
  documentId: Id,
): Promise<ReceiptItemDto[]> {
  const res = await tx.client.query<ReceiptItemDbRow>(
    `SELECT
       id, workspace_id, scope_id, document_id,
       line_no, label, quantity_milli,
       gross_minor::text AS gross_minor,
       discount_minor::text AS discount_minor,
       amount_minor::text AS amount_minor,
       category_id, asset_id, notes,
       created_at, updated_at,
       revision::text AS revision
     FROM public.receipt_items
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid
     ORDER BY line_no ASC, id ASC`,
    [workspaceId, scopeId, documentId],
  );
  return res.rows.map(mapReceiptItemRow);
}

async function loadDocumentLinks(
  tx: Tx,
  workspaceId: Id,
  scopeId: Id,
  documentId: Id,
): Promise<DocumentTransactionLinkDto[]> {
  const res = await tx.client.query<DocumentLinkJoinedDbRow>(
    `SELECT
       l.id,
       l.document_id,
       l.transaction_id,
       l.allocated_minor::text AS allocated_minor,
       l.created_at,
       l.updated_at,
       l.revision::text AS revision,
       to_char(t.booked_on, 'YYYY-MM-DD') AS tx_booked_on,
       t.amount_minor::text AS tx_amount_minor,
       t.currency AS tx_currency,
       t.payee AS tx_payee,
       t.title AS tx_title,
       t.account_id AS tx_account_id,
       t.status AS tx_status
     FROM public.document_transaction_links AS l
     JOIN public.transactions AS t
       ON t.workspace_id = l.workspace_id
      AND t.scope_id = l.scope_id
      AND t.id = l.transaction_id
     WHERE l.workspace_id = $1::uuid
       AND l.scope_id = $2::uuid
       AND l.document_id = $3::uuid
     ORDER BY l.created_at ASC, l.id ASC`,
    [workspaceId, scopeId, documentId],
  );
  return res.rows.map(mapDocumentLinkRow);
}

function computeDetailTotals(
  docRow: DocumentDbRow,
  items: readonly ReceiptItemDto[],
  links: readonly DocumentTransactionLinkDto[],
): DocumentDetailTotalsDto {
  let allocatedTotal = 0n;
  for (const link of links) {
    allocatedTotal += BigInt(link.allocatedMinor);
  }
  let grossTotal = 0n;
  let discountTotal = 0n;
  let netTotal = 0n;
  for (const item of items) {
    grossTotal += BigInt(item.grossMinor);
    discountTotal += BigInt(item.discountMinor);
    netTotal += BigInt(item.amountMinor);
  }

  let documentTotalMatchesItems: boolean | null = null;
  if (docRow.total_minor !== null && items.length > 0) {
    documentTotalMatchesItems =
      netTotal === absBigInt(BigInt(docRow.total_minor));
  }

  return {
    allocatedTotalMinor: allocatedTotal.toString(10),
    itemsGrossMinor: grossTotal.toString(10),
    itemsDiscountMinor: discountTotal.toString(10),
    itemsNetMinor: netTotal.toString(10),
    documentTotalMatchesItems,
  };
}

/**
 * Rebuilds `public.documents.search_tsv` using PostgreSQL `'simple'` dictionary
 * across vendor name, notes, filename, tax ID, and all manual `receipt_items`
 * labels/notes (ready for M2-14 full-text search without English stemming loss).
 */
export async function refreshDocumentSearchTsv(
  tx: Tx,
  workspaceId: Id,
  scopeId: Id,
  documentId: Id,
): Promise<void> {
  await tx.client.query(
    `UPDATE public.documents AS d
     SET search_tsv = to_tsvector(
       'simple',
       concat_ws(
         ' ',
         COALESCE(d.vendor_name, ''),
         COALESCE(d.notes, ''),
         COALESCE(d.original_filename, ''),
         COALESCE(d.counterparty_tax_id, ''),
         COALESCE(
           (
             SELECT string_agg(
               concat_ws(' ', ri.label, COALESCE(ri.notes, '')),
               ' '
               ORDER BY ri.line_no ASC
             )
             FROM public.receipt_items AS ri
             WHERE ri.workspace_id = d.workspace_id
               AND ri.scope_id = d.scope_id
               AND ri.document_id = d.id
           ),
           ''
         )
       )
     )
     WHERE d.workspace_id = $1::uuid
       AND d.scope_id = $2::uuid
       AND d.id = $3::uuid`,
    [workspaceId, scopeId, documentId],
  );
}

/**
 * Loads safe document detail (metadata, warranties, receipt items, N:M links,
 * and running totals). Never leaks storage keys, URLs, crypto envelopes, or
 * raw `search_tsv`.
 */
export async function getDocumentDetail(
  tx: Tx,
  ctx: Ctx,
  documentId: Id,
): Promise<DocumentDetailResponseDto> {
  const row = await loadReadyDocumentRow(tx, documentId);
  if (!row || row.staging_state !== "committed") {
    throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
  }
  const items = await loadDocumentItems(tx, row.workspace_id, row.scope_id, row.id);
  const links = await loadDocumentLinks(tx, row.workspace_id, row.scope_id, row.id);
  const moduleEnabled = await enabled(tx, "receipts_invoices");
  return {
    canWrite: canCtxWrite(ctx) && row.source_settlement_id === null,
    moduleEnabled,
    document: mapDocumentRowToSummary(row),
    items,
    links,
    totals: computeDetailTotals(row, items, links),
  };
}

/**
 * Strictly read-only ranked match candidate search.
 *
 * Matches posted, non-voided, non-transfer transactions with exact currency
 * and exact amount within `±windowDays` of `day`, ordered strictly by
 * `ABS(booked_on - day) ASC, booked_on ASC, created_at ASC, id ASC`.
 *
 * NEVER creates automatic links (`document_transaction_links` is never mutated).
 */
export async function suggestDetailed(
  tx: Tx,
  day: Day,
  amount: Money,
  options: SuggestOptions = {},
): Promise<DocumentMatchCandidateDto[]> {
  const safeDay = assertIsoDay(day);
  const amountMinor = assertPgBigInt(amount.minor, "amount.minor");
  const currency = normalizeCurrency(amount.currency);
  if (amountMinor === 0n) {
    return [];
  }

  const windowDays = Math.max(
    0,
    Math.min(
      MAX_SUGGEST_WINDOW_DAYS,
      Math.trunc(options.windowDays ?? DEFAULT_SUGGEST_WINDOW_DAYS),
    ),
  );
  const limit = Math.max(
    1,
    Math.min(MAX_SUGGEST_LIMIT, Math.trunc(options.limit ?? DEFAULT_SUGGEST_LIMIT)),
  );
  const allowInflow = options.allowInflow === true;
  const onlyAvailable = options.onlyAvailable !== false;
  const scopeId = options.scopeId ?? null;
  if (scopeId !== null && !isUuid(scopeId)) {
    throw new ValidationError("Invalid scopeId filter", {
      code: "VALIDATION_ERROR",
    });
  }
  const excludeDocumentId = options.excludeDocumentId ?? null;
  if (excludeDocumentId !== null && !isUuid(excludeDocumentId)) {
    throw new ValidationError("Invalid excludeDocumentId filter", {
      code: "VALIDATION_ERROR",
    });
  }

  const absMinor = absBigInt(amountMinor);
  const negativeMinor = -absMinor;
  const matchBothSigns = amountMinor > 0n && allowInflow;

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
    already_linked_to_doc: boolean;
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
       ABS(t.booked_on - $1::date)::integer AS day_distance,
       COALESCE(alloc.total_allocated_minor, 0)::text AS total_allocated_minor,
       COALESCE(alloc.other_allocated_minor, 0)::text AS other_allocated_minor,
       COALESCE(alloc.linked_to_doc, false) AS already_linked_to_doc
     FROM public.transactions AS t
     LEFT JOIN LATERAL (
       SELECT
         COALESCE(SUM(l.allocated_minor), 0)::bigint AS total_allocated_minor,
         COALESCE(
           SUM(
             CASE
               WHEN $7::uuid IS NOT NULL AND l.document_id = $7::uuid THEN 0
               ELSE l.allocated_minor
             END
           ),
           0
         )::bigint AS other_allocated_minor,
         BOOL_OR($7::uuid IS NOT NULL AND l.document_id = $7::uuid) AS linked_to_doc
       FROM public.document_transaction_links AS l
       WHERE l.workspace_id = t.workspace_id
         AND l.scope_id = t.scope_id
         AND l.transaction_id = t.id
     ) AS alloc ON true
     WHERE t.status = 'posted'
       AND t.voided_at IS NULL
       AND t.posting_kind = 'ordinary'
       AND t.currency = $2::text
       AND ($6::uuid IS NULL OR t.scope_id = $6::uuid)
       AND t.booked_on BETWEEN ($1::date - $5::integer) AND ($1::date + $5::integer)
       AND (
         t.amount_minor = $3::bigint
         OR ($4::boolean AND t.amount_minor = $8::bigint)
       )
       AND (
         NOT $9::boolean
         OR (ABS(t.amount_minor) - COALESCE(alloc.other_allocated_minor, 0)) > 0
       )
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
     ORDER BY
       ABS(t.booked_on - $1::date) ASC,
       t.booked_on ASC,
       t.created_at ASC,
       t.id ASC
     LIMIT $10::integer`,
    [
      safeDay,
      currency,
      negativeMinor.toString(10),
      matchBothSigns,
      windowDays,
      scopeId,
      excludeDocumentId,
      absMinor.toString(10),
      onlyAvailable,
      limit,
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
      alreadyLinkedToDocument: Boolean(row.already_linked_to_doc),
    };
  });
}

/**
 * Brief domain interface: `suggest(tx: Tx, day: Day, amount: Money): Promise<Id[]>`.
 * Strictly read-only ranked candidate transaction IDs (ZERO auto-linking).
 */
export async function suggest(
  tx: Tx,
  day: Day,
  amount: Money,
  options: SuggestOptions = {},
): Promise<Id[]> {
  const candidates = await suggestDetailed(tx, day, amount, options);
  return candidates.map((c) => c.transactionId);
}

/**
 * Updates safe document metadata, B2B columns, warranties, and notes, checking
 * link invariants (currency & total cap) and refreshing `search_tsv`.
 */
export async function updateDocumentMetadata(
  tx: Tx,
  ctx: Ctx,
  documentId: Id,
  input: UpdateDocumentMetadataBodyDto,
): Promise<DocumentDetailResponseDto> {
  assertNoCardSecretsInText(input.vendorName ?? null, "vendorName");
  assertNoCardSecretsInText(input.notes ?? null, "notes");
  assertNoCardSecretsInText(input.originalFilename ?? null, "originalFilename");
  assertNoCardSecretsInText(input.counterpartyTaxId ?? null, "counterpartyTaxId");

  const doc = await lockReadyDocumentForUpdate(tx, documentId);

  const nextDocType = input.docType ?? doc.doc_type;
  if (nextDocType !== "invoice" && doc.doc_type === "invoice") {
    const bizInvRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.business_invoices
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND document_id = $3::uuid
       LIMIT 1`,
      [doc.workspace_id, doc.scope_id, doc.id],
    );
    if (bizInvRes.rows.length > 0) {
      throw new ConflictError(
        "Cannot change doc_type away from invoice while linked to a business invoice classification",
        {
          code: "LINKED_BUSINESS_INVOICE",
          details: { documentId: doc.id, businessInvoiceId: bizInvRes.rows[0]!.id },
        },
      );
    }
  }
  const nextVendorName =
    input.vendorName !== undefined
      ? input.vendorName === null || input.vendorName.trim().length === 0
        ? null
        : input.vendorName.trim()
      : doc.vendor_name;
  const nextNotes =
    input.notes !== undefined
      ? input.notes === null || input.notes.trim().length === 0
        ? null
        : input.notes.trim()
      : doc.notes;
  const nextOriginalFilename =
    input.originalFilename !== undefined
      ? input.originalFilename === null ||
        input.originalFilename.trim().length === 0
        ? null
        : input.originalFilename.trim()
      : doc.original_filename;
  const nextCapturedOn =
    input.capturedOn !== undefined
      ? input.capturedOn !== null
        ? assertIsoDay(input.capturedOn)
        : null
      : doc.captured_on
        ? assertIsoDay(String(doc.captured_on).slice(0, 10))
        : null;
  const nextCurrency =
    input.currency !== undefined
      ? input.currency !== null
        ? normalizeCurrency(input.currency)
        : null
      : doc.currency
        ? normalizeCurrency(doc.currency)
        : null;
  const nextTotalMinor =
    input.totalMinor !== undefined
      ? input.totalMinor !== null
        ? assertPgBigInt(BigInt(input.totalMinor), "totalMinor").toString(10)
        : null
      : doc.total_minor;
  const prevWarrantyUntil = doc.warranty_until
    ? assertIsoDay(String(doc.warranty_until).slice(0, 10))
    : null;
  const nextWarrantyUntil =
    input.warrantyUntil !== undefined
      ? input.warrantyUntil !== null
        ? assertIsoDay(input.warrantyUntil)
        : null
      : prevWarrantyUntil;
  const prevStatutoryWarrantyUntil = doc.statutory_warranty_until
    ? assertIsoDay(String(doc.statutory_warranty_until).slice(0, 10))
    : null;
  const nextStatutoryWarrantyUntil =
    input.statutoryWarrantyUntil !== undefined
      ? input.statutoryWarrantyUntil !== null
        ? assertIsoDay(input.statutoryWarrantyUntil)
        : null
      : prevStatutoryWarrantyUntil;
  const nextCounterpartyTaxId =
    input.counterpartyTaxId !== undefined
      ? input.counterpartyTaxId === null ||
        input.counterpartyTaxId.trim().length === 0
        ? null
        : input.counterpartyTaxId.trim()
      : doc.counterparty_tax_id;
  const nextNetMinor =
    input.netMinor !== undefined
      ? input.netMinor !== null
        ? assertPgBigInt(BigInt(input.netMinor), "netMinor").toString(10)
        : null
      : doc.net_minor;
  const nextVatMinor =
    input.vatMinor !== undefined
      ? input.vatMinor !== null
        ? assertPgBigInt(BigInt(input.vatMinor), "vatMinor").toString(10)
        : null
      : doc.vat_minor;
  const nextVatRateBps =
    input.vatRateBps !== undefined ? input.vatRateBps : doc.vat_rate_bps;

  // Guard original business invoices referenced by a correction from financial/tax/date/type mutations
  const prevCapturedOn = doc.captured_on
    ? assertIsoDay(String(doc.captured_on).slice(0, 10))
    : null;
  const prevCurrency = doc.currency ? normalizeCurrency(doc.currency) : null;
  const financialInvoiceFieldChanged =
    nextDocType !== doc.doc_type ||
    nextCurrency !== prevCurrency ||
    nextNetMinor !== doc.net_minor ||
    nextVatMinor !== doc.vat_minor ||
    nextVatRateBps !== doc.vat_rate_bps ||
    nextTotalMinor !== doc.total_minor ||
    nextCounterpartyTaxId !== doc.counterparty_tax_id ||
    nextCapturedOn !== prevCapturedOn;
  if (financialInvoiceFieldChanged) {
    const correctedOrigRes = await tx.client.query<{
      invoice_id: string;
      correction_id: string;
    }>(
      `SELECT orig.id AS invoice_id, corr.id AS correction_id
       FROM public.business_invoices AS orig
       JOIN public.business_invoices AS corr
         ON corr.workspace_id = orig.workspace_id
        AND corr.scope_id = orig.scope_id
        AND corr.corrects_id = orig.id
       WHERE orig.workspace_id = $1::uuid
         AND orig.scope_id = $2::uuid
         AND orig.document_id = $3::uuid
       LIMIT 1`,
      [doc.workspace_id, doc.scope_id, doc.id],
    );
    if (correctedOrigRes.rows.length > 0) {
      throw new ConflictError(
        "Original invoice already has a linked correction and its financial or tax metadata cannot be overwritten",
        {
          code: "INVOICE_LOCKED_BY_CORRECTION",
          details: {
            documentId: doc.id,
            invoiceId: correctedOrigRes.rows[0]!.invoice_id,
            correctionId: correctedOrigRes.rows[0]!.correction_id,
          },
        },
      );
    }
  }

  // Guard linked business_cost_allocations against shrinking or clearing document totals/currency
  const bizCostDocRes = await tx.client.query<{
    gross: string;
    net: string;
    vat: string;
  }>(
    `SELECT
       COALESCE(SUM(net_minor + vat_minor), 0)::text AS gross,
       COALESCE(SUM(net_minor), 0)::text AS net,
       COALESCE(SUM(vat_minor), 0)::text AS vat
     FROM public.business_cost_allocations
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );
  const allocGross = BigInt(bizCostDocRes.rows[0]?.gross ?? "0");
  const allocNet = BigInt(bizCostDocRes.rows[0]?.net ?? "0");
  const allocVat = BigInt(bizCostDocRes.rows[0]?.vat ?? "0");
  if (allocGross > 0n) {
    const absBig = (v: bigint): bigint => (v < 0n ? -v : v);
    if (nextDocType === "invoice" && doc.doc_type !== "invoice") {
      throw new ConflictError(
        "Cannot reclassify a document linked to business cost allocations as an unconfirmed invoice",
        {
          code: "LINKED_BUSINESS_COST_ALLOCATION",
          details: {
            documentId: doc.id,
            allocatedGrossMinor: allocGross.toString(),
          },
        },
      );
    }
    if (
      (doc.total_minor !== null && nextTotalMinor === null) ||
      (doc.net_minor !== null && nextNetMinor === null) ||
      (doc.vat_minor !== null && nextVatMinor === null) ||
      (prevCurrency !== null && nextCurrency === null)
    ) {
      throw new ConflictError(
        "Cannot clear monetary totals or currency on a document linked to business cost allocations",
        {
          code: "LINKED_BUSINESS_COST_ALLOCATION",
          details: {
            documentId: doc.id,
            allocatedGrossMinor: allocGross.toString(),
          },
        },
      );
    }
    if (
      (nextTotalMinor !== null && absBig(BigInt(nextTotalMinor)) < allocGross) ||
      (nextNetMinor !== null && absBig(BigInt(nextNetMinor)) < allocNet) ||
      (nextVatMinor !== null && absBig(BigInt(nextVatMinor)) < allocVat)
    ) {
      throw new ConflictError(
        "Document amounts cannot be reduced below allocated business cost totals",
        {
          code: "LINKED_BUSINESS_COST_ALLOCATION",
          details: {
            documentId: doc.id,
            allocatedGrossMinor: allocGross.toString(),
          },
        },
      );
    }
    if (nextCurrency !== null) {
      const bizCostCurrencyConflictRes = await tx.client.query<{
        tx_currency: string;
      }>(
        `SELECT t.currency AS tx_currency
         FROM public.business_cost_allocations AS bca
         JOIN public.transactions AS t
           ON t.workspace_id = bca.workspace_id
          AND t.scope_id = bca.scope_id
          AND t.id = bca.transaction_id
         WHERE bca.workspace_id = $1::uuid
           AND bca.scope_id = $2::uuid
           AND bca.document_id = $3::uuid
           AND upper(t.currency) <> $4::text
         LIMIT 1`,
        [doc.workspace_id, doc.scope_id, doc.id, nextCurrency],
      );
      if (bizCostCurrencyConflictRes.rows.length > 0) {
        throw new ConflictError(
          `Document currency (${nextCurrency}) conflicts with linked business cost transaction currency (${bizCostCurrencyConflictRes.rows[0]!.tx_currency})`,
          {
            code: "LINKED_BUSINESS_COST_ALLOCATION",
            details: { documentId: doc.id },
          },
        );
      }
    }
  }

  // Verify existing links remain valid under updated currency / totalMinor
  const existingLinks = await loadDocumentLinks(
    tx,
    doc.workspace_id,
    doc.scope_id,
    doc.id,
  );
  if (existingLinks.length > 0) {
    if (nextCurrency !== null) {
      const currencyConflict = existingLinks.find(
        (l) => l.transactionCurrency !== nextCurrency,
      );
      if (currencyConflict) {
        throw new ValidationError(
          `Document currency (${nextCurrency}) conflicts with linked transaction currency (${currencyConflict.transactionCurrency})`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
    }
    if (nextTotalMinor !== null) {
      const allocatedSum = existingLinks.reduce(
        (acc, l) => acc + BigInt(l.allocatedMinor),
        0n,
      );
      const cap = absBigInt(BigInt(nextTotalMinor));
      if (allocatedSum > cap) {
        throw new ValidationError(
          "Document totalMinor cannot be lower than the sum of currently allocated transaction links",
          { code: "LINK_ALLOCATION_EXCEEDS_DOCUMENT" },
        );
      }
    }
  }

  // If a shared receipt/invoice is changed to another document type (e.g. 'bill'),
  // release non-owner / revoked-consent / former-member basket refs without disclosing them.
  if (
    doc.visibility === "shared" &&
    nextDocType !== "receipt" &&
    nextDocType !== "invoice"
  ) {
    const docItemsForRelease = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.receipt_items
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND document_id = $3::uuid`,
      [doc.workspace_id, doc.scope_id, doc.id],
    );
    const docItemIds = docItemsForRelease.rows.map((r) => r.id);
    if (docItemIds.length > 0) {
      await tx.client.query(
        `SELECT app_rls.release_non_owner_or_revoked_basket_refs($1::uuid, $2::uuid, $3::uuid[])`,
        [doc.workspace_id, doc.scope_id, docItemIds],
      );
    }
  }

  const updatedRes = await tx.client.query<{ revision: string }>(
    `UPDATE public.documents
     SET doc_type = $4::text,
         vendor_name = $5::text,
         notes = $6::text,
         original_filename = $7::text,
         captured_on = $8::date,
         currency = $9::char(3),
         total_minor = $10::bigint,
         warranty_until = $11::date,
         statutory_warranty_until = $12::date,
         counterparty_tax_id = $13::text,
         net_minor = $14::bigint,
         vat_minor = $15::bigint,
         vat_rate_bps = $16::integer,
         updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING revision::text AS revision`,
    [
      doc.workspace_id,
      doc.scope_id,
      doc.id,
      nextDocType,
      nextVendorName,
      nextNotes,
      nextOriginalFilename,
      nextCapturedOn,
      nextCurrency,
      nextTotalMinor,
      nextWarrantyUntil,
      nextStatutoryWarrantyUntil,
      nextCounterpartyTaxId,
      nextNetMinor,
      nextVatMinor,
      nextVatRateBps,
    ],
  );

  // Cancel stale active or acknowledged warranty/statutory alerts whenever warranty dates change or are cleared
  if (nextWarrantyUntil !== prevWarrantyUntil) {
    await tx.client.query(
      `UPDATE public.document_warranty_alerts
       SET status = 'cancelled',
           cancelled_at = COALESCE(cancelled_at, now()),
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND document_id = $3::uuid
         AND warranty_kind = 'warranty'
         AND status IN ('active', 'acknowledged')
         AND ($4::date IS NULL OR due_on IS DISTINCT FROM $4::date)`,
      [doc.workspace_id, doc.scope_id, doc.id, nextWarrantyUntil],
    );
  }
  if (nextStatutoryWarrantyUntil !== prevStatutoryWarrantyUntil) {
    await tx.client.query(
      `UPDATE public.document_warranty_alerts
       SET status = 'cancelled',
           cancelled_at = COALESCE(cancelled_at, now()),
           updated_at = now(),
           revision = revision + 1
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND document_id = $3::uuid
         AND warranty_kind = 'statutory'
         AND status IN ('active', 'acknowledged')
         AND ($4::date IS NULL OR due_on IS DISTINCT FROM $4::date)`,
      [doc.workspace_id, doc.scope_id, doc.id, nextStatutoryWarrantyUntil],
    );
  }

  await refreshDocumentSearchTsv(tx, doc.workspace_id, doc.scope_id, doc.id);

  const nextRevision = updatedRes.rows[0]?.revision ?? String(BigInt(doc.revision) + 1n);
  const docScope: Scope = {
    workspace_id: doc.workspace_id,
    scope_id: doc.scope_id,
    owner_user_id: doc.owner_user_id,
    visibility: doc.visibility,
  };
  await enqueue(DOCUMENT_REINDEX_JOB_KIND, doc.id, `rev-${nextRevision}`, {
    tx,
    scope: docScope,
    moduleKey: "receipts_invoices",
  });

  return getDocumentDetail(tx, ctx, doc.id);
}

async function assertNoConfirmedTransfer(
  tx: Tx,
  workspaceId: Id,
  scopeId: Id,
  transactionIds: readonly Id[],
): Promise<void> {
  if (transactionIds.length === 0) return;
  const res = await tx.client.query<{ tx_id: string }>(
    `SELECT DISTINCT
       CASE
         WHEN tp.left_transaction_id = ANY($3::uuid[]) THEN tp.left_transaction_id
         ELSE tp.right_transaction_id
       END AS tx_id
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
     WHERE tp.workspace_id = $1::uuid
       AND tp.scope_id = $2::uuid
       AND tp.status = 'confirmed'
       AND (
         tp.left_transaction_id = ANY($3::uuid[])
         OR tp.right_transaction_id = ANY($3::uuid[])
       )
     LIMIT 1`,
    [workspaceId, scopeId, [...transactionIds]],
  );
  if (res.rows.length > 0) {
    throw new ValidationError(
      "Internal transfer transactions cannot be linked to receipt/invoice documents",
      {
        code: "TRANSFER_LINK_FORBIDDEN",
        details: { transactionId: res.rows[0]!.tx_id },
      },
    );
  }
}

/**
 * Atomically replaces all N:M allocated links for `documentId` inside ONE
 * database transaction.
 *
 * Canonical lock hierarchy (`documents` -> `transactions ORDER BY id ASC`)
 * prevents deadlocks and over-allocation races across concurrent documents.
 * Never alters transaction amounts or account balances.
 */
export async function replaceDocumentLinks(
  tx: Tx,
  _ctx: Ctx,
  documentId: Id,
  links: readonly DocumentLinkInput[],
): Promise<DocumentTransactionLinkDto[]> {
  if (!Array.isArray(links)) {
    throw new ValidationError("links must be an array", {
      code: "VALIDATION_ERROR",
    });
  }
  if (links.length > MAX_DOCUMENT_LINKS) {
    throw new ValidationError(
      `A document can be linked to at most ${MAX_DOCUMENT_LINKS} transactions`,
      { code: "TOO_MANY_LINKS" },
    );
  }

  // 1. Lock parent document first
  const doc = await lockReadyDocumentForUpdate(tx, documentId);

  // 2. Validate requested link payloads & deduplicate
  const seenTxIds = new Set<string>();
  const normalizedLinks: Array<{
    readonly transactionId: Id;
    readonly allocatedMinor: bigint;
  }> = [];
  let requestedDocSum = 0n;

  for (let i = 0; i < links.length; i += 1) {
    const entry = links[i]!;
    if (!isUuid(entry.transactionId)) {
      throw new ValidationError(
        `links[${i}].transactionId must be a valid UUID`,
        { code: "INVALID_TRANSACTION_ID" },
      );
    }
    if (seenTxIds.has(entry.transactionId)) {
      throw new ValidationError(
        `Duplicate transactionId '${entry.transactionId}' in links`,
        { code: "DUPLICATE_LINK_TRANSACTION" },
      );
    }
    seenTxIds.add(entry.transactionId);

    const allocatedMinor = assertPgBigInt(
      typeof entry.allocatedMinor === "bigint"
        ? entry.allocatedMinor
        : BigInt(entry.allocatedMinor),
      `links[${i}].allocatedMinor`,
    );
    if (allocatedMinor <= 0n) {
      throw new ValidationError(
        "allocatedMinor must be a strictly positive integer",
        { code: "INVALID_ALLOCATED_AMOUNT" },
      );
    }
    requestedDocSum += allocatedMinor;
    normalizedLinks.push({
      transactionId: entry.transactionId,
      allocatedMinor,
    });
  }

  // 3. Enforce document total cap (if document total_minor is specified)
  if (doc.total_minor !== null) {
    const docCap = absBigInt(BigInt(doc.total_minor));
    if (requestedDocSum > docCap) {
      throw new ValidationError(
        `Allocated links sum (${requestedDocSum.toString(10)}) exceeds document total (${docCap.toString(10)})`,
        {
          code: "LINK_ALLOCATION_EXCEEDS_DOCUMENT",
          details: {
            documentTotalMinor: docCap.toString(10),
            requestedTotalMinor: requestedDocSum.toString(10),
          },
        },
      );
    }
  }

  // 4. Read existing links for this document (protected by FOR UPDATE on doc)
  const existingRes = await tx.client.query<{
    id: string;
    transaction_id: string;
    allocated_minor: string;
  }>(
    `SELECT id, transaction_id, allocated_minor::text AS allocated_minor
     FROM public.document_transaction_links
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );
  const existingByTxId = new Map(
    existingRes.rows.map((r) => [r.transaction_id, r]),
  );

  // 5. Lock ALL touched transactions in canonical ORDER BY id ASC
  const allTxIds = [
    ...new Set([
      ...existingRes.rows.map((r) => r.transaction_id),
      ...normalizedLinks.map((l) => l.transactionId),
    ]),
  ].sort();

  const lockedByTxId = new Map<string, LockedTxRow>();
  if (allTxIds.length > 0) {
    const txRes = await tx.client.query<LockedTxRow>(
      `SELECT
         id, workspace_id, scope_id, account_id,
         amount_minor::text AS amount_minor,
         currency, status, voided_at, posting_kind
       FROM public.transactions
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [allTxIds],
    );
    for (const row of txRes.rows) {
      lockedByTxId.set(row.id, row);
    }
  }

  let effectiveCurrency = doc.currency ? normalizeCurrency(doc.currency) : null;
  const requestedTxIds = normalizedLinks.map((l) => l.transactionId);

  // 6. Validate scope, status, currency, and non-transfer invariants for every requested tx
  for (const link of normalizedLinks) {
    const txRow = lockedByTxId.get(link.transactionId);
    if (!txRow) {
      throw new NotFoundError("Transaction not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (
      txRow.workspace_id !== doc.workspace_id ||
      txRow.scope_id !== doc.scope_id
    ) {
      throw new ValidationError(
        "Document and linked transaction must belong to the exact same scope",
        {
          code: "SCOPE_MISMATCH",
          details: { transactionId: link.transactionId },
        },
      );
    }
    if (txRow.posting_kind === "balance_adjustment") {
      throw new ValidationError(
        "Balance adjustment transactions cannot be linked to documents",
        {
          code: "BALANCE_ADJUSTMENT_FORBIDDEN",
          details: { transactionId: link.transactionId },
        },
      );
    }
    if (txRow.status === "voided" || txRow.voided_at !== null) {
      throw new ConflictError(
        "Cannot link a document to a voided transaction",
        {
          code: "TRANSACTION_VOIDED",
          details: { transactionId: link.transactionId },
        },
      );
    }
    const txCurrency = normalizeCurrency(txRow.currency);
    if (effectiveCurrency !== null && txCurrency !== effectiveCurrency) {
      throw new ValidationError(
        `Transaction currency (${txCurrency}) does not match expected currency (${effectiveCurrency})`,
        {
          code: "CURRENCY_MISMATCH",
          details: {
            transactionId: link.transactionId,
            documentCurrency: effectiveCurrency,
            transactionCurrency: txCurrency,
          },
        },
      );
    }
    effectiveCurrency = txCurrency;
  }

  await assertNoConfirmedTransfer(
    tx,
    doc.workspace_id,
    doc.scope_id,
    requestedTxIds,
  );

  // 7. Enforce per-transaction over-allocation cap across ALL documents (serialized by FOR UPDATE)
  if (requestedTxIds.length > 0) {
    const otherAllocRes = await tx.client.query<{
      transaction_id: string;
      other_allocated_minor: string;
    }>(
      `SELECT
         transaction_id,
         COALESCE(SUM(allocated_minor), 0)::text AS other_allocated_minor
       FROM public.document_transaction_links
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = ANY($3::uuid[])
         AND document_id <> $4::uuid
       GROUP BY transaction_id`,
      [doc.workspace_id, doc.scope_id, requestedTxIds, doc.id],
    );
    const otherByTxId = new Map(
      otherAllocRes.rows.map((r) => [
        r.transaction_id,
        BigInt(r.other_allocated_minor),
      ]),
    );

    for (const link of normalizedLinks) {
      const txRow = lockedByTxId.get(link.transactionId)!;
      const txCap = absBigInt(BigInt(txRow.amount_minor));
      const alreadyAllocated = otherByTxId.get(link.transactionId) ?? 0n;
      if (alreadyAllocated + link.allocatedMinor > txCap) {
        throw new ValidationError(
          `Allocated amount (${(alreadyAllocated + link.allocatedMinor).toString(10)}) exceeds transaction amount (${txCap.toString(10)})`,
          {
            code: "LINK_ALLOCATION_EXCEEDS_TRANSACTION",
            details: {
              transactionId: link.transactionId,
              transactionAmountMinor: txCap.toString(10),
              alreadyAllocatedMinor: alreadyAllocated.toString(10),
              requestedMinor: link.allocatedMinor.toString(10),
            },
          },
        );
      }
    }
  }

  // 8. Atomically apply diff: delete removed, update changed, insert new
  const requestedSet = new Set(requestedTxIds);
  const toDeleteTxIds = existingRes.rows
    .map((r) => r.transaction_id)
    .filter((txId) => !requestedSet.has(txId));

  if (toDeleteTxIds.length > 0) {
    await tx.client.query(
      `DELETE FROM public.document_transaction_links
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND document_id = $3::uuid
         AND transaction_id = ANY($4::uuid[])`,
      [doc.workspace_id, doc.scope_id, doc.id, toDeleteTxIds],
    );
  }

  for (const link of normalizedLinks) {
    const prev = existingByTxId.get(link.transactionId);
    if (prev) {
      if (BigInt(prev.allocated_minor) !== link.allocatedMinor) {
        await tx.client.query(
          `UPDATE public.document_transaction_links
           SET allocated_minor = $4::bigint,
               updated_at = now(),
               revision = revision + 1
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND id = $3::uuid`,
          [
            doc.workspace_id,
            doc.scope_id,
            prev.id,
            link.allocatedMinor.toString(10),
          ],
        );
      }
    } else {
      try {
        await tx.client.query(
          `INSERT INTO public.document_transaction_links (
             workspace_id,
             scope_id,
             owner_user_id,
             visibility,
             document_id,
             transaction_id,
             allocated_minor
           )
           VALUES (
             $1::uuid,
             $2::uuid,
             $3::uuid,
             $4::text,
             $5::uuid,
             $6::uuid,
             $7::bigint
           )`,
          [
            doc.workspace_id,
            doc.scope_id,
            doc.owner_user_id,
            doc.visibility,
            doc.id,
            link.transactionId,
            link.allocatedMinor.toString(10),
          ],
        );
      } catch (err) {
        if (
          err &&
          typeof err === "object" &&
          (err as { code?: unknown }).code === "23514" &&
          (err as { constraint?: unknown }).constraint ===
            "enforce_posted_transaction_link"
        ) {
          throw new ConflictError(
            "Cannot link a document to a voided transaction",
            {
              code: "TRANSACTION_VOIDED",
              details: { transactionId: link.transactionId },
              cause: err,
            },
          );
        }
        throw err;
      }
    }
  }

  await tx.client.query(
    `UPDATE public.documents
     SET updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );

  return loadDocumentLinks(tx, doc.workspace_id, doc.scope_id, doc.id);
}

/**
 * Replaces manual receipt line items (with discounts & same-scope categories)
 * and immediately refreshes `public.documents.search_tsv`.
 */
export async function saveReceiptItems(
  tx: Tx,
  _ctx: Ctx,
  documentId: Id,
  items: readonly ReceiptItemSaveInput[],
  options: {
    readonly validateTotal?: boolean;
    readonly expectedDocumentRevision?: bigint | string;
    readonly isPatRequest?: boolean;
  } = {},
): Promise<ReceiptItemDto[]> {
  if (!Array.isArray(items)) {
    throw new ValidationError("items must be an array", {
      code: "VALIDATION_ERROR",
    });
  }
  if (items.length > MAX_RECEIPT_ITEMS) {
    throw new ValidationError(
      `A receipt can contain at most ${MAX_RECEIPT_ITEMS} line items`,
      { code: "TOO_MANY_RECEIPT_ITEMS" },
    );
  }

  const doc = await lockReadyDocumentForUpdate(tx, documentId);

  if (options.expectedDocumentRevision !== undefined) {
    const expectedDocRev = assertPgBigInt(
      typeof options.expectedDocumentRevision === "bigint"
        ? options.expectedDocumentRevision
        : BigInt(options.expectedDocumentRevision),
      "expectedDocumentRevision",
    );
    if (BigInt(doc.revision) !== expectedDocRev) {
      throw new ConflictError("Document revision mismatch; reload and retry", {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: expectedDocRev.toString(10),
          currentRevision: doc.revision,
        },
      });
    }
  }

  const existingItemsRes = await tx.client.query<{
    id: string;
    line_no: number;
    label: string;
    quantity_milli: number;
    gross_minor: string;
    discount_minor: string;
    amount_minor: string;
    category_id: string | null;
    asset_id: string | null;
    notes: string | null;
    revision: string;
  }>(
    `SELECT
       id,
       line_no,
       label,
       quantity_milli,
       gross_minor::text AS gross_minor,
       discount_minor::text AS discount_minor,
       amount_minor::text AS amount_minor,
       category_id,
       asset_id,
       notes,
       revision::text AS revision
     FROM public.receipt_items
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid
     ORDER BY line_no ASC, id ASC
     FOR UPDATE`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );
  const existingById = new Map<
    Id,
    {
      readonly id: Id;
      readonly lineNo: number;
      readonly label: string;
      readonly quantityMilli: number;
      readonly grossMinor: bigint;
      readonly discountMinor: bigint;
      readonly amountMinor: bigint;
      readonly categoryId: Id | null;
      readonly assetId: Id | null;
      readonly notes: string | null;
      readonly revision: bigint;
    }
  >();
  for (const row of existingItemsRes.rows) {
    existingById.set(row.id, {
      id: row.id,
      lineNo: Number(row.line_no),
      label: row.label,
      quantityMilli: Number(row.quantity_milli),
      grossMinor: BigInt(row.gross_minor),
      discountMinor: BigInt(row.discount_minor),
      amountMinor: BigInt(row.amount_minor),
      categoryId: row.category_id,
      assetId: row.asset_id,
      notes: row.notes,
      revision: BigInt(row.revision),
    });
  }

  const seenInputIds = new Set<Id>();
  const preservedExistingIds = new Set<Id>();
  const uniqueCategoryIds = new Set<string>();
  const uniqueAssetIds = new Set<string>();
  let requiresAssetCostsModule = false;
  const normalized: Array<{
    readonly existingId: Id | null;
    readonly lineNo: number;
    readonly label: string;
    readonly quantityMilli: number;
    readonly grossMinor: bigint;
    readonly discountMinor: bigint;
    readonly amountMinor: bigint;
    readonly categoryId: Id | null;
    readonly assetId: Id | null;
    readonly notes: string | null;
  }> = [];
  let itemsNetSum = 0n;

  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i]!;
    const label = typeof raw.label === "string" ? raw.label.trim() : "";
    if (label.length === 0 || label.length > 200) {
      throw new ValidationError(
        `items[${i}].label must be between 1 and 200 characters`,
        { code: "INVALID_RECEIPT_ITEM_LABEL" },
      );
    }
    assertNoCardSecretsInText(label, `items[${i}].label`);

    const quantityMilli =
      raw.quantityMilli !== undefined ? Math.trunc(raw.quantityMilli) : 1000;
    if (!Number.isSafeInteger(quantityMilli) || quantityMilli <= 0) {
      throw new ValidationError(
        `items[${i}].quantityMilli must be a strictly positive integer`,
        { code: "INVALID_RECEIPT_ITEM_QUANTITY" },
      );
    }

    const grossMinor = assertPgBigInt(
      typeof raw.grossMinor === "bigint"
        ? raw.grossMinor
        : BigInt(raw.grossMinor),
      `items[${i}].grossMinor`,
    );
    const discountMinor = assertPgBigInt(
      raw.discountMinor !== undefined
        ? typeof raw.discountMinor === "bigint"
          ? raw.discountMinor
          : BigInt(raw.discountMinor)
        : 0n,
      `items[${i}].discountMinor`,
    );
    if (grossMinor < 0n || discountMinor < 0n) {
      throw new ValidationError(
        `items[${i}] grossMinor and discountMinor must be non-negative`,
        { code: "INVALID_RECEIPT_ITEM_AMOUNT" },
      );
    }
    const amountMinor = assertPgBigInt(
      grossMinor - discountMinor,
      `items[${i}].amountMinor`,
    );
    if (raw.amountMinor !== undefined) {
      const provided = assertPgBigInt(
        typeof raw.amountMinor === "bigint"
          ? raw.amountMinor
          : BigInt(raw.amountMinor),
        `items[${i}].amountMinor`,
      );
      if (provided !== amountMinor) {
        throw new ValidationError(
          `items[${i}].amountMinor must equal grossMinor - discountMinor`,
          { code: "INVALID_RECEIPT_ITEM_AMOUNT" },
        );
      }
    }

    let categoryId: Id | null = null;
    if (raw.categoryId !== undefined && raw.categoryId !== null) {
      if (!isUuid(raw.categoryId)) {
        throw new ValidationError(
          `items[${i}].categoryId must be a valid UUID`,
          { code: "INVALID_CATEGORY" },
        );
      }
      categoryId = raw.categoryId;
      uniqueCategoryIds.add(raw.categoryId);
    }

    const lineNo = i + 1;
    let existingId: Id | null = null;
    let prevAssetId: Id | null = null;

    if (raw.id !== undefined) {
      if (!isUuid(raw.id)) {
        throw new ValidationError(`items[${i}].id must be a valid UUID`, {
          code: "INVALID_RECEIPT_ITEM_ID",
        });
      }
      if (seenInputIds.has(raw.id)) {
        throw new ValidationError(
          `Duplicate receipt item id "${raw.id}" in items payload`,
          { code: "DUPLICATE_RECEIPT_ITEM_ID" },
        );
      }
      seenInputIds.add(raw.id);
      const existing = existingById.get(raw.id);
      if (!existing) {
        throw new ConflictError(
          "Receipt item was deleted or replaced concurrently; reload and retry",
          {
            code: "REVISION_CONFLICT",
            details: { itemId: raw.id },
          },
        );
      }
      if (raw.revision !== undefined) {
        const expectedItemRev = assertPgBigInt(
          typeof raw.revision === "bigint"
            ? raw.revision
            : BigInt(raw.revision),
          `items[${i}].revision`,
        );
        if (existing.revision !== expectedItemRev) {
          throw new ConflictError(
            "Receipt item revision mismatch; reload and retry",
            {
              code: "REVISION_CONFLICT",
              details: {
                itemId: raw.id,
                expectedRevision: expectedItemRev.toString(10),
                currentRevision: existing.revision.toString(10),
              },
            },
          );
        }
      }
      existingId = existing.id;
      prevAssetId = existing.assetId;
      preservedExistingIds.add(existing.id);
    }

    let assetId: Id | null = prevAssetId;
    if (raw.assetId !== undefined) {
      if (raw.assetId !== null) {
        if (!isUuid(raw.assetId)) {
          throw new ValidationError(
            `items[${i}].assetId must be a valid UUID`,
            { code: "INVALID_ASSET_ID" },
          );
        }
        assetId = raw.assetId;
        uniqueAssetIds.add(raw.assetId);
      } else {
        assetId = null;
      }
      if (assetId !== prevAssetId) {
        requiresAssetCostsModule = true;
      }
    }

    let notes: string | null = null;
    if (raw.notes !== undefined && raw.notes !== null) {
      const trimmedNotes = raw.notes.trim();
      if (trimmedNotes.length > 500) {
        throw new ValidationError(
          `items[${i}].notes must be at most 500 characters`,
          { code: "INVALID_RECEIPT_ITEM_NOTES" },
        );
      }
      notes = trimmedNotes.length > 0 ? trimmedNotes : null;
      assertNoCardSecretsInText(notes, `items[${i}].notes`);
    }

    itemsNetSum += amountMinor;
    normalized.push({
      existingId,
      lineNo,
      label,
      quantityMilli,
      grossMinor,
      discountMinor,
      amountMinor,
      categoryId,
      assetId,
      notes,
    });
  }

  // Gate removing or blindly replacing (without preserving stable ID) any existing
  // item that carries a non-null asset_id behind `asset_costs` module enablement.
  for (const existing of existingById.values()) {
    if (existing.assetId !== null && !preservedExistingIds.has(existing.id)) {
      requiresAssetCostsModule = true;
    }
  }

  // Validate every referenced category exists in the exact same scope and is active
  if (uniqueCategoryIds.size > 0) {
    const categoryIds = [...uniqueCategoryIds];
    const catRes = await tx.client.query<{
      id: string;
      archived_at: Date | string | null;
    }>(
      `SELECT id, archived_at
       FROM public.categories
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])`,
      [doc.workspace_id, doc.scope_id, categoryIds],
    );
    if (catRes.rows.length !== categoryIds.length) {
      throw new ValidationError(
        "One or more receipt item categories do not exist in the document scope",
        { code: "INVALID_CATEGORY" },
      );
    }
    if (catRes.rows.some((r) => r.archived_at !== null)) {
      throw new ValidationError(
        "Archived categories cannot be assigned to receipt items",
        { code: "CATEGORY_ARCHIVED" },
      );
    }
  }

  if (requiresAssetCostsModule) {
    if (options.isPatRequest) {
      throw new ForbiddenError(
        "Modifying asset links on receipt items requires an interactive browser session",
        { code: "SESSION_REQUIRED" },
      );
    }
    if (!(await enabled(tx, "asset_costs"))) {
      throw new ForbiddenError(
        "Module 'asset_costs' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
  }

  if (uniqueAssetIds.size > 0) {
    const assetIds = [...uniqueAssetIds];
    const assetRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.properties
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])`,
      [doc.workspace_id, doc.scope_id, assetIds],
    );
    if (assetRes.rows.length !== assetIds.length) {
      throw new NotFoundError(
        "One or more receipt item assets do not exist in the document scope",
        { code: "NOT_FOUND" },
      );
    }
  }

  // Optional strict sum check against document totalMinor
  if (
    options.validateTotal === true &&
    doc.total_minor !== null &&
    normalized.length > 0
  ) {
    const expectedDocAbs = absBigInt(BigInt(doc.total_minor));
    if (itemsNetSum !== expectedDocAbs) {
      throw new ValidationError(
        `Receipt items sum (${itemsNetSum.toString(10)}) does not equal document total (${expectedDocAbs.toString(10)})`,
        {
          code: "RECEIPT_ITEMS_SUM_MISMATCH",
          details: {
            expectedMinor: expectedDocAbs.toString(10),
            actualMinor: itemsNetSum.toString(10),
            differenceMinor: (itemsNetSum - expectedDocAbs).toString(10),
          },
        },
      );
    }
  }

  const preservedIdsList = [...preservedExistingIds];
  const removedExistingIds = [...existingById.keys()].filter(
    (id) => !preservedExistingIds.has(id),
  );

  // For shared receipts, silently release other members', revoked-consent, or former-member
  // basket references so shared receipt maintenance is never blocked or existence-disclosing.
  if (doc.visibility === "shared" && removedExistingIds.length > 0) {
    await tx.client.query(
      `SELECT app_rls.release_non_owner_or_revoked_basket_refs($1::uuid, $2::uuid, $3::uuid[])`,
      [doc.workspace_id, doc.scope_id, removedExistingIds],
    );
  }

  await tx.client.query("SAVEPOINT sp_save_receipt_items_del");
  try {
    if (preservedIdsList.length === 0) {
      await tx.client.query(
        `DELETE FROM public.receipt_items
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND document_id = $3::uuid`,
        [doc.workspace_id, doc.scope_id, doc.id],
      );
    } else {
      await tx.client.query(
        `DELETE FROM public.receipt_items
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND document_id = $3::uuid
           AND NOT (id = ANY($4::uuid[]))`,
        [doc.workspace_id, doc.scope_id, doc.id, preservedIdsList],
      );
      // Shift line_no out of [1..200] temporarily so reordering preserved items
      // in place never collides with `receipt_items_ws_scope_doc_line_unique`.
      await tx.client.query(
        `UPDATE public.receipt_items
         SET line_no = line_no + 10000
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND document_id = $3::uuid`,
        [doc.workspace_id, doc.scope_id, doc.id],
      );
    }
    await tx.client.query("RELEASE SAVEPOINT sp_save_receipt_items_del");
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      ((err as { code?: unknown }).code === "23503" ||
        (err as { code?: unknown }).code === "23001") &&
      (err as { constraint?: unknown }).constraint ===
        "basket_items_receipt_item_fk"
    ) {
      await tx.client.query("ROLLBACK TO SAVEPOINT sp_save_receipt_items_del");
      await tx.client.query("RELEASE SAVEPOINT sp_save_receipt_items_del");
      let callerOwnsBasketRef = false;
      if (removedExistingIds.length > 0) {
        const ownRefRes = await tx.client.query<{ id: string }>(
          `SELECT bi.id
           FROM public.basket_items AS bi
           JOIN public.inflation_baskets AS ib
             ON ib.workspace_id = bi.workspace_id
            AND ib.scope_id = bi.scope_id
            AND ib.owner_user_id = bi.owner_user_id
            AND ib.id = bi.basket_id
           WHERE bi.workspace_id = $1::uuid
             AND bi.receipt_item_scope_id = $2::uuid
             AND bi.receipt_item_id = ANY($3::uuid[])
             AND ib.consent_granted = true
           LIMIT 1`,
          [doc.workspace_id, doc.scope_id, removedExistingIds],
        );
        callerOwnsBasketRef = ownRefRes.rows.length > 0;
      }
      if (callerOwnsBasketRef) {
        throw new ConflictError(
          "Cannot remove a receipt item that is referenced by a personal inflation basket; remove it from the basket first",
          {
            code: "RECEIPT_ITEM_IN_INFLATION_BASKET",
            cause: err,
          },
        );
      }
      throw new ConflictError("Resource is currently in use", {
        code: "RESOURCE_IN_USE",
        cause: err,
      });
    }
    throw err;
  }

  for (const item of normalized) {
    if (item.existingId !== null) {
      const prev = existingById.get(item.existingId);
      const contentChanged =
        !prev ||
        prev.label !== item.label ||
        prev.quantityMilli !== item.quantityMilli ||
        prev.grossMinor !== item.grossMinor ||
        prev.discountMinor !== item.discountMinor ||
        prev.amountMinor !== item.amountMinor ||
        prev.categoryId !== item.categoryId ||
        prev.assetId !== item.assetId ||
        prev.notes !== item.notes;
      await tx.client.query(
        `UPDATE public.receipt_items
         SET line_no = $5::integer,
             label = $6::text,
             quantity_milli = $7::integer,
             gross_minor = $8::bigint,
             discount_minor = $9::bigint,
             amount_minor = $10::bigint,
             category_id = $11::uuid,
             asset_id = $12::uuid,
             notes = $13::text,
             updated_at = CASE WHEN $14::boolean THEN now() ELSE updated_at END,
             revision = CASE WHEN $14::boolean THEN revision + 1 ELSE revision END
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND document_id = $3::uuid
           AND id = $4::uuid`,
        [
          doc.workspace_id,
          doc.scope_id,
          doc.id,
          item.existingId,
          item.lineNo,
          item.label,
          item.quantityMilli,
          item.grossMinor.toString(10),
          item.discountMinor.toString(10),
          item.amountMinor.toString(10),
          item.categoryId,
          item.assetId,
          item.notes,
          contentChanged,
        ],
      );
    } else {
      await tx.client.query(
        `INSERT INTO public.receipt_items (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           document_id,
           line_no,
           label,
           quantity_milli,
           gross_minor,
           discount_minor,
           amount_minor,
           category_id,
           asset_id,
           notes
         )
         VALUES (
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           $5::uuid,
           $6::integer,
           $7::text,
           $8::integer,
           $9::bigint,
           $10::bigint,
           $11::bigint,
           $12::uuid,
           $13::uuid,
           $14::text
         )`,
        [
          doc.workspace_id,
          doc.scope_id,
          doc.owner_user_id,
          doc.visibility,
          doc.id,
          item.lineNo,
          item.label,
          item.quantityMilli,
          item.grossMinor.toString(10),
          item.discountMinor.toString(10),
          item.amountMinor.toString(10),
          item.categoryId,
          item.assetId,
          item.notes,
        ],
      );
    }
  }

  const docUpdatedRes = await tx.client.query<{ revision: string }>(
    `UPDATE public.documents
     SET updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING revision::text AS revision`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );

  await refreshDocumentSearchTsv(tx, doc.workspace_id, doc.scope_id, doc.id);

  const nextRevision =
    docUpdatedRes.rows[0]?.revision ?? String(BigInt(doc.revision) + 1n);
  const docScope: Scope = {
    workspace_id: doc.workspace_id,
    scope_id: doc.scope_id,
    owner_user_id: doc.owner_user_id,
    visibility: doc.visibility,
  };
  await enqueue(DOCUMENT_REINDEX_JOB_KIND, doc.id, `rev-${nextRevision}`, {
    tx,
    scope: docScope,
    moduleKey: "receipts_invoices",
  });

  return loadDocumentItems(tx, doc.workspace_id, doc.scope_id, doc.id);
}

/**
 * Brief domain interface: `applyItems(tx: Tx, receiptId: Id): Promise<ApplyItemsResult>`
 * (assignable to `Promise<void>` for callers that ignore the return value).
 *
 * Validates full sum of manual receipt items against BOTH `documents.total_minor`
 * (when set) AND the linked transaction's exact amount, rejects any mismatch
 * with `422 RECEIPT_ITEMS_SUM_MISMATCH`, and calls M1-11 `split()` onto the
 * linked transaction WITHOUT modifying `transactions.amount_minor` or
 * re-debiting the account balance.
 */
export async function applyItems(
  tx: Tx,
  receiptId: Id,
  options: ApplyItemsOptions = {},
): Promise<ApplyItemsResult> {
  const doc = await lockReadyDocumentForUpdate(tx, receiptId);

  const items = await loadDocumentItems(
    tx,
    doc.workspace_id,
    doc.scope_id,
    doc.id,
  );
  if (items.length === 0) {
    throw new ValidationError("Receipt has no items to apply", {
      code: "RECEIPT_ITEMS_EMPTY",
    });
  }

  let itemsNetSum = 0n;
  for (const item of items) {
    itemsNetSum += BigInt(item.amountMinor);
  }

  // 1. Validate against document total_minor FIRST (e.g., 600 + 401 = 1001 vs 1000 -> 422)
  if (doc.total_minor !== null) {
    const expectedDocAbs = absBigInt(BigInt(doc.total_minor));
    if (itemsNetSum !== expectedDocAbs) {
      throw new ValidationError(
        `Receipt items sum (${itemsNetSum.toString(10)}) does not equal document total (${expectedDocAbs.toString(10)})`,
        {
          code: "RECEIPT_ITEMS_SUM_MISMATCH",
          details: {
            expectedMinor: expectedDocAbs.toString(10),
            actualMinor: itemsNetSum.toString(10),
            differenceMinor: (itemsNetSum - expectedDocAbs).toString(10),
          },
        },
      );
    }
  }

  // 2. Resolve target linked transaction
  const linksRes = await tx.client.query<{
    transaction_id: string;
    allocated_minor: string;
  }>(
    `SELECT transaction_id, allocated_minor::text AS allocated_minor
     FROM public.document_transaction_links
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND document_id = $3::uuid
     ORDER BY transaction_id ASC`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );

  if (linksRes.rows.length === 0) {
    throw new ValidationError(
      "Document must be linked to a posted transaction before applying receipt items",
      { code: "RECEIPT_NOT_LINKED" },
    );
  }

  let targetLink: { readonly transaction_id: string; readonly allocated_minor: string };
  if (options.transactionId !== undefined) {
    if (!isUuid(options.transactionId)) {
      throw new ValidationError("Invalid transactionId: expected UUID", {
        code: "INVALID_TRANSACTION_ID",
      });
    }
    const found = linksRes.rows.find(
      (l) => l.transaction_id === options.transactionId,
    );
    if (!found) {
      throw new ValidationError(
        "Specified transactionId is not linked to this document",
        { code: "RECEIPT_NOT_LINKED" },
      );
    }
    targetLink = found;
  } else if (linksRes.rows.length === 1) {
    targetLink = linksRes.rows[0]!;
  } else {
    throw new ValidationError(
      "Document is linked to multiple transactions; specify transactionId or link 1:1 before applying splits",
      { code: "RECEIPT_MULTIPLE_LINKS" },
    );
  }

  // 3. Lock target transaction (canonical order: documents -> transactions)
  const txRes = await tx.client.query<LockedTxRow>(
    `SELECT
       id, workspace_id, scope_id, account_id,
       amount_minor::text AS amount_minor,
       currency, status, voided_at, posting_kind
     FROM public.transactions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [targetLink.transaction_id],
  );
  const txRow = txRes.rows[0];
  if (!txRow) {
    throw new NotFoundError("Linked transaction not found", {
      code: "NOT_FOUND",
    });
  }
  if (txRow.posting_kind === "balance_adjustment") {
    throw new ValidationError(
      "Balance adjustment transactions cannot receive receipt item splits",
      {
        code: "BALANCE_ADJUSTMENT_FORBIDDEN",
        details: { transactionId: txRow.id },
      },
    );
  }
  if (txRow.status === "voided" || txRow.voided_at !== null) {
    throw new ConflictError("Cannot apply receipt items to a voided transaction", {
      code: "TRANSACTION_VOIDED",
    });
  }

  const txAmountMinor = assertPgBigInt(
    BigInt(txRow.amount_minor),
    "transactions.amount_minor",
  );
  const txAbsMinor = absBigInt(txAmountMinor);
  const linkAllocatedMinor = BigInt(targetLink.allocated_minor);

  // Full sum check against linked transaction & full 1:1 allocation
  if (itemsNetSum !== txAbsMinor || linkAllocatedMinor !== txAbsMinor) {
    throw new ValidationError(
      `Receipt items sum (${itemsNetSum.toString(10)}) does not match linked transaction amount (${txAbsMinor.toString(10)})`,
      {
        code: "RECEIPT_ITEMS_SUM_MISMATCH",
        details: {
          expectedMinor: txAbsMinor.toString(10),
          actualMinor: itemsNetSum.toString(10),
          allocatedMinor: linkAllocatedMinor.toString(10),
          differenceMinor: (itemsNetSum - txAbsMinor).toString(10),
        },
      },
    );
  }

  // 4. Build signed M1-11 split parts, allocating uncategorized basket-level discounts
  //    proportionally across positive categorized lines via Largest-Remainder.
  const txSign = txAmountMinor < 0n ? -1n : 1n;
  const fallbackCategoryId = options.fallbackCategoryId ?? null;
  if (fallbackCategoryId !== null && !isUuid(fallbackCategoryId)) {
    throw new ValidationError("Invalid fallbackCategoryId: expected UUID", {
      code: "INVALID_CATEGORY",
    });
  }

  let uncategorizedDiscountSum = 0n;
  const categorizedEntries: Array<{
    readonly categoryId: Id;
    amountMinor: bigint;
    readonly note: string;
  }> = [];

  for (const item of items) {
    const itemNet = BigInt(item.amountMinor);
    const resolvedCategory = item.categoryId ?? fallbackCategoryId;

    if (itemNet < 0n && resolvedCategory === null) {
      // Uncategorized basket-level discount/coupon line -> allocate across positive categorized lines
      uncategorizedDiscountSum += itemNet;
      continue;
    }
    if (itemNet === 0n && resolvedCategory === null) {
      // Zero-net uncategorized free line -> omit cleanly from splits
      continue;
    }
    if (resolvedCategory === null) {
      throw new ValidationError(
        `Receipt item #${item.lineNo} ("${item.label}") requires a category before applying splits`,
        {
          code: "RECEIPT_ITEM_CATEGORY_REQUIRED",
          details: { lineNo: item.lineNo },
        },
      );
    }

    categorizedEntries.push({
      categoryId: resolvedCategory,
      amountMinor: itemNet,
      note: item.label.trim().slice(0, 240),
    });
  }

  if (categorizedEntries.length === 0) {
    throw new ValidationError(
      "At least one categorized receipt item is required to apply transaction splits",
      { code: "RECEIPT_ITEM_CATEGORY_REQUIRED" },
    );
  }

  if (uncategorizedDiscountSum < 0n) {
    const positiveIndices: number[] = [];
    const positiveWeights: bigint[] = [];
    for (let i = 0; i < categorizedEntries.length; i += 1) {
      if (categorizedEntries[i]!.amountMinor > 0n) {
        positiveIndices.push(i);
        positiveWeights.push(categorizedEntries[i]!.amountMinor);
      }
    }
    if (positiveIndices.length === 0) {
      throw new ValidationError(
        "Uncategorized basket discount lines require at least one positive categorized receipt item",
        { code: "RECEIPT_ITEM_CATEGORY_REQUIRED" },
      );
    }
    const allocatedDiscounts = allocateLargestRemainder(
      uncategorizedDiscountSum,
      positiveWeights,
    );
    for (let k = 0; k < positiveIndices.length; k += 1) {
      categorizedEntries[positiveIndices[k]!]!.amountMinor +=
        allocatedDiscounts[k]!;
    }
  }

  const splitParts = categorizedEntries.map((entry) => ({
    category: entry.categoryId,
    minor: txSign * entry.amountMinor,
    note: entry.note,
  }));

  // 5. Apply splits via M1-11 split() — never alters transactions.amount_minor or account balance!
  await split(tx, txRow.id, splitParts);
  // Document-driven splits supersede any prior automatic rule origin
  await clearCategoryOrigin(tx, txRow.workspace_id, txRow.scope_id, txRow.id);

  const transaction = await loadTransactionDtoById(tx, txRow.id);
  return {
    documentId: doc.id,
    transactionId: txRow.id,
    transaction,
    itemsNetMinor: itemsNetSum,
    appliedSplitsCount: splitParts.length,
  };
}

/**
 * Prepares FX outside the write transaction for `POST /documents/:id/create-transaction`
 * (resolving effective `bookedOn` from `input.bookedOn ?? doc.captured_on`).
 */
export async function prepareCreateDocumentTransactionFx(
  runScoped: ScopedRunner,
  documentId: Id,
  input: CreateDocumentTransactionBodyDto,
  fxOptions: FixOptions = {},
): Promise<PreparedFxQuote> {
  assertNoCardSecretsInText(input.payee ?? null, "payee");
  assertNoCardSecretsInText(input.title ?? null, "title");
  assertNoCardSecretsInText(input.costCenter ?? null, "costCenter");

  const resolvedBookedOn = await runScoped(async (rtx) => {
    const doc = await loadReadyDocumentRow(rtx, documentId);
    if (!doc) {
      throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
    }
    if (doc.source_settlement_id !== null) {
      throw new ConflictError(
        "Settlement-managed shared document copy cannot be modified directly",
        { code: "SETTLEMENT_MANAGED_DOCUMENT" },
      );
    }

    const accRes = await rtx.client.query<{
      workspace_id: string;
      scope_id: string;
      currency: string;
    }>(
      `SELECT workspace_id, scope_id, currency
       FROM public.accounts
       WHERE id = $1::uuid
       LIMIT 1`,
      [input.accountId],
    );
    const acc = accRes.rows[0];
    if (!acc) {
      throw new NotFoundError("Account not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (acc.workspace_id !== doc.workspace_id || acc.scope_id !== doc.scope_id) {
      throw new ValidationError(
        "Target account must belong to the exact same scope as the document",
        { code: "SCOPE_MISMATCH" },
      );
    }
    const accCurrency = normalizeCurrency(acc.currency);
    if (doc.currency !== null && normalizeCurrency(doc.currency) !== accCurrency) {
      throw new ValidationError(
        `Account currency (${accCurrency}) does not match document currency (${normalizeCurrency(doc.currency)})`,
        { code: "CURRENCY_MISMATCH" },
      );
    }
    const existingCurrenciesRes = await rtx.client.query<{ tx_currency: string }>(
      `SELECT DISTINCT t.currency AS tx_currency
       FROM public.document_transaction_links l
       INNER JOIN public.transactions t
         ON t.workspace_id = l.workspace_id
        AND t.scope_id = l.scope_id
        AND t.id = l.transaction_id
       WHERE l.workspace_id = $1::uuid
         AND l.scope_id = $2::uuid
         AND l.document_id = $3::uuid`,
      [doc.workspace_id, doc.scope_id, doc.id],
    );
    for (const row of existingCurrenciesRes.rows) {
      const linkedCurrency = normalizeCurrency(row.tx_currency);
      if (linkedCurrency !== accCurrency) {
        throw new ValidationError(
          `Account currency (${accCurrency}) does not match existing linked transaction currency (${linkedCurrency})`,
          {
            code: "CURRENCY_MISMATCH",
            details: {
              documentCurrency: linkedCurrency,
              transactionCurrency: accCurrency,
            },
          },
        );
      }
    }

    const effectiveDay =
      input.bookedOn ??
      (doc.captured_on ? String(doc.captured_on).slice(0, 10) : null);
    if (!effectiveDay) {
      throw new ValidationError(
        "bookedOn is required when the document has no capturedOn date",
        { code: "BOOKED_ON_REQUIRED" },
      );
    }
    return assertIsoDay(effectiveDay);
  });

  return prepareCreateTransactionFx(
    runScoped,
    {
      accountId: input.accountId,
      bookedOn: resolvedBookedOn,
      amountMinor: input.amountMinor ?? "-1",
      payee: input.payee ?? "",
      title: input.title ?? "",
    },
    fxOptions,
  );
}

/**
 * Atomically posts ONE new transaction via M1-11 `post()` (`createTransaction`)
 * AND links it to `documentId` inside the same database transaction.
 * Prevents cross-scope posting and over-allocation beyond `document.total_minor`.
 */
export async function createTransactionForDocument(
  tx: Tx,
  ctx: Ctx,
  documentId: Id,
  input: CreateDocumentTransactionBodyDto,
  preparedFx?: PreparedFxQuote,
): Promise<CreateDocumentTransactionResult> {
  assertNoCardSecretsInText(input.payee ?? null, "payee");
  assertNoCardSecretsInText(input.title ?? null, "title");
  assertNoCardSecretsInText(input.costCenter ?? null, "costCenter");

  // 1. Lock document first (canonical lock order: documents -> accounts -> transactions)
  const doc = await lockReadyDocumentForUpdate(tx, documentId);

  // 2. Validate account belongs to the EXACT same scope & matching currency
  const accRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    currency: string;
    archived_at: Date | string | null;
  }>(
    `SELECT id, workspace_id, scope_id, currency, archived_at
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1
     FOR SHARE`,
    [input.accountId],
  );
  const acc = accRes.rows[0];
  if (!acc) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (acc.workspace_id !== doc.workspace_id || acc.scope_id !== doc.scope_id) {
    throw new ValidationError(
      "Target account must belong to the exact same scope as the document",
      { code: "SCOPE_MISMATCH" },
    );
  }
  if (acc.archived_at !== null) {
    throw new ConflictError("Cannot post transaction to an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }
  const accCurrency = normalizeCurrency(acc.currency);
  if (doc.currency !== null && normalizeCurrency(doc.currency) !== accCurrency) {
    throw new ValidationError(
      `Account currency (${accCurrency}) does not match document currency (${normalizeCurrency(doc.currency)})`,
      { code: "CURRENCY_MISMATCH" },
    );
  }

  // 3. Resolve bookedOn, amountMinor, and allocatedMinor
  const effectiveBookedOnRaw =
    input.bookedOn ??
    (doc.captured_on ? String(doc.captured_on).slice(0, 10) : null);
  if (!effectiveBookedOnRaw) {
    throw new ValidationError(
      "bookedOn is required when the document has no capturedOn date",
      { code: "BOOKED_ON_REQUIRED" },
    );
  }
  const bookedOn = assertIsoDay(effectiveBookedOnRaw);

  let amountMinor: bigint;
  if (input.amountMinor !== undefined) {
    amountMinor = assertPgBigInt(BigInt(input.amountMinor), "amountMinor");
  } else if (doc.total_minor !== null && BigInt(doc.total_minor) !== 0n) {
    amountMinor = -absBigInt(BigInt(doc.total_minor));
  } else {
    throw new ValidationError(
      "amountMinor is required when the document has no non-zero totalMinor",
      { code: "AMOUNT_REQUIRED" },
    );
  }
  if (amountMinor === 0n) {
    throw new ValidationError("Transaction amountMinor must be non-zero", {
      code: "AMOUNT_REQUIRED",
    });
  }

  const absTxMinor = absBigInt(amountMinor);
  const allocatedMinor =
    input.allocatedMinor !== undefined
      ? assertPgBigInt(BigInt(input.allocatedMinor), "allocatedMinor")
      : absTxMinor;
  if (allocatedMinor <= 0n || allocatedMinor > absTxMinor) {
    throw new ValidationError(
      "allocatedMinor must be positive and cannot exceed the transaction amount",
      { code: "LINK_ALLOCATION_EXCEEDS_TRANSACTION" },
    );
  }

  // 4. Prevent mixed-currency links (when doc.currency IS NULL) & double-posting beyond document.total_minor
  const existingLinksRes = await tx.client.query<{
    allocated_minor: string;
    tx_currency: string;
  }>(
    `SELECT
       l.allocated_minor::text AS allocated_minor,
       t.currency AS tx_currency
     FROM public.document_transaction_links l
     INNER JOIN public.transactions t
       ON t.workspace_id = l.workspace_id
      AND t.scope_id = l.scope_id
      AND t.id = l.transaction_id
     WHERE l.workspace_id = $1::uuid
       AND l.scope_id = $2::uuid
       AND l.document_id = $3::uuid`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );
  let existingDocAllocated = 0n;
  for (const existingRow of existingLinksRes.rows) {
    existingDocAllocated += BigInt(existingRow.allocated_minor);
    const linkedCurrency = normalizeCurrency(existingRow.tx_currency);
    if (linkedCurrency !== accCurrency) {
      throw new ValidationError(
        `Account currency (${accCurrency}) does not match existing linked transaction currency (${linkedCurrency})`,
        {
          code: "CURRENCY_MISMATCH",
          details: {
            documentCurrency: linkedCurrency,
            transactionCurrency: accCurrency,
          },
        },
      );
    }
  }
  if (doc.total_minor !== null) {
    const docCap = absBigInt(BigInt(doc.total_minor));
    if (existingDocAllocated + allocatedMinor > docCap) {
      throw new ValidationError(
        "Creating and linking this transaction would exceed the document total",
        {
          code: "LINK_ALLOCATION_EXCEEDS_DOCUMENT",
          details: {
            documentTotalMinor: docCap.toString(10),
            alreadyAllocatedMinor: existingDocAllocated.toString(10),
            requestedMinor: allocatedMinor.toString(10),
          },
        },
      );
    }
  }

  // 5. Resolve document-level category precedence before posting:
  //    explicit manual categoryId > document receipt_items categories > automatic rules.
  let effectiveCategoryInput: { readonly categoryId?: Id | null } = {};
  if (input.categoryId !== undefined) {
    effectiveCategoryInput = { categoryId: input.categoryId };
  } else {
    const docItems = await loadDocumentItems(
      tx,
      doc.workspace_id,
      doc.scope_id,
      doc.id,
    );
    const nonZeroItems = docItems.filter(
      (item) => BigInt(item.amountMinor) !== 0n,
    );
    const distinctDocCategories = new Set<Id>();
    for (const item of nonZeroItems) {
      if (item.categoryId !== null) {
        distinctDocCategories.add(item.categoryId);
      }
    }
    if (
      distinctDocCategories.size === 1 &&
      nonZeroItems.every((item) => item.categoryId !== null)
    ) {
      effectiveCategoryInput = { categoryId: [...distinctDocCategories][0]! };
    } else if (distinctDocCategories.size >= 1) {
      // Document carries multi-category or partially categorized receipt lines;
      // do not let automatic rules override document precedence.
      effectiveCategoryInput = { categoryId: null };
    }
  }

  // Create posted transaction via M1-11 post() (debits account ONCE)
  const createdTx = await createTransaction(
    tx,
    ctx,
    {
      accountId: acc.id,
      bookedOn,
      ...(input.occurredOn !== undefined ? { occurredOn: input.occurredOn } : {}),
      amountMinor: amountMinor.toString(10),
      payee: input.payee ?? doc.vendor_name ?? "",
      title: input.title ?? doc.original_filename ?? "",
      ...effectiveCategoryInput,
      ...(input.paymentMethodId !== undefined
        ? { paymentMethodId: input.paymentMethodId }
        : {}),
      ...(input.taxDeductiblePctBps !== undefined
        ? { taxDeductiblePctBps: input.taxDeductiblePctBps }
        : {}),
      ...(input.costCenter !== undefined ? { costCenter: input.costCenter } : {}),
      source: "manual",
    },
    preparedFx,
  );

  // 6. Atomically insert the 1:1 link inside the SAME DB transaction
  await tx.client.query(
    `INSERT INTO public.document_transaction_links (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       document_id,
       transaction_id,
       allocated_minor
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $3::uuid,
       $4::text,
       $5::uuid,
       $6::uuid,
       $7::bigint
     )`,
    [
      doc.workspace_id,
      doc.scope_id,
      doc.owner_user_id,
      doc.visibility,
      doc.id,
      createdTx.id,
      allocatedMinor.toString(10),
    ],
  );

  await tx.client.query(
    `UPDATE public.documents
     SET updated_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid`,
    [doc.workspace_id, doc.scope_id, doc.id],
  );

  const detail = await getDocumentDetail(tx, ctx, doc.id);
  return { detail, transaction: createdTx };
}

function schedulePostCommitAudit(
  tx: Tx,
  options: RegisterDocumentMatchRoutesOptions,
  request: FastifyRequest,
  params: {
    readonly actor: Id;
    readonly action: string;
    readonly result: AuditResult;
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
          scope: null,
        },
        options.auditDb ? { db: options.auditDb } : {},
      );
    } catch {
      // Best-effort audit logging must never break committed responses
    }
  };

  const registered = registerAfterCommit(tx, emit);
  if (!registered) {
    void emit();
  }
}

export function registerDocumentMatchRoutes(
  app: FastifyInstance,
  options: RegisterDocumentMatchRoutesOptions = {},
): void {
  // 1. GET /api/v1/documents/:id
  registerV1Route(app, {
    method: "GET",
    path: "/documents/:id",
    scope: "read:receipts",
    idempotent: false,
    summary:
      "Retrieve safe document metadata, warranties, manual receipt items, and N:M transaction links without exposing storage keys or cryptographic fields",
    tags: ["documents"],
    paramsSchema: DocumentIdParamsSchema,
    responseSchema: DocumentDetailResponseSchema,
    handler: async ({ ctx, params, withScope: runScoped }) => {
      const detail = await runScoped((tx) =>
        getDocumentDetail(tx, ctx, params.id),
      );
      return {
        statusCode: 200,
        body: detail,
      };
    },
  });

  // 2. PATCH /api/v1/documents/:id
  registerV1Route(app, {
    method: "PATCH",
    path: "/documents/:id",
    scope: "write:receipts",
    moduleKey: "receipts_invoices",
    idempotent: true,
    summary:
      "Update safe document metadata, B2B fields, warranty dates, and notes while refreshing full-text search index",
    tags: ["documents"],
    paramsSchema: DocumentIdParamsSchema,
    bodySchema: UpdateDocumentMetadataBodySchema,
    responseSchema: DocumentDetailResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const detail = await updateDocumentMetadata(tx!, ctx, params.id, body);
      schedulePostCommitAudit(tx!, options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_UPDATE,
        result: "success",
      });
      return {
        statusCode: 200,
        body: detail,
      };
    },
  });

  // 3. GET /api/v1/documents/:id/suggestions (strictly read-only, ZERO auto-links)
  registerV1Route(app, {
    method: "GET",
    path: "/documents/:id/suggestions",
    scope: "read:receipts",
    idempotent: false,
    summary:
      "Rank same-amount, same-currency posted transaction match candidates by date distance without auto-linking",
    tags: ["documents"],
    paramsSchema: DocumentIdParamsSchema,
    querySchema: DocumentSuggestionsQuerySchema,
    responseSchema: DocumentSuggestionsResponseSchema,
    handler: async ({ params, query, withScope: runScoped }) => {
      const body: DocumentSuggestionsResponseDto = await runScoped(async (tx) => {
        const doc = await loadReadyDocumentRow(tx, params.id);
        if (!doc || doc.staging_state !== "committed") {
          throw new NotFoundError("Document not found", { code: "NOT_FOUND" });
        }

        const effectiveDay =
          query.day ??
          (doc.captured_on ? String(doc.captured_on).slice(0, 10) : null);
        const effectiveCurrency = query.currency ?? doc.currency ?? null;
        const effectiveAmountStr = query.amountMinor ?? doc.total_minor ?? null;
        const windowDays = query.windowDays ?? DEFAULT_SUGGEST_WINDOW_DAYS;
        const allowInflow = query.allowInflow === "true";
        const limit = query.limit ?? DEFAULT_SUGGEST_LIMIT;

        if (
          effectiveDay === null ||
          effectiveCurrency === null ||
          effectiveAmountStr === null
        ) {
          return {
            documentId: doc.id,
            day: effectiveDay,
            currency: effectiveCurrency
              ? normalizeCurrency(effectiveCurrency)
              : null,
            targetMinor: effectiveAmountStr,
            windowDays,
            autoLinkedCount: 0 as const,
            candidates: [],
          };
        }

        const amountMinor = assertPgBigInt(
          BigInt(effectiveAmountStr),
          "amountMinor",
        );
        const normCurrency = normalizeCurrency(effectiveCurrency);
        const candidates = await suggestDetailed(
          tx,
          assertIsoDay(effectiveDay),
          { minor: amountMinor, currency: normCurrency },
          {
            scopeId: doc.scope_id,
            windowDays,
            allowInflow,
            excludeDocumentId: doc.id,
            limit,
          },
        );

        return {
          documentId: doc.id,
          day: assertIsoDay(effectiveDay),
          currency: normCurrency,
          targetMinor: amountMinor.toString(10),
          windowDays,
          autoLinkedCount: 0 as const,
          candidates,
        };
      });

      return {
        statusCode: 200,
        body,
      };
    },
  });

  // 4. PUT /api/v1/documents/:id/links (atomic N:M allocated links replacement)
  registerV1Route(app, {
    method: "PUT",
    path: "/documents/:id/links",
    scope: "write:receipts",
    moduleKey: "receipts_invoices",
    idempotent: true,
    summary:
      "Atomically replace N:M allocated document-transaction links in one transaction without re-debiting account balances",
    tags: ["documents"],
    paramsSchema: DocumentIdParamsSchema,
    bodySchema: ReplaceDocumentLinksBodySchema,
    responseSchema: DocumentDetailResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const typedBody = body as ReplaceDocumentLinksBodyDto;
      await replaceDocumentLinks(
        tx!,
        ctx,
        params.id,
        typedBody.links.map((l) => ({
          transactionId: l.transactionId,
          allocatedMinor: BigInt(l.allocatedMinor),
        })),
      );
      const detail = await getDocumentDetail(tx!, ctx, params.id);
      schedulePostCommitAudit(tx!, options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_LINKS_UPDATE,
        result: "success",
      });
      return {
        statusCode: 200,
        body: detail,
      };
    },
  });

  // 5. POST /api/v1/documents/:id/create-transaction (M1-11 post() + 1:1 link atomically)
  registerV1Route(app, {
    method: "POST",
    path: "/documents/:id/create-transaction",
    scope: "write:receipts",
    additionalScopes: ["write:transactions"],
    moduleKey: "receipts_invoices",
    idempotent: true,
    summary:
      "Post one new ledger transaction via M1-11 post() and link it atomically to this document in the same scope",
    tags: ["documents"],
    paramsSchema: DocumentIdParamsSchema,
    bodySchema: CreateDocumentTransactionBodySchema,
    responseSchema: CreateDocumentTransactionResponseSchema,
    prepare: async ({ params, body, withScope: runScoped }) =>
      prepareCreateDocumentTransactionFx(
        runScoped,
        params.id,
        body,
        options.fxOptions,
      ),
    handler: async ({ request, ctx, params, body, prepared, tx }) => {
      const created = await createTransactionForDocument(
        tx!,
        ctx,
        params.id,
        body,
        prepared,
      );
      schedulePostCommitAudit(tx!, options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_TRANSACTION_CREATE,
        result: "success",
      });
      const responseBody: CreateDocumentTransactionResponseDto = {
        ...created.detail,
        transaction: created.transaction,
      };
      return {
        statusCode: 201,
        body: responseBody,
      };
    },
  });

  // 6. PUT /api/v1/documents/:id/items (manual receipt items + discounts + categories)
  registerV1Route(app, {
    method: "PUT",
    path: "/documents/:id/items",
    scope: "write:receipts",
    moduleKey: "receipts_invoices",
    idempotent: true,
    summary:
      "Replace manual receipt line items, discounts, and categories and refresh full-text search index",
    tags: ["documents"],
    paramsSchema: DocumentIdParamsSchema,
    bodySchema: ReplaceReceiptItemsBodySchema,
    responseSchema: DocumentDetailResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const typedBody = body as ReplaceReceiptItemsBodyDto;
      await saveReceiptItems(
        tx!,
        ctx,
        params.id,
        typedBody.items.map((item) => ({
          ...(item.id !== undefined ? { id: item.id } : {}),
          ...(item.revision !== undefined ? { revision: item.revision } : {}),
          label: item.label,
          ...(item.quantityMilli !== undefined
            ? { quantityMilli: item.quantityMilli }
            : {}),
          grossMinor: BigInt(item.grossMinor),
          discountMinor: BigInt(item.discountMinor ?? "0"),
          ...(item.amountMinor !== undefined
            ? { amountMinor: BigInt(item.amountMinor) }
            : {}),
          categoryId: item.categoryId ?? null,
          ...(item.assetId !== undefined ? { assetId: item.assetId } : {}),
          notes: item.notes ?? null,
        })),
        {
          ...(typedBody.validateTotal !== undefined
            ? { validateTotal: typedBody.validateTotal }
            : {}),
          ...(typedBody.expectedDocumentRevision !== undefined
            ? { expectedDocumentRevision: typedBody.expectedDocumentRevision }
            : {}),
          isPatRequest:
            typeof request.headers.authorization === "string" &&
            request.headers.authorization.trim().length > 0,
        },
      );
      const detail = await getDocumentDetail(tx!, ctx, params.id);
      schedulePostCommitAudit(tx!, options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_ITEMS_UPDATE,
        result: "success",
      });
      return {
        statusCode: 200,
        body: detail,
      };
    },
  });

  // 7. POST /api/v1/documents/:id/apply-items (validate full sum -> M1-11 split() without re-debit)
  registerV1Route(app, {
    method: "POST",
    path: "/documents/:id/apply-items",
    scope: "write:receipts",
    additionalScopes: ["write:transactions"],
    moduleKey: "receipts_invoices",
    idempotent: true,
    summary:
      "Validate full receipt item sum and apply categorized line items as transaction splits via M1-11 split() without changing account balance",
    tags: ["documents"],
    paramsSchema: DocumentIdParamsSchema,
    bodySchema: ApplyReceiptItemsBodySchema,
    responseSchema: ApplyReceiptItemsResponseSchema,
    handler: async ({ request, ctx, params, body, tx }) => {
      const typedBody = body as ApplyReceiptItemsBodyDto;
      const applied = await applyItems(tx!, params.id, {
        ...(typedBody.transactionId !== undefined
          ? { transactionId: typedBody.transactionId }
          : {}),
        ...(typedBody.fallbackCategoryId !== undefined
          ? { fallbackCategoryId: typedBody.fallbackCategoryId }
          : {}),
      });
      const detail = await getDocumentDetail(tx!, ctx, params.id);
      schedulePostCommitAudit(tx!, options, request, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.DOCUMENT_ITEMS_APPLY,
        result: "success",
      });
      const responseBody: ApplyReceiptItemsResponseDto = {
        ...detail,
        transaction: applied.transaction,
        appliedSplitsCount: applied.appliedSplitsCount,
      };
      return {
        statusCode: 200,
        body: responseBody,
      };
    },
  });
}
