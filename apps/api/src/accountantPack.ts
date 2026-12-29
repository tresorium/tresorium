import crypto from "node:crypto";
import {
  API_PREFIX,
  PostAccountantPackBodySchema,
  validateInput,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  ConflictError,
  type Ctx,
  DomainError,
  ForbiddenError,
  type Id,
  NotFoundError,
  parseBusinessPeriodParam,
  type Period,
  type Scope,
  ValidationError,
  type View,
} from "@tresorium/core";
import {
  getDefaultScopePool,
  type ScopeDb,
  type Tx,
  withScope,
} from "@tresorium/db";
import {
  configure as configureZipJs,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "@zip.js/zip.js";
import type { FastifyInstance } from "fastify";
import {
  type AgeEncryptOptions,
  encryptForRecipient,
  validateAgePublicRecipient,
} from "./age.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { authorize } from "./access.js";
import { getAuthRuntime } from "./auth.js";
import type { BootstrapDb } from "./bootstrap.js";
import {
  type DocumentStorageBackend,
  loadReadyDocumentRow,
  resolveDocumentStorageBackend,
  unwrapDocumentFileKey,
  verifyAndPrepareDocumentDecryption,
} from "./documents/store.js";
import { sendHijackedResponseBytes } from "./emergencyExport.js";
import { neutralizeCsvCell } from "./export.js";
import { registerV1CustomRouteMetadata } from "./routes.js";
import {
  consumeSensitiveExportGrant,
  verifyLiveMembershipEpoch,
} from "./sensitiveExport.js";
import type { KekKeyring } from "./vault.js";
import {
  parseViewParam,
  rejectForeignScopeOverride,
  visibleScopes,
} from "./visibility.js";

configureZipJs({ useWebWorkers: false });

const ACCOUNTANT_PACK_FORMAT = "tresorium.accountant_pack.v1" as const;
const ACCOUNTANT_PACK_DISCLAIMER =
  "Document handoff archive for an external accountant. Tresorium does not maintain KPiR, accounting ledgers, tax filings, or KSeF e-invoicing." as const;

export interface AccountantManifest {
  readonly period: Period;
  readonly files: Array<{ readonly name: string; readonly sha256: string }>;
  readonly missing: Id[];
  readonly duplicates: Id[][];
  readonly complete: boolean;
}

interface AccountantManifestFull extends AccountantManifest {
  readonly format: typeof ACCOUNTANT_PACK_FORMAT;
  readonly disclaimer: typeof ACCOUNTANT_PACK_DISCLAIMER;
}

export interface AccountantPackOptions {
  readonly pool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly useBootstrapPool?: boolean;
  readonly keyring?: KekKeyring;
  readonly storage?: DocumentStorageBackend;
  readonly view?: View;
  readonly ageOptions?: AgeEncryptOptions;
  readonly onBeforeRelease?: () => Promise<void> | void;
  readonly onAfterAudit?: () => Promise<void> | void;
  readonly onLockedHandoff?: () => Promise<void> | void;
}

export interface RegisterAccountantPackRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly useBootstrapPool?: boolean;
  readonly keyring?: KekKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly ageOptions?: AgeEncryptOptions;
  readonly onBeforeRelease?: () => Promise<void> | void;
  readonly onAfterAudit?: () => Promise<void> | void;
  readonly onLockedHandoff?: () => Promise<void> | void;
}

interface ConfirmedInvoiceRow {
  readonly invoice_id: string;
  readonly invoice_revision: string;
  readonly document_id: string;
  readonly document_revision: string;
  readonly scope_id: string;
  readonly direction: "sale" | "purchase";
  readonly invoice_number: string | null;
  readonly issued_on: string | null;
  readonly corrects_id: string | null;
  readonly confirmed_at: Date | string;
  readonly original_filename: string | null;
  readonly mime_type: string;
  readonly captured_on: string | null;
  readonly currency: string | null;
  readonly net_minor: string | null;
  readonly vat_minor: string | null;
  readonly vat_rate_bps: number | null;
  readonly total_minor: string | null;
  readonly vendor_name: string | null;
  readonly counterparty_tax_id: string | null;
  readonly plain_sha256: Buffer;
}

interface AllocationExportRow {
  readonly id: string;
  readonly revision: string;
  readonly document_id: string | null;
  readonly transaction_id: string;
  readonly transaction_revision: string;
  readonly split_id: string | null;
  readonly asset_id: string | null;
  readonly profile_version: string;
  readonly net_minor: string;
  readonly vat_minor: string;
  readonly deductible_vat_minor: string;
  readonly kup_minor: string;
  readonly confirmed_at: Date | string;
  readonly cost_center: string | null;
  readonly tax_deductible_pct_bps: number | null;
}

interface MissingDocRow {
  readonly id: string;
  readonly doc_type: "receipt" | "invoice" | "bill";
  readonly original_filename: string | null;
  readonly captured_on: string | null;
  readonly reason: string;
  readonly doc_revision?: string | null;
  readonly invoice_id?: string | null;
  readonly invoice_revision?: string | null;
}

interface SnapshotRevisionRef {
  readonly id: Id;
  readonly revision: string;
}

interface MissingSnapshotEntry {
  readonly id: Id;
  readonly docType: string;
  readonly capturedOn: string | null;
  readonly reason: string;
  readonly docRevision: string | null;
  readonly invoiceId: Id | null;
  readonly invoiceRevision: string | null;
}

function fingerprintMissingEntries(
  entries: readonly MissingSnapshotEntry[],
): string[] {
  return entries
    .map(
      (e) =>
        `${e.id}|${e.docType}|${e.capturedOn ?? ""}|${e.reason}|${e.docRevision ?? ""}|${e.invoiceId ?? ""}|${e.invoiceRevision ?? ""}`,
    )
    .sort();
}

interface BuiltAccountantPack {
  readonly bytes: Uint8Array;
  readonly manifest: AccountantManifest;
  readonly filename: string;
  readonly contentType: string;
  readonly period: Period;
  readonly view: View;
  readonly scopeRows: readonly Scope[];
  readonly documentRefs: readonly SnapshotRevisionRef[];
  readonly invoiceRefs: readonly SnapshotRevisionRef[];
  readonly allocationRefs: readonly SnapshotRevisionRef[];
  readonly allocationTxRefs: readonly SnapshotRevisionRef[];
  readonly missingDocRefs: readonly SnapshotRevisionRef[];
  readonly missingInvoiceRefs: readonly SnapshotRevisionRef[];
  readonly missingIds: readonly Id[];
  readonly missingEntries: readonly MissingSnapshotEntry[];
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function formatCsvLine(
  fields: ReadonlyArray<{ readonly value: string; readonly strictInt?: boolean }>,
): string {
  return fields
    .map((f) => {
      const safe = neutralizeCsvCell(f.value, f.strictInt === true);
      if (
        safe.includes(",") ||
        safe.includes('"') ||
        safe.includes("\n") ||
        safe.includes("\r")
      ) {
        return `"${safe.replace(/"/g, '""')}"`;
      }
      return safe;
    })
    .join(",");
}

function sanitizeArchiveBasename(
  originalFilename: string | null,
  mimeType: string,
  seqIndex: number,
): string {
  const prefix = String(seqIndex + 1).padStart(3, "0");
  const fallbackExt =
    mimeType === "application/pdf"
      ? ".pdf"
      : mimeType === "image/png"
        ? ".png"
        : mimeType === "image/webp"
          ? ".webp"
          : ".jpg";

  const rawBase = (originalFilename ?? `invoice${fallbackExt}`)
    .replace(/\\/g, "/")
    .split("/")
    .pop() ?? `invoice${fallbackExt}`;

  // Strip control chars, path traversal, leading dots, and unsafe punctuation
  const cleaned = rawBase
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\.\.+/g, ".")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 96);

  const safeName = cleaned.length > 0 ? cleaned : `invoice${fallbackExt}`;
  return `invoices/${prefix}-${safeName}`;
}

function normalizeVendorKey(
  vendorName: string | null,
  counterpartyTaxId: string | null,
): string | null {
  const tax = counterpartyTaxId?.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (tax && tax.length >= 4) {
    return `tax:${tax}`;
  }
  const vendor = vendorName
    ?.trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (vendor && vendor.length >= 2) {
    return `vendor:${vendor}`;
  }
  return null;
}

interface DuplicateDetectionResult {
  readonly clusters: Id[][];
  readonly rows: Array<{
    readonly clusterIndex: number;
    readonly matchReason: "sha256" | "vendor_day_gross" | "both";
    readonly row: ConfirmedInvoiceRow;
    readonly sha256: string;
    readonly effectiveDay: string;
  }>;
}

function detectDuplicateCandidates(
  rows: readonly ConfirmedInvoiceRow[],
): DuplicateDetectionResult {
  if (rows.length < 2) {
    return { clusters: [], rows: [] };
  }

  const parent = new Map<Id, Id>(rows.map((r) => [r.document_id, r.document_id]));
  const find = (x: Id): Id => {
    let cur = x;
    while (parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    return cur;
  };
  const union = (a: Id, b: Id): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      if (ra < rb) parent.set(rb, ra);
      else parent.set(ra, rb);
    }
  };

  const shaReasonSet = new Set<Id>();
  const metaReasonSet = new Set<Id>();

  const bySha = new Map<string, ConfirmedInvoiceRow[]>();
  const byMeta = new Map<string, ConfirmedInvoiceRow[]>();

  for (const r of rows) {
    const sha = Buffer.from(r.plain_sha256).toString("hex");
    const listSha = bySha.get(sha) ?? [];
    listSha.push(r);
    bySha.set(sha, listSha);

    const vendorKey = normalizeVendorKey(r.vendor_name, r.counterparty_tax_id);
    const day = r.issued_on ?? r.captured_on;
    const total = r.total_minor;
    if (vendorKey && day && total !== null) {
      const metaKey = `${vendorKey}|${day}|${total}`;
      const listMeta = byMeta.get(metaKey) ?? [];
      listMeta.push(r);
      byMeta.set(metaKey, listMeta);
    }
  }

  for (const group of bySha.values()) {
    if (group.length >= 2) {
      const first = group[0]!;
      for (const item of group) {
        shaReasonSet.add(item.document_id);
        union(first.document_id, item.document_id);
      }
    }
  }

  for (const group of byMeta.values()) {
    if (group.length >= 2) {
      const first = group[0]!;
      for (const item of group) {
        metaReasonSet.add(item.document_id);
        union(first.document_id, item.document_id);
      }
    }
  }

  const clusterMembers = new Map<Id, ConfirmedInvoiceRow[]>();
  for (const r of rows) {
    if (!shaReasonSet.has(r.document_id) && !metaReasonSet.has(r.document_id)) {
      continue;
    }
    const root = find(r.document_id);
    const list = clusterMembers.get(root) ?? [];
    list.push(r);
    clusterMembers.set(root, list);
  }

  const sortedClusters = [...clusterMembers.values()]
    .filter((c) => c.length >= 2)
    .map((c) => [...c].sort((a, b) => a.document_id.localeCompare(b.document_id)))
    .sort((a, b) => a[0]!.document_id.localeCompare(b[0]!.document_id));

  const clusters: Id[][] = [];
  const csvRows: DuplicateDetectionResult["rows"] = [];

  sortedClusters.forEach((cluster, idx) => {
    clusters.push(cluster.map((c) => c.document_id));
    for (const item of cluster) {
      const hasSha = shaReasonSet.has(item.document_id);
      const hasMeta = metaReasonSet.has(item.document_id);
      const matchReason =
        hasSha && hasMeta ? "both" : hasSha ? "sha256" : "vendor_day_gross";
      csvRows.push({
        clusterIndex: idx + 1,
        matchReason,
        row: item,
        sha256: Buffer.from(item.plain_sha256).toString("hex"),
        effectiveDay: item.issued_on ?? item.captured_on ?? "",
      });
    }
  });

  return { clusters, rows: csvRows };
}

export async function readStreamToBuffer(
  stream: NodeJS.ReadableStream,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for await (const chunk of stream) {
      const buf =
        chunk instanceof Uint8Array
          ? chunk
          : typeof chunk === "string"
            ? Buffer.from(chunk, "utf8")
            : Buffer.from(chunk as ArrayBufferLike);
      chunks.push(buf);
      totalBytes += buf.byteLength;
    }
    const out = Buffer.allocUnsafe(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } finally {
    for (const chunk of chunks) {
      chunk.fill(0);
    }
  }
}

async function buildAccountantPackInternal(
  ctx: Ctx,
  period: Period,
  epoch: bigint,
  recipient: string | undefined,
  options: AccountantPackOptions = {},
): Promise<BuiltAccountantPack> {
  const from = assertIsoDay(period.from);
  const to = assertIsoDay(period.to);
  if (from >= to) {
    throw new ValidationError("Accountant Pack period 'from' must precede 'to'", {
      code: "INVALID_DATE_RANGE",
    });
  }

  const validatedRecipient =
    recipient !== undefined && recipient !== null && recipient.trim().length > 0
      ? validateAgePublicRecipient(recipient)
      : null;

  const pool = options.pool ?? (await getDefaultScopePool());
  const storage = options.storage ?? resolveDocumentStorageBackend();
  const view: View = options.view ?? "all";

  // 1. Live membership & epoch verification before reading any document
  await verifyLiveMembershipEpoch(ctx, epoch, {
    ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
    ...(options.useBootstrapPool !== undefined
      ? { useBootstrapPool: options.useBootstrapPool }
      : {}),
    pool,
  });

  // 2. Read strictly scoped business workspace metadata, confirmed invoices, allocations, missing docs
  const snapshot = await withScope(
    ctx,
    async (tx) => {
      const wsRes = await tx.client.query<{ id: string; kind: string }>(
        `SELECT id, kind
         FROM public.workspaces
         WHERE id = app_rls.ctx_workspace_id()
         LIMIT 1`,
      );
      const ws = wsRes.rows[0];
      if (!ws) {
        throw new NotFoundError("Workspace not found", { code: "NOT_FOUND" });
      }
      if (ws.kind !== "business") {
        throw new ForbiddenError(
          "Accountant Pack export is only available inside a business workspace",
          { code: "BUSINESS_WORKSPACE_REQUIRED" },
        );
      }

      const scopeIds = await visibleScopes(tx, view);
      const scopeRowsRes = await tx.client.query<{
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: "private" | "shared";
      }>(
        `SELECT workspace_id, id AS scope_id, owner_user_id, visibility
         FROM public.scopes
         WHERE id = ANY($1::uuid[])
         ORDER BY visibility ASC, id ASC`,
        [[...scopeIds]],
      );

      if (scopeIds.length === 0) {
        return {
          scopeRows: [] as Scope[],
          confirmedInvoices: [] as ConfirmedInvoiceRow[],
          allocations: [] as AllocationExportRow[],
          missingDocs: [] as MissingDocRow[],
          decryptedDocs: [] as Array<{
            readonly row: ConfirmedInvoiceRow;
            readonly plaintext: Buffer;
            readonly archiveName: string;
            readonly sha256: string;
          }>,
        };
      }

      const invRes = await tx.client.query<ConfirmedInvoiceRow>(
        `SELECT
           bi.id AS invoice_id,
           bi.revision::text AS invoice_revision,
           d.id AS document_id,
           d.revision::text AS document_revision,
           d.scope_id,
           bi.direction,
           bi.invoice_number,
           to_char(bi.issued_on, 'YYYY-MM-DD') AS issued_on,
           bi.corrects_id,
           bi.confirmed_at,
           d.original_filename,
           d.mime_type,
           to_char(d.captured_on, 'YYYY-MM-DD') AS captured_on,
           d.currency,
           d.net_minor::text AS net_minor,
           d.vat_minor::text AS vat_minor,
           d.vat_rate_bps,
           d.total_minor::text AS total_minor,
           d.vendor_name,
           d.counterparty_tax_id,
           d.plain_sha256
         FROM public.business_invoices AS bi
         JOIN public.documents AS d
           ON d.workspace_id = bi.workspace_id
          AND d.scope_id = bi.scope_id
          AND d.id = bi.document_id
         WHERE bi.scope_id = ANY($1::uuid[])
           AND bi.confirmed_at IS NOT NULL
           AND d.status = 'ready'
           AND d.deleted_at IS NULL
           AND d.doc_type = 'invoice'
           AND COALESCE(bi.issued_on, d.captured_on) >= $2::date
           AND COALESCE(bi.issued_on, d.captured_on) < $3::date
         ORDER BY COALESCE(bi.issued_on, d.captured_on) ASC, bi.created_at ASC, d.id ASC`,
        [[...scopeIds], from, to],
      );

      const allocRes = await tx.client.query<AllocationExportRow>(
        `SELECT
           bca.id,
           bca.revision::text AS revision,
           bca.document_id,
           bca.transaction_id,
           t.revision::text AS transaction_revision,
           bca.split_id,
           bca.asset_id,
           bca.profile_version,
           bca.net_minor::text AS net_minor,
           bca.vat_minor::text AS vat_minor,
           bca.deductible_vat_minor::text AS deductible_vat_minor,
           bca.kup_minor::text AS kup_minor,
           bca.confirmed_at,
           t.cost_center,
           t.tax_deductible_pct_bps
         FROM public.business_cost_allocations AS bca
         JOIN public.transactions AS t
           ON t.workspace_id = bca.workspace_id
          AND t.scope_id = bca.scope_id
          AND t.id = bca.transaction_id
         WHERE bca.scope_id = ANY($1::uuid[])
           AND t.status = 'posted'
           AND t.voided_at IS NULL
           AND t.booked_on >= $2::date
           AND t.booked_on < $3::date
         ORDER BY t.booked_on ASC, bca.created_at ASC, bca.id ASC`,
        [[...scopeIds], from, to],
      );

      // Missing documents: unconfirmed invoices, confirmed invoices missing any effective date,
      // or unlinked ready receipts/bills in period
      const missingRes = await tx.client.query<{
        id: string;
        doc_type: "receipt" | "invoice" | "bill";
        original_filename: string | null;
        captured_on: string | null;
        reason: string;
        doc_revision: string;
        invoice_id: string | null;
        invoice_revision: string | null;
      }>(
        `SELECT
           d.id,
           d.doc_type,
           d.original_filename,
           to_char(COALESCE(bi.issued_on, d.captured_on), 'YYYY-MM-DD') AS captured_on,
           CASE
             WHEN d.doc_type = 'invoice' AND bi.id IS NULL THEN 'missing_invoice_classification'
             WHEN d.doc_type = 'invoice' AND bi.confirmed_at IS NULL THEN 'unconfirmed_invoice'
             WHEN d.doc_type = 'invoice' AND bi.confirmed_at IS NOT NULL AND COALESCE(bi.issued_on, d.captured_on) IS NULL THEN 'missing_invoice_date'
             ELSE 'unconfirmed_document'
           END AS reason,
           d.revision::text AS doc_revision,
           bi.id AS invoice_id,
           bi.revision::text AS invoice_revision
         FROM public.documents AS d
         LEFT JOIN public.business_invoices AS bi
           ON bi.workspace_id = d.workspace_id
          AND bi.scope_id = d.scope_id
          AND bi.document_id = d.id
         WHERE d.scope_id = ANY($1::uuid[])
           AND d.status = 'ready'
           AND d.deleted_at IS NULL
           AND (
             COALESCE(bi.issued_on, d.captured_on) IS NULL
             OR (
               COALESCE(bi.issued_on, d.captured_on) >= $2::date
               AND COALESCE(bi.issued_on, d.captured_on) < $3::date
             )
           )
           AND (
             (
               d.doc_type = 'invoice'
               AND (
                 bi.id IS NULL
                 OR bi.confirmed_at IS NULL
                 OR COALESCE(bi.issued_on, d.captured_on) IS NULL
               )
             )
             OR (
               d.doc_type IN ('receipt', 'bill')
               AND NOT EXISTS (
                 SELECT 1
                 FROM public.business_cost_allocations AS bca
                 WHERE bca.workspace_id = d.workspace_id
                   AND bca.scope_id = d.scope_id
                   AND bca.document_id = d.id
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM public.document_transaction_links AS dtl
                 WHERE dtl.workspace_id = d.workspace_id
                   AND dtl.scope_id = d.scope_id
                   AND dtl.document_id = d.id
               )
             )
           )
         ORDER BY COALESCE(bi.issued_on, d.captured_on) ASC NULLS LAST, d.created_at ASC, d.id ASC`,
        [[...scopeIds], from, to],
      );

      const missingDocs: MissingDocRow[] = [...missingRes.rows];
      const missingIdsSet = new Set<Id>(missingDocs.map((m) => m.id));

      // Flag cost allocations lacking an attached document
      for (const a of allocRes.rows) {
        if (a.document_id === null && !missingIdsSet.has(a.transaction_id)) {
          missingIdsSet.add(a.transaction_id);
          missingDocs.push({
            id: a.transaction_id,
            doc_type: "invoice",
            original_filename: null,
            captured_on: null,
            reason: "allocation_missing_document",
          });
        }
      }

      // Decrypt & verify EVERY confirmed invoice using the M2 verified pipeline
      const decryptedDocs: Array<{
        readonly row: ConfirmedInvoiceRow;
        readonly plaintext: Buffer;
        readonly archiveName: string;
        readonly sha256: string;
      }> = [];

      try {
        for (let i = 0; i < invRes.rows.length; i += 1) {
          const item = invRes.rows[i]!;
          // Re-verify live membership & epoch in READ COMMITTED without borrowing a second pool connection (safe on max:1 pools!)
          const liveCheck = await tx.client.query<{
            role: string;
            status: string;
            epoch: string;
          }>(
            `SELECT role, status, epoch::text AS epoch
             FROM public.memberships
             WHERE workspace_id = $1::uuid
               AND user_id = $2::uuid
               AND status = 'active'
             LIMIT 1`,
            [ctx.workspace_id, ctx.user_id],
          );
          const liveMembership = liveCheck.rows[0];
          if (
            !liveMembership ||
            liveMembership.status !== "active" ||
            liveMembership.role !== ctx.role ||
            BigInt(liveMembership.epoch) !== epoch
          ) {
            throw new ForbiddenError(
              "Workspace membership role or epoch changed during Accountant Pack assembly",
              { code: "MEMBERSHIP_EPOCH_CHANGED" },
            );
          }

          const readyDoc = await loadReadyDocumentRow(tx, item.document_id);
          if (!readyDoc) {
            throw new ConflictError(
              "Included business invoice document is no longer available in ready state",
              { code: "ACCOUNTANT_PACK_DOCUMENT_MISSING" },
            );
          }

          const fileKey = await unwrapDocumentFileKey(tx, readyDoc, {
            ...(options.keyring ? { keyring: options.keyring } : {}),
          });
          let prepared: Awaited<
            ReturnType<typeof verifyAndPrepareDocumentDecryption>
          > | null = null;
          try {
            prepared = await verifyAndPrepareDocumentDecryption({
              row: readyDoc,
              fileKey,
              storage,
            });
            const plaintext = await readStreamToBuffer(prepared.stream);
            const digest = sha256Hex(plaintext);
            const expectedHex = Buffer.from(item.plain_sha256).toString("hex");
            if (digest !== expectedHex) {
              plaintext.fill(0);
              throw new ConflictError(
                "Decrypted document digest mismatch during Accountant Pack assembly",
                { code: "ACCOUNTANT_PACK_INTEGRITY_ERROR" },
              );
            }
            decryptedDocs.push({
              row: item,
              plaintext,
              archiveName: sanitizeArchiveBasename(
                item.original_filename,
                item.mime_type,
                i,
              ),
              sha256: digest,
            });
          } finally {
            fileKey.fill(0);
            if (prepared) {
              await prepared.cleanup();
            }
          }
        }
      } catch (err) {
        for (const d of decryptedDocs) {
          d.plaintext.fill(0);
        }
        throw err;
      }

      return {
        scopeRows: scopeRowsRes.rows,
        confirmedInvoices: invRes.rows,
        allocations: allocRes.rows,
        missingDocs,
        decryptedDocs,
      };
    },
    { pool, expectedEpoch: epoch },
  );

  // 3. Assemble CSVs, duplicates, manifest.json, ZIP, and optional age encryption
  let zipBytes: Uint8Array | null = null;
  let finalBytes: Uint8Array | null = null;
  let manifestBytes: Buffer | null = null;
  let dupClusters: Id[][] = [];
  const archiveFiles: Array<{
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly sha256: string;
  }> = [];

  try {
    // Invoices files
    const archiveNameByDocId = new Map<Id, string>();
    for (const doc of snapshot.decryptedDocs) {
      archiveNameByDocId.set(doc.row.document_id, doc.archiveName);
      archiveFiles.push({
        name: doc.archiveName,
        bytes: doc.plaintext,
        sha256: doc.sha256,
      });
    }

    // summary.csv (includes invoice_id so corrects_invoice_id resolves directly)
    const summaryLines: string[] = [
      "invoice_id,document_id,direction,invoice_number,corrects_invoice_id,issued_on,counterparty_tax_id,vendor_name,currency,net_minor,vat_minor,total_minor,vat_rate_bps,archive_file,sha256",
    ];
    for (const r of snapshot.confirmedInvoices) {
      const archiveName = archiveNameByDocId.get(r.document_id) ?? "";
      const shaHex = Buffer.from(r.plain_sha256).toString("hex");
      summaryLines.push(
        formatCsvLine([
          { value: r.invoice_id },
          { value: r.document_id },
          { value: r.direction },
          { value: r.invoice_number ?? "" },
          { value: r.corrects_id ?? "" },
          { value: r.issued_on ?? r.captured_on ?? "" },
          { value: r.counterparty_tax_id ?? "" },
          { value: r.vendor_name ?? "" },
          { value: r.currency ?? "" },
          { value: r.net_minor ?? "", strictInt: r.net_minor !== null },
          { value: r.vat_minor ?? "", strictInt: r.vat_minor !== null },
          { value: r.total_minor ?? "", strictInt: r.total_minor !== null },
          {
            value: r.vat_rate_bps !== null ? String(r.vat_rate_bps) : "",
            strictInt: r.vat_rate_bps !== null,
          },
          { value: archiveName },
          { value: shaHex },
        ]),
      );
    }
    const summaryBytes = Buffer.from(`${summaryLines.join("\n")}\n`, "utf8");
    archiveFiles.push({
      name: "summary.csv",
      bytes: summaryBytes,
      sha256: sha256Hex(summaryBytes),
    });

    // allocations.csv
    const allocLines: string[] = [
      "allocation_id,document_id,transaction_id,split_id,asset_id,profile_version,net_minor,vat_minor,deductible_vat_minor,kup_minor,cost_center,tax_deductible_pct_bps,confirmed_at",
    ];
    for (const a of snapshot.allocations) {
      const confirmedIso =
        a.confirmed_at instanceof Date
          ? a.confirmed_at.toISOString()
          : new Date(a.confirmed_at).toISOString();
      allocLines.push(
        formatCsvLine([
          { value: a.id },
          { value: a.document_id ?? "" },
          { value: a.transaction_id },
          { value: a.split_id ?? "" },
          { value: a.asset_id ?? "" },
          { value: a.profile_version },
          { value: a.net_minor, strictInt: true },
          { value: a.vat_minor, strictInt: true },
          { value: a.deductible_vat_minor, strictInt: true },
          { value: a.kup_minor, strictInt: true },
          { value: a.cost_center ?? "" },
          {
            value:
              a.tax_deductible_pct_bps !== null
                ? String(a.tax_deductible_pct_bps)
                : "",
            strictInt: a.tax_deductible_pct_bps !== null,
          },
          { value: confirmedIso },
        ]),
      );
    }
    const allocBytes = Buffer.from(`${allocLines.join("\n")}\n`, "utf8");
    archiveFiles.push({
      name: "allocations.csv",
      bytes: allocBytes,
      sha256: sha256Hex(allocBytes),
    });

    // missing.csv
    const missingLines: string[] = [
      "document_id,doc_type,original_filename,captured_on,reason",
    ];
    for (const m of snapshot.missingDocs) {
      missingLines.push(
        formatCsvLine([
          { value: m.id },
          { value: m.doc_type },
          { value: m.original_filename ?? "" },
          { value: m.captured_on ?? "" },
          { value: m.reason },
        ]),
      );
    }
    const missingBytes = Buffer.from(`${missingLines.join("\n")}\n`, "utf8");
    archiveFiles.push({
      name: "missing.csv",
      bytes: missingBytes,
      sha256: sha256Hex(missingBytes),
    });

    // duplicates.csv
    const dupResult = detectDuplicateCandidates(snapshot.confirmedInvoices);
    dupClusters = dupResult.clusters;
    const dupLines: string[] = [
      "cluster_index,match_reason,document_id,invoice_number,day,vendor_name,total_minor,currency,sha256",
    ];
    for (const d of dupResult.rows) {
      dupLines.push(
        formatCsvLine([
          { value: String(d.clusterIndex), strictInt: true },
          { value: d.matchReason },
          { value: d.row.document_id },
          { value: d.row.invoice_number ?? "" },
          { value: d.effectiveDay },
          { value: d.row.vendor_name ?? "" },
          {
            value: d.row.total_minor ?? "",
            strictInt: d.row.total_minor !== null,
          },
          { value: d.row.currency ?? "" },
          { value: d.sha256 },
        ]),
      );
    }
    const dupBytes = Buffer.from(`${dupLines.join("\n")}\n`, "utf8");
    archiveFiles.push({
      name: "duplicates.csv",
      bytes: dupBytes,
      sha256: sha256Hex(dupBytes),
    });

    archiveFiles.sort((a, b) => a.name.localeCompare(b.name));

    const manifest: AccountantManifestFull = {
      format: ACCOUNTANT_PACK_FORMAT,
      disclaimer: ACCOUNTANT_PACK_DISCLAIMER,
      period: { from, to },
      files: archiveFiles.map((f) => ({ name: f.name, sha256: f.sha256 })),
      missing: snapshot.missingDocs.map((m) => m.id),
      duplicates: dupResult.clusters,
      complete: snapshot.missingDocs.length === 0,
    };
    manifestBytes = Buffer.from(
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );

    const zipWriter = new ZipWriter(new Uint8ArrayWriter(), {
      bufferedWrite: true,
      level: 6,
    });
    for (const entry of archiveFiles) {
      await zipWriter.add(entry.name, new Uint8ArrayReader(entry.bytes));
    }
    await zipWriter.add("manifest.json", new Uint8ArrayReader(manifestBytes));
    zipBytes = await zipWriter.close();
    manifestBytes.fill(0);
    manifestBytes = null;

    if (validatedRecipient) {
      const capturedZip = zipBytes;
      async function* yieldZip(): AsyncIterable<Uint8Array> {
        yield capturedZip;
      }
      finalBytes = await encryptForRecipient(
        yieldZip(),
        validatedRecipient.recipient,
        options.ageOptions,
      );
      zipBytes.fill(0);
      zipBytes = null;
    } else {
      finalBytes = zipBytes;
      zipBytes = null;
    }
  } finally {
    for (const d of snapshot.decryptedDocs) {
      d.plaintext.fill(0);
    }
    for (const f of archiveFiles) {
      f.bytes.fill(0);
    }
    manifestBytes?.fill(0);
    zipBytes?.fill(0);
  }

  const periodTag = `${from}_${to}`.replace(/[^0-9_-]/g, "");
  const filename = validatedRecipient
    ? `tresorium-accountant-pack-${periodTag}.zip.age`
    : `tresorium-accountant-pack-${periodTag}.zip`;
  const contentType = validatedRecipient
    ? "application/octet-stream"
    : "application/zip";

  const allocationTxMap = new Map<Id, string>();
  for (const a of snapshot.allocations) {
    allocationTxMap.set(a.transaction_id, a.transaction_revision);
  }

  return {
    bytes: finalBytes!,
    manifest: {
      period: { from, to },
      files: archiveFiles.map((f) => ({ name: f.name, sha256: f.sha256 })),
      missing: snapshot.missingDocs.map((m) => m.id),
      duplicates: dupClusters,
      complete: snapshot.missingDocs.length === 0,
    },
    filename,
    contentType,
    period: { from, to },
    view,
    scopeRows: snapshot.scopeRows,
    documentRefs: snapshot.confirmedInvoices.map((r) => ({
      id: r.document_id,
      revision: r.document_revision,
    })),
    invoiceRefs: snapshot.confirmedInvoices.map((r) => ({
      id: r.invoice_id,
      revision: r.invoice_revision,
    })),
    allocationRefs: snapshot.allocations.map((a) => ({
      id: a.id,
      revision: a.revision,
    })),
    allocationTxRefs: [...allocationTxMap.entries()].map(([id, revision]) => ({
      id,
      revision,
    })),
    missingDocRefs: snapshot.missingDocs
      .filter((m) => typeof m.doc_revision === "string")
      .map((m) => ({ id: m.id, revision: m.doc_revision! })),
    missingInvoiceRefs: snapshot.missingDocs
      .filter(
        (m) =>
          typeof m.invoice_id === "string" &&
          typeof m.invoice_revision === "string",
      )
      .map((m) => ({ id: m.invoice_id!, revision: m.invoice_revision! })),
    missingIds: snapshot.missingDocs.map((m) => m.id),
    missingEntries: snapshot.missingDocs.map((m) => ({
      id: m.id,
      docType: m.doc_type,
      capturedOn: m.captured_on,
      reason: m.reason,
      docRevision: m.doc_revision ?? null,
      invoiceId: m.invoice_id ?? null,
      invoiceRevision: m.invoice_revision ?? null,
    })),
  };
}

/**
 * Public M3v2-59 contract: builds a verified, business-isolated Accountant Pack
 * ZIP (or optional `age`-encrypted `.zip.age`), re-checking live membership epoch
 * before yielding ANY bytes. Zero bytes are yielded if epoch drifts or any
 * document fails GCM/SHA-256 verification.
 */
export async function* accountantPack(
  ctx: Ctx,
  period: Period,
  epoch: bigint,
  recipient?: string,
  options: AccountantPackOptions = {},
): AsyncIterable<Uint8Array> {
  const built = await buildAccountantPackInternal(
    ctx,
    period,
    epoch,
    recipient,
    options,
  );
  try {
    await options.onBeforeRelease?.();
    await verifyLiveMembershipEpoch(ctx, epoch, {
      ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
      ...(options.useBootstrapPool !== undefined
        ? { useBootstrapPool: options.useBootstrapPool }
        : {}),
      ...(options.pool ? { pool: options.pool } : {}),
    });
    yield new Uint8Array(built.bytes);
  } finally {
    built.bytes.fill(0);
  }
}

async function lockAndVerifyAccountantRelease(
  tx: Tx,
  _ctx: Ctx,
  epoch: bigint,
  built: BuiltAccountantPack,
): Promise<void> {
  // Acquire exclusive workspace-level Accountant Pack release barrier FIRST so:
  // 1) any in-flight writer on transactions/documents/business_invoices/business_cost_allocations/
  //    document_transaction_links (holding pg_advisory_xact_lock_shared via DB trigger) commits first,
  // 2) no new insert, delete, or out-of-period -> in-period transition can complete until HTTP handoff commits,
  // 3) avoiding table FOR SHARE locks during verification guarantees zero deadlock with writers.
  const releaseBarrierRes = await tx.client.query<{ ok: boolean }>(
    `SELECT app_rls.acquire_accountant_pack_release_lock() AS ok`,
  );
  if (releaseBarrierRes.rows[0]?.ok !== true) {
    throw new ForbiddenError(
      "Unable to acquire Accountant Pack release lock for active business workspace",
      { code: "BUSINESS_WORKSPACE_REQUIRED" },
    );
  }

  const lockedRes = await tx.client.query<{ ok: boolean }>(
    `SELECT app_rls.lock_caller_membership_for_release($1::bigint) AS ok`,
    [epoch.toString(10)],
  );
  if (lockedRes.rows[0]?.ok !== true) {
    throw new ForbiddenError(
      "Workspace membership role or epoch changed before Accountant Pack release",
      { code: "MEMBERSHIP_EPOCH_CHANGED" },
    );
  }

  const liveScopeIds = [...(await visibleScopes(tx, built.view))].sort();
  const expectedScopeIds = [...built.scopeRows.map((s) => s.scope_id)].sort();
  if (
    liveScopeIds.length !== expectedScopeIds.length ||
    liveScopeIds.some((id, idx) => id !== expectedScopeIds[idx])
  ) {
    throw new ConflictError(
      "Visible scopes changed before Accountant Pack release; retry export",
      { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
    );
  }

  const scopeIds = built.scopeRows.map((s) => s.scope_id);
  const { from, to } = built.period;
  if (scopeIds.length === 0) {
    return;
  }

  // All contributing writers are now quiesced by the exclusive workspace release barrier.
  // Run plain MVCC SELECTs (no table FOR SHARE row locks -> strictly deadlock-free) against the
  // quiescent workspace state and hold the exclusive barrier through HTTP response handoff.
  // 1. Re-verify ALL contributing allocation transactions in period
  const liveAllocTxRes = await tx.client.query<{
    id: string;
    revision: string;
    status: string;
    voided_at: Date | string | null;
  }>(
    `SELECT t.id, t.revision::text AS revision, t.status, t.voided_at
     FROM public.transactions AS t
     WHERE t.scope_id = ANY($1::uuid[])
       AND (
         t.id = ANY($2::uuid[])
         OR (
           t.status = 'posted'
           AND t.voided_at IS NULL
           AND t.booked_on >= $3::date
           AND t.booked_on < $4::date
           AND EXISTS (
             SELECT 1
             FROM public.business_cost_allocations AS bca
             WHERE bca.workspace_id = t.workspace_id
               AND bca.scope_id = t.scope_id
               AND bca.transaction_id = t.id
           )
         )
       )
     ORDER BY t.id ASC`,
    [scopeIds, built.allocationTxRefs.map((r) => r.id), from, to],
  );
  const liveTxById = new Map(liveAllocTxRes.rows.map((r) => [r.id, r]));
  if (liveAllocTxRes.rows.length !== built.allocationTxRefs.length) {
    throw new ConflictError(
      "Contributing allocation transactions changed before Accountant Pack release; retry export",
      { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
    );
  }
  for (const ref of built.allocationTxRefs) {
    const live = liveTxById.get(ref.id);
    if (
      !live ||
      live.status !== "posted" ||
      live.voided_at !== null ||
      live.revision !== ref.revision
    ) {
      throw new ConflictError(
        "Transaction contributing to cost allocations changed before Accountant Pack release; retry export",
        { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
      );
    }
  }

  // 2. Re-verify ALL relevant period + dateless documents (both confirmed & missing revisions)
  const trackedDocIds = [
    ...new Set([
      ...built.documentRefs.map((r) => r.id),
      ...built.missingDocRefs.map((r) => r.id),
    ]),
  ];
  const liveDocsRes = await tx.client.query<{
    id: string;
    status: string;
    deleted_at: Date | string | null;
    revision: string;
  }>(
    `SELECT d.id, d.status, d.deleted_at, d.revision::text AS revision
     FROM public.documents AS d
     WHERE d.scope_id = ANY($1::uuid[])
       AND (
         d.id = ANY($2::uuid[])
         OR (
           d.status = 'ready'
           AND d.deleted_at IS NULL
           AND (
             d.captured_on IS NULL
             OR (d.captured_on >= $3::date AND d.captured_on < $4::date)
             OR EXISTS (
               SELECT 1
               FROM public.business_invoices AS bi
               WHERE bi.workspace_id = d.workspace_id
                 AND bi.scope_id = d.scope_id
                 AND bi.document_id = d.id
                 AND (
                   bi.issued_on IS NULL
                   OR (bi.issued_on >= $3::date AND bi.issued_on < $4::date)
                 )
             )
           )
         )
       )
     ORDER BY d.id ASC`,
    [scopeIds, trackedDocIds, from, to],
  );
  const liveDocsById = new Map(liveDocsRes.rows.map((r) => [r.id, r]));
  for (const ref of [...built.documentRefs, ...built.missingDocRefs]) {
    const live = liveDocsById.get(ref.id);
    if (
      !live ||
      live.status !== "ready" ||
      live.deleted_at !== null ||
      live.revision !== ref.revision
    ) {
      throw new ConflictError(
        "Included or missing document changed before Accountant Pack release; retry export",
        { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
      );
    }
  }

  // 3. Re-verify ALL relevant business_invoices (confirmed & missing revisions + exact confirmed set)
  const trackedInvIds = [
    ...new Set([
      ...built.invoiceRefs.map((r) => r.id),
      ...built.missingInvoiceRefs.map((r) => r.id),
    ]),
  ];
  const liveInvsRes = await tx.client.query<{
    id: string;
    document_id: string;
    confirmed_at: Date | string | null;
    revision: string;
  }>(
    `SELECT bi.id, bi.document_id, bi.confirmed_at, bi.revision::text AS revision
     FROM public.business_invoices AS bi
     JOIN public.documents AS d
       ON d.workspace_id = bi.workspace_id
      AND d.scope_id = bi.scope_id
      AND d.id = bi.document_id
     WHERE bi.scope_id = ANY($1::uuid[])
       AND (
         bi.id = ANY($2::uuid[])
         OR (
           COALESCE(bi.issued_on, d.captured_on) IS NULL
           OR (
             COALESCE(bi.issued_on, d.captured_on) >= $3::date
             AND COALESCE(bi.issued_on, d.captured_on) < $4::date
           )
         )
       )
     ORDER BY bi.id ASC`,
    [scopeIds, trackedInvIds, from, to],
  );
  const liveInvById = new Map(liveInvsRes.rows.map((r) => [r.id, r]));
  for (const ref of built.invoiceRefs) {
    const live = liveInvById.get(ref.id);
    if (!live || live.confirmed_at === null || live.revision !== ref.revision) {
      throw new ConflictError(
        "Included invoice confirmation changed before Accountant Pack release; retry export",
        { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
      );
    }
  }
  for (const ref of built.missingInvoiceRefs) {
    const live = liveInvById.get(ref.id);
    if (!live || live.revision !== ref.revision) {
      throw new ConflictError(
        "Pending invoice state changed before Accountant Pack release; retry export",
        { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
      );
    }
  }

  // Re-verify exact confirmed-invoice document set in period
  const liveConfirmedIdsRes = await tx.client.query<{ document_id: string }>(
    `SELECT d.id AS document_id
     FROM public.business_invoices AS bi
     JOIN public.documents AS d
       ON d.workspace_id = bi.workspace_id
      AND d.scope_id = bi.scope_id
      AND d.id = bi.document_id
     WHERE bi.scope_id = ANY($1::uuid[])
       AND bi.confirmed_at IS NOT NULL
       AND d.status = 'ready'
       AND d.deleted_at IS NULL
       AND d.doc_type = 'invoice'
       AND COALESCE(bi.issued_on, d.captured_on) >= $2::date
       AND COALESCE(bi.issued_on, d.captured_on) < $3::date
     ORDER BY d.id ASC`,
    [scopeIds, from, to],
  );
  const expectedConfirmedDocIds = [...built.documentRefs.map((r) => r.id)].sort();
  const liveConfirmedDocIds = liveConfirmedIdsRes.rows.map((r) => r.document_id);
  if (
    liveConfirmedDocIds.length !== expectedConfirmedDocIds.length ||
    liveConfirmedDocIds.some((id, idx) => id !== expectedConfirmedDocIds[idx])
  ) {
    throw new ConflictError(
      "Confirmed invoice set changed before Accountant Pack release; retry export",
      { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
    );
  }

  // 4. Re-verify ALL period business_cost_allocations exact set & revisions
  const liveAllocsRes = await tx.client.query<{
    id: string;
    revision: string;
    document_id: string | null;
    transaction_id: string;
  }>(
    `SELECT bca.id, bca.revision::text AS revision, bca.document_id, bca.transaction_id
     FROM public.business_cost_allocations AS bca
     JOIN public.transactions AS t
       ON t.workspace_id = bca.workspace_id
      AND t.scope_id = bca.scope_id
      AND t.id = bca.transaction_id
     WHERE bca.scope_id = ANY($1::uuid[])
       AND (
         bca.id = ANY($2::uuid[])
         OR (
           t.status = 'posted'
           AND t.voided_at IS NULL
           AND t.booked_on >= $3::date
           AND t.booked_on < $4::date
         )
       )
     ORDER BY bca.id ASC`,
    [scopeIds, built.allocationRefs.map((r) => r.id), from, to],
  );
  const liveAllocById = new Map(liveAllocsRes.rows.map((r) => [r.id, r]));
  if (liveAllocsRes.rows.length !== built.allocationRefs.length) {
    throw new ConflictError(
      "Cost allocation set changed before Accountant Pack release; retry export",
      { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
    );
  }
  for (const ref of built.allocationRefs) {
    const live = liveAllocById.get(ref.id);
    if (!live || live.revision !== ref.revision) {
      throw new ConflictError(
        "Cost allocation changed before Accountant Pack release; retry export",
        { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
      );
    }
  }

  // 5. Re-verify exact missing-document / missing-classification / missing-allocation-document snapshot
  // (catches newly added/linked docs AND newly inserted unconfirmed business_invoices rows changing reason/date)
  const liveMissingDocsRes = await tx.client.query<{
    id: string;
    doc_type: string;
    captured_on: string | null;
    reason: string;
    doc_revision: string;
    invoice_id: string | null;
    invoice_revision: string | null;
  }>(
    `SELECT
       d.id,
       d.doc_type,
       to_char(COALESCE(bi.issued_on, d.captured_on), 'YYYY-MM-DD') AS captured_on,
       CASE
         WHEN d.doc_type = 'invoice' AND bi.id IS NULL THEN 'missing_invoice_classification'
         WHEN d.doc_type = 'invoice' AND bi.confirmed_at IS NULL THEN 'unconfirmed_invoice'
         WHEN d.doc_type = 'invoice' AND bi.confirmed_at IS NOT NULL AND COALESCE(bi.issued_on, d.captured_on) IS NULL THEN 'missing_invoice_date'
         ELSE 'unconfirmed_document'
       END AS reason,
       d.revision::text AS doc_revision,
       bi.id AS invoice_id,
       bi.revision::text AS invoice_revision
     FROM public.documents AS d
     LEFT JOIN public.business_invoices AS bi
       ON bi.workspace_id = d.workspace_id
      AND bi.scope_id = d.scope_id
      AND bi.document_id = d.id
     WHERE d.scope_id = ANY($1::uuid[])
       AND d.status = 'ready'
       AND d.deleted_at IS NULL
       AND (
         COALESCE(bi.issued_on, d.captured_on) IS NULL
         OR (
           COALESCE(bi.issued_on, d.captured_on) >= $2::date
           AND COALESCE(bi.issued_on, d.captured_on) < $3::date
         )
       )
       AND (
         (
           d.doc_type = 'invoice'
           AND (
             bi.id IS NULL
             OR bi.confirmed_at IS NULL
             OR COALESCE(bi.issued_on, d.captured_on) IS NULL
           )
         )
         OR (
           d.doc_type IN ('receipt', 'bill')
           AND NOT EXISTS (
             SELECT 1
             FROM public.business_cost_allocations AS bca
             WHERE bca.workspace_id = d.workspace_id
               AND bca.scope_id = d.scope_id
               AND bca.document_id = d.id
           )
           AND NOT EXISTS (
             SELECT 1
             FROM public.document_transaction_links AS dtl
             WHERE dtl.workspace_id = d.workspace_id
               AND dtl.scope_id = d.scope_id
               AND dtl.document_id = d.id
           )
         )
       )`,
    [scopeIds, from, to],
  );
  const liveMissingEntries: MissingSnapshotEntry[] = liveMissingDocsRes.rows.map(
    (r) => ({
      id: r.id,
      docType: r.doc_type,
      capturedOn: r.captured_on,
      reason: r.reason,
      docRevision: r.doc_revision,
      invoiceId: r.invoice_id,
      invoiceRevision: r.invoice_revision,
    }),
  );
  const liveMissingIdSet = new Set<Id>(liveMissingEntries.map((m) => m.id));
  for (const a of liveAllocsRes.rows) {
    if (a.document_id === null && !liveMissingIdSet.has(a.transaction_id)) {
      liveMissingIdSet.add(a.transaction_id);
      liveMissingEntries.push({
        id: a.transaction_id,
        docType: "invoice",
        capturedOn: null,
        reason: "allocation_missing_document",
        docRevision: null,
        invoiceId: null,
        invoiceRevision: null,
      });
    }
  }
  const expectedMissingFingerprints = fingerprintMissingEntries(
    built.missingEntries,
  );
  const liveMissingFingerprints = fingerprintMissingEntries(liveMissingEntries);
  if (
    liveMissingFingerprints.length !== expectedMissingFingerprints.length ||
    liveMissingFingerprints.some(
      (fp, idx) => fp !== expectedMissingFingerprints[idx],
    )
  ) {
    throw new ConflictError(
      "Missing documents list changed before Accountant Pack release; retry export",
      { code: "ACCOUNTANT_PACK_SNAPSHOT_CHANGED" },
    );
  }
}

export function registerAccountantPackRoutes(
  app: FastifyInstance,
  options: RegisterAccountantPackRoutesOptions = {},
): void {
  const fullPath = `${API_PREFIX}/business/accountant-pack`;
  const summary =
    "Export an isolated Accountant Pack ZIP (or optional age-encrypted .zip.age) of confirmed business invoices, cost allocations, missing items, duplicate candidates, and SHA-256 manifest after fresh re-authentication and single-use grant consumption (works even when business module is disabled)";

  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/business/accountant-pack",
    fullPath,
    scope: "read:finance",
    authMode: "session_only",
    capability: "export",
    idempotent: false,
    bodySchema: PostAccountantPackBodySchema,
    responseSchema: PostAccountantPackBodySchema,
    requestContentType: "application/json",
    responseContentType: "application/octet-stream",
    summary,
    tags: ["business", "export"],
  });

  const emitAudit = async (params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
    readonly ip: string | null;
    readonly userAgent: string | null;
  }): Promise<void> => {
    const auditDb = options.auditDb ?? getAuthRuntime(app)?.auditDb;
    if (!auditDb && !options.auditEnabled) return;
    await audit(
      {
        actor: params.actor,
        action: params.action,
        result: params.result,
        ip: params.ip,
        userAgent: params.userAgent,
        at: new Date().toISOString(),
        scope: params.scope ?? null,
      },
      auditDb ? { db: auditDb } : {},
    );
  };

  app.post(
    fullPath,
    {
      config: {
        v1OpenApi: {
          method: "POST",
          fullPath,
          scope: "read:finance",
          authMode: "session_only",
          capability: "export",
          idempotent: false,
          bodySchema: PostAccountantPackBodySchema,
          requestContentType: "application/json",
          responseContentType: "application/octet-stream",
          summary,
          tags: ["business", "export"],
        },
      },
    },
    async (request, reply) => {
      const ip = sanitizeAuditIp(request.ip);
      const userAgent = sanitizeAuditUserAgent(
        Array.isArray(request.headers["user-agent"])
          ? request.headers["user-agent"][0]
          : request.headers["user-agent"],
      );
      let actorId: Id | null = null;
      let primaryScope: Scope | null = null;
      let packBytes: Uint8Array | null = null;
      let responseHijacked = false;

      try {
        const ctx = await authorize(request, "read:finance");
        actorId = ctx.user_id;

        rejectForeignScopeOverride(request.body);
        const dto = validateInput(PostAccountantPackBodySchema, request.body);
        const period = parseBusinessPeriodParam(dto.period);
        const view = parseViewParam(dto.view, "all");
        const recipient =
          dto.recipient !== undefined && dto.recipient !== null
            ? validateAgePublicRecipient(dto.recipient).recipient
            : undefined;

        const runtime = getAuthRuntime(app) ?? undefined;
        const pool =
          options.scopePool ??
          runtime?.scopePool ??
          (await getDefaultScopePool());

        const epoch = await consumeSensitiveExportGrant(request, ctx, {
          purpose: "accountant_pack",
          params: {
            period: dto.period,
            view,
            recipient: recipient ?? null,
          },
          nonce: dto.exportGrantNonce,
          ...(runtime ? { runtime } : {}),
          ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
          pool,
          auditAction: AUDIT_ACTIONS.ACCOUNTANT_PACK_EXPORT,
        });

        const built = await buildAccountantPackInternal(
          ctx,
          period,
          epoch,
          recipient,
          {
            pool,
            ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
            ...(options.useBootstrapPool !== undefined
              ? { useBootstrapPool: options.useBootstrapPool }
              : {}),
            ...(options.keyring ? { keyring: options.keyring } : {}),
            ...(options.documentStorage
              ? { storage: options.documentStorage }
              : {}),
            view,
            ...(options.ageOptions ? { ageOptions: options.ageOptions } : {}),
          },
        );
        packBytes = built.bytes;
        primaryScope = built.scopeRows[0] ?? null;

        await options.onBeforeRelease?.();

        await emitAudit({
          actor: actorId,
          action: AUDIT_ACTIONS.ACCOUNTANT_PACK_EXPORT,
          result: "success",
          scope: primaryScope,
          ip,
          userAgent,
        });

        await options.onAfterAudit?.();

        // Hold exclusive workspace release barrier + membership FOR SHARE lock across verification & HTTP handoff
        await withScope(
          ctx,
          async (tx) => {
            await lockAndVerifyAccountantRelease(tx, ctx, epoch, built);
            await options.onLockedHandoff?.();
            responseHijacked = true;
            await sendHijackedResponseBytes(
              reply,
              {
                "content-type": built.contentType,
                "content-disposition": `attachment; filename="${built.filename}"`,
                "cache-control": "no-store, no-cache, must-revalidate, private",
                pragma: "no-cache",
                "x-content-type-options": "nosniff",
              },
              built.bytes,
            );
          },
          { pool, expectedEpoch: epoch },
        );
        return reply;
      } catch (err) {
        try {
          await emitAudit({
            actor: actorId,
            action: AUDIT_ACTIONS.ACCOUNTANT_PACK_ABORTED,
            result:
              err instanceof DomainError &&
              (err.statusCode === 401 || err.statusCode === 403)
                ? "denied"
                : "error",
            scope: primaryScope,
            ip,
            userAgent,
          });
        } catch {
          // Best-effort abort audit
        }
        if (responseHijacked) {
          if (!reply.raw.destroyed) {
            reply.raw.destroy();
          }
          return reply;
        }
        if (err instanceof DomainError) {
          return reply.status(err.statusCode).send({
            error: err.message,
            code: err.code,
            ...(err.details ? { details: err.details } : {}),
          });
        }
        request.log.error({ err }, "Accountant Pack export failed");
        return reply.status(500).send({
          error: "Internal server error",
          code: "INTERNAL_ERROR",
        });
      } finally {
        packBytes?.fill(0);
      }
    },
  );
}
