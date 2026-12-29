import crypto from "node:crypto";
import {
  type CreateMappingTemplateBodyDto,
  CreateMappingTemplateBodySchema,
  type CsvDelimiterDto,
  type ImportBatchDto,
  ImportBatchIdParamsSchema,
  type ImportBatchStatusDto,
  type ImportCommitBodyDto,
  ImportCommitBodySchema,
  type ImportCommitResponseDto,
  ImportCommitResponseSchema,
  type ImportFormatDto,
  type ImportParserInfoDto,
  type ImportPreviewBodyDto,
  ImportPreviewBodySchema,
  type ImportPreviewResponseDto,
  ImportPreviewResponseSchema,
  type ImportPreviewRowDto,
  type ImportRowDecisionDto,
  type ImportRowErrorDto,
  type ListImportParsersResponseDto,
  ListImportParsersResponseSchema,
  type ListMappingTemplatesQueryDto,
  ListMappingTemplatesQuerySchema,
  type ListMappingTemplatesResponseDto,
  ListMappingTemplatesResponseSchema,
  type MappingConfigDto,
  type MappingConfigOutputDto,
  MappingConfigSchema,
  type MappingTemplateDto,
  type MappingTemplateFormatDto,
  MappingTemplateIdParamsSchema,
  MappingTemplateResponseSchema,
  NoContentResponseSchema,
  type StatementCoverageDto,
  type SuggestedStatementPeriodDto,
  type UpdateMappingTemplateBodyDto,
  UpdateMappingTemplateBodySchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertPgBigInt,
  type BankParser,
  type BankRow,
  buildRestoredCommitEffects,
  collectReconcilePreLockTransactionIds,
  type CommitEffect,
  computeOpeningEffectDigest,
  ConflictError,
  createTxLockOrderGuard,
  type Ctx,
  type Day,
  deriveOpening,
  hasTxLockMode,
  type Id,
  lockImport,
  maskCardSecretsInImportedText,
  MAX_RECONCILE_ROWS,
  type MoneyTx,
  NotFoundError,
  normalizeCurrency,
  type OpeningState,
  type PostedMovement,
  previewReconcile,
  rebaseOpeningBackwards,
  type ReconcileConflictResolution,
  reconcileDetailed,
  recordBookingConfirmations,
  recordEffects,
  recordLockedTransactionIds,
  type Scope,
  type SupportedCurrency,
  type TxLockOrderGuard,
  ValidationError,
  type Visibility,
  wouldInvertTxLockOrder,
} from "@tresorium/core";
import { classifyWithOrigin, loadActiveScopeRules } from "@tresorium/core/rules";
import {
  createCustomMappingParser,
  type DetailedBankParser,
  detectBankParser,
  listPacks,
  type MappingConfig,
  type PolishBankParser,
  type PreviewParseResult,
  previewDetailed,
} from "@tresorium/country-packs";
import "@tresorium/country-packs/pl";
import type { Tx } from "@tresorium/db";
import {
  detectCsvDelimiter,
  ImportLimitError,
  ImportValidationError,
  MAX_IMPORT_BYTES,
  readGrid,
  readStatementDetailedIsolated,
} from "@tresorium/imports";
import {
  enqueueMarketGap,
  type FixOptions,
  type FxQuote,
  fix,
  type MarketGapRecorder,
} from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import {
  computeOpeningPreview,
  loadPostedAccountMovements,
  parseOpeningAnchorInput,
  resolveTargetScope,
} from "./accounts.js";
import {
  recalculateScopeWealthFromDays,
  resolveCallerCtxFromTx,
} from "./backfill.js";
import { refreshScopeBudgetsAfterRollback } from "./budgets.js";
import { loadTransferPairDtosByIds } from "./reconcile.js";
import {
  inspectVoidedSourceCandidates,
  restoreSourcesUnderLock,
  type VoidedSourceCandidateInput,
} from "./reimport.js";
import { registerV1Route, type ScopedRunner } from "./routes.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

const DEFAULT_IMPORT_BATCH_TTL_SECONDS = 30 * 60; // 30 minutes
export const PREVIEW_JSON_BODY_LIMIT_BYTES = 16 * 1024 * 1024; // 16 MiB for up to 10 MiB raw file in base64 + JSON envelope
const IMPORT_ROW_SQL_CHUNK_SIZE = 1_000;
const STRICT_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const ZIP_LOCAL_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
const ZIP_EMPTY_MAGIC = [0x50, 0x4b, 0x05, 0x06] as const;
const ZIP_SPANNED_MAGIC = [0x50, 0x4b, 0x07, 0x08] as const;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;
const SENTINEL_ERROR_DAY: Day = "1970-01-01";

export interface ImportBatchDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly account_id: string;
  readonly format: ImportFormatDto;
  readonly parser_id: string | null;
  readonly input_hash: string;
  readonly status: ImportBatchStatusDto;
  readonly row_count: number;
  readonly expires_at: Date | string;
  readonly committed_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
  readonly is_expired?: boolean;
}

interface ImportRowDbRow {
  readonly id: string;
  readonly row_index: number;
  readonly booked_on: string;
  readonly occurred_on: string | null;
  readonly amount_minor: string;
  readonly currency: string;
  readonly payee: string;
  readonly title: string;
  readonly source_id: string | null;
  readonly fingerprint: string;
  readonly decision: ImportRowDecisionDto;
  readonly error_code: string | null;
  readonly transaction_id: string | null;
}

interface MappingTemplateDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly name: string;
  readonly format: MappingTemplateFormatDto;
  readonly config: unknown;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface PreparedImportCommitFx {
  readonly accountCurrency: SupportedCurrency;
  readonly baseCurrency: SupportedCurrency;
  readonly quotesByDay: ReadonlyMap<Day, FxQuote>;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

export function sha256HexBytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function sha256HexText(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function startsWithMagic(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.byteLength < magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

function isZipMagic(bytes: Uint8Array): boolean {
  return (
    startsWithMagic(bytes, ZIP_LOCAL_MAGIC) ||
    startsWithMagic(bytes, ZIP_EMPTY_MAGIC) ||
    startsWithMagic(bytes, ZIP_SPANNED_MAGIC)
  );
}

export function decodeFileBase64(rawBase64: string): Uint8Array {
  const compact = rawBase64.replace(/\s+/g, "");
  if (compact.length === 0) {
    throw new ImportValidationError("Uploaded file is empty", {
      code: "IMPORT_EMPTY_FILE",
    });
  }

  // Fast pre-decode size bound check so oversized files fail with 413 immediately
  const estimatedBytes = Math.floor((compact.length * 3) / 4);
  if (estimatedBytes > MAX_IMPORT_BYTES + 4) {
    throw new ImportLimitError(
      `Import file exceeds maximum allowed size of ${MAX_IMPORT_BYTES} bytes`,
      {
        statusCode: 413,
        code: "IMPORT_FILE_TOO_LARGE",
        details: { maxBytes: MAX_IMPORT_BYTES },
      },
    );
  }

  if (!STRICT_BASE64_RE.test(compact)) {
    throw new ValidationError("fileBase64 must be a valid base64-encoded payload", {
      code: "INVALID_BASE64",
    });
  }

  const buf = Buffer.from(compact, "base64");
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (bytes.byteLength === 0) {
    throw new ImportValidationError("Uploaded file is empty", {
      code: "IMPORT_EMPTY_FILE",
    });
  }
  if (bytes.byteLength > MAX_IMPORT_BYTES) {
    throw new ImportLimitError(
      `Import file size (${bytes.byteLength} bytes) exceeds maximum allowed limit of ${MAX_IMPORT_BYTES} bytes`,
      {
        statusCode: 413,
        code: "IMPORT_FILE_TOO_LARGE",
        details: { bytes: bytes.byteLength, maxBytes: MAX_IMPORT_BYTES },
      },
    );
  }
  return bytes;
}

/**
 * Inspects raw file magic bytes and leading text tokens strictly (NEVER filenames)
 * to dispatch to either the isolated statement parser or isolated grid parser.
 */
export function detectRawInputKind(
  bytes: Uint8Array,
): "xlsx" | "statement" | "csv" | "grid_reject" {
  if (isZipMagic(bytes)) {
    return "xlsx";
  }
  if (startsWithMagic(bytes, PDF_MAGIC) || startsWithMagic(bytes, OLE2_MAGIC)) {
    return "grid_reject";
  }

  let start = 0;
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    start = 3;
  }

  // Check for UTF-16 XML statements too (readStatementDetailed handles UTF-16 BOM)
  if (
    bytes.byteLength >= 4 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x3c && bytes[3] === 0x00) ||
      (bytes[0] === 0xfe && bytes[1] === 0xff && bytes[2] === 0x00 && bytes[3] === 0x3c))
  ) {
    return "statement";
  }

  let firstNonWs = -1;
  const scanLimit = Math.min(bytes.byteLength, 4096);
  for (let i = start; i < scanLimit; i += 1) {
    const b = bytes[i]!;
    if (b === 0x00) {
      return "grid_reject";
    }
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      firstNonWs = i;
      break;
    }
  }

  if (firstNonWs === -1) {
    return "csv";
  }

  const peekLen = Math.min(bytes.byteLength - firstNonWs, 512);
  let peek = "";
  for (let i = 0; i < peekLen; i += 1) {
    const b = bytes[firstNonWs + i]!;
    peek += b < 0x80 ? String.fromCharCode(b) : " ";
  }

  if (
    peek.startsWith("<") ||
    /^OFXHEADER\s*:/i.test(peek) ||
    /^:20:/.test(peek) ||
    /^\{[1-4]:/.test(peek) ||
    /^-\s*\r?\n\s*:20:/.test(peek)
  ) {
    return "statement";
  }

  return "csv";
}

export function suggestDelimiterFromCsvBytes(
  bytes: Uint8Array,
  encoding: string,
): CsvDelimiterDto | null {
  try {
    const sample = bytes.subarray(0, Math.min(bytes.byteLength, 64 * 1024));
    const decoderLabel =
      encoding === "cp1250" || encoding === "windows-1250"
        ? "windows-1250"
        : encoding === "iso-8859-2"
          ? "iso-8859-2"
          : "utf-8";
    let text: string;
    try {
      text = new TextDecoder(decoderLabel, { fatal: true }).decode(sample);
    } catch {
      text = new TextDecoder("windows-1250", { fatal: false }).decode(sample);
    }
    return detectCsvDelimiter(text);
  } catch {
    return null;
  }
}

function listRegisteredBankParsers(): readonly BankParser[] {
  const seen = new Set<string>();
  const parsers: BankParser[] = [];
  for (const pack of listPacks()) {
    for (const parser of pack.bankCsvParsers) {
      if (!seen.has(parser.id)) {
        seen.add(parser.id);
        parsers.push(parser);
      }
    }
  }
  return parsers;
}

function toParserInfoDto(parser: BankParser): ImportParserInfoDto {
  const pl = parser as Partial<PolishBankParser>;
  return {
    id: parser.id,
    version: parser.version,
    bankName: pl.bankName ?? parser.id,
    exportVersion: pl.exportVersion ?? parser.version,
    verifiedOnRealSample: Boolean(pl.verifiedOnRealSample),
  };
}

export function mapImportBatchDto(row: ImportBatchDbRow): ImportBatchDto {
  return {
    id: row.id,
    accountId: row.account_id,
    format: row.format,
    parserId: row.parser_id,
    inputHash: row.input_hash,
    status: row.status,
    rowCount: Number(row.row_count),
    expiresAt: toIsoInstant(row.expires_at),
    committedAt: row.committed_at ? toIsoInstant(row.committed_at) : null,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(),
  };
}

function mapMappingTemplateDto(row: MappingTemplateDbRow): MappingTemplateDto {
  const parsedConfig = MappingConfigSchema.parse(row.config);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    name: row.name,
    format: row.format,
    config: parsedConfig,
    createdAt: toIsoInstant(row.created_at),
    revision: BigInt(row.revision).toString(),
  };
}

function extractPgErrorCode(err: unknown): string | null {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return null;
}

function toCoreMappingConfig(
  dto: MappingConfigDto | MappingConfigOutputDto,
): MappingConfig {
  return {
    ...(dto.delimiter !== undefined ? { delimiter: dto.delimiter } : {}),
    headerRowIndex: dto.headerRowIndex,
    ...(dto.firstDataRowIndex !== undefined
      ? { firstDataRowIndex: dto.firstDataRowIndex }
      : {}),
    columns: {
      booked: dto.columns.booked,
      ...(dto.columns.occurred !== undefined
        ? { occurred: dto.columns.occurred }
        : {}),
      ...(dto.columns.payee !== undefined ? { payee: dto.columns.payee } : {}),
      ...(dto.columns.title !== undefined ? { title: dto.columns.title } : {}),
      ...(dto.columns.sourceId !== undefined
        ? { sourceId: dto.columns.sourceId }
        : {}),
      ...(dto.columns.currency !== undefined
        ? { currency: dto.columns.currency }
        : {}),
      ...(dto.columns.amount !== undefined
        ? { amount: dto.columns.amount }
        : {}),
      ...(dto.columns.debit !== undefined ? { debit: dto.columns.debit } : {}),
      ...(dto.columns.credit !== undefined
        ? { credit: dto.columns.credit }
        : {}),
      ...(dto.columns.dcIndicator !== undefined
        ? { dcIndicator: dto.columns.dcIndicator }
        : {}),
    },
    amountMode: dto.amountMode,
    decimalSeparator: dto.decimalSeparator,
    ...(dto.signConvention !== undefined
      ? { signConvention: dto.signConvention }
      : {}),
    ...(dto.debitTokens !== undefined ? { debitTokens: dto.debitTokens } : {}),
    ...(dto.creditTokens !== undefined
      ? { creditTokens: dto.creditTokens }
      : {}),
    dateFormat: dto.dateFormat,
    ...(dto.defaultCurrency !== undefined
      ? { defaultCurrency: dto.defaultCurrency }
      : {}),
  };
}

export function detectSampleColumns(sampleRows: readonly (readonly string[])[]): string[] {
  let best: readonly string[] = [];
  for (const row of sampleRows) {
    const nonEmptyCount = row.filter((cell) => cell.trim().length > 0).length;
    if (nonEmptyCount > best.filter((cell) => cell.trim().length > 0).length) {
      best = row;
    }
  }
  return best.map((cell, idx) => {
    const trimmed = cell.trim();
    return trimmed.length > 0 ? trimmed : `Column ${idx + 1}`;
  });
}

async function previewImportApi(
  runScoped: ScopedRunner,
  input: ImportPreviewBodyDto,
  batchTtlSeconds: number,
): Promise<ImportPreviewResponseDto> {
  const modeCount =
    (input.templateId !== undefined ? 1 : 0) +
    (input.mapping !== undefined ? 1 : 0) +
    (input.parserId !== undefined ? 1 : 0);
  if (modeCount > 1) {
    throw new ValidationError(
      "Specify at most one of templateId, mapping, or parserId",
      { code: "CONFLICTING_IMPORT_OPTIONS" },
    );
  }

  // Validate target account scope/archived state and optional mapping template
  // BEFORE decoding base64 or spawning the isolated parser worker.
  const loadedTemplate = await runScoped(async (tx) => {
    const accRes = await tx.client.query<{
      id: string;
      archived_at: Date | string | null;
    }>(
      `SELECT id, archived_at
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
    if (acc.archived_at !== null) {
      throw new ConflictError("Cannot preview import onto an archived account", {
        code: "ACCOUNT_ARCHIVED",
      });
    }

    if (input.templateId === undefined) {
      return null;
    }

    const res = await tx.client.query<MappingTemplateDbRow>(
      `SELECT
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         name,
         format,
         config,
         created_at,
         revision::text AS revision
       FROM public.mapping_templates
       WHERE id = $1::uuid
       LIMIT 1`,
      [input.templateId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new NotFoundError("Mapping template not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    const mapped = mapMappingTemplateDto(row);
    return {
      id: mapped.id,
      name: mapped.name,
      format: mapped.format,
      config: mapped.config,
    };
  });

  // Raw bytes live exclusively in memory for the duration of this preview request
  const rawBytes = decodeFileBase64(input.fileBase64);
  const inputHash = sha256HexBytes(rawBytes);

  const requestedFormat = input.format ?? "auto";
  const detectedKind = detectRawInputKind(rawBytes);
  const isStatementRequest =
    requestedFormat === "mt940" ||
    requestedFormat === "camt053" ||
    requestedFormat === "ofx" ||
    (requestedFormat === "auto" && detectedKind === "statement");

  let effectiveFormat: ImportFormatDto;
  let parseResult: PreviewParseResult;
  let parserMeta: ImportParserInfoDto | null = null;
  let headerSuggestedStatementPeriod: SuggestedStatementPeriodDto | null = null;

  if (isStatementRequest) {
    if (loadedTemplate !== null || input.mapping !== undefined) {
      throw new ValidationError(
        "Custom column mappings apply only to CSV/XLSX files, not bank statements",
        { code: "INVALID_MAPPING_FOR_FORMAT" },
      );
    }

    // Parse strictly OUTSIDE any DB transaction inside isolated worker
    const detailed = await readStatementDetailedIsolated(rawBytes);
    if (requestedFormat !== "auto" && detailed.format !== requestedFormat) {
      throw new ValidationError(
        `Statement format mismatch: expected ${requestedFormat}, detected ${detailed.format}`,
        { code: "IMPORT_FORMAT_MISMATCH" },
      );
    }

    if (
      detailed.openingBalance?.date &&
      detailed.closingBalance?.date &&
      detailed.openingBalance.date <= detailed.closingBalance.date
    ) {
      headerSuggestedStatementPeriod = {
        fromDay: assertIsoDay(detailed.openingBalance.date),
        toDay: assertIsoDay(detailed.closingBalance.date),
        closingMinor: detailed.closingBalance.money.minor.toString(10),
        source: "statement_header",
      };
    }

    effectiveFormat = detailed.format;
    const totals: Record<string, bigint> = {};
    const entries = detailed.rows.map((row, idx) => {
      totals[row.amount.currency] = assertPgBigInt(
        (totals[row.amount.currency] ?? 0n) + row.amount.minor,
        "statement currency sum",
      );
      return {
        kind: "row" as const,
        rowIndex: idx,
        gridRowIndex: idx,
        row,
      };
    });

    parseResult = {
      parserId: detailed.format,
      parserVersion: "1.0.0",
      bankName: detailed.format.toUpperCase(),
      exportVersion: detailed.format,
      verifiedOnRealSample: false,
      headerRowIndex: -1,
      rows: detailed.rows,
      entries,
      rowErrors: [],
      totalAmountMinorByCurrency: totals,
      skippedRowCount: 0,
    };
  } else {
    if (requestedFormat === "xlsx" && !isZipMagic(rawBytes)) {
      throw new ImportValidationError(
        "Requested format is xlsx but file does not have a valid OOXML/ZIP header",
        { code: "IMPORT_FORMAT_MISMATCH" },
      );
    }
    if (requestedFormat === "csv" && isZipMagic(rawBytes)) {
      throw new ImportValidationError(
        "Requested format is csv but file has an Excel (.xlsx) ZIP header",
        { code: "IMPORT_FORMAT_MISMATCH" },
      );
    }

    const tabularFormat: MappingTemplateFormatDto =
      requestedFormat === "xlsx" ||
      (requestedFormat === "auto" && detectedKind === "xlsx")
        ? "xlsx"
        : "csv";

    const encoding = input.encoding ?? "auto";
    const effectiveDelimiter =
      input.delimiter ??
      loadedTemplate?.config.delimiter ??
      input.mapping?.delimiter;

    // Parse strictly OUTSIDE any DB transaction inside isolated worker
    const grid = await readGrid(
      rawBytes,
      encoding,
      effectiveDelimiter !== undefined
        ? { delimiter: effectiveDelimiter }
        : undefined,
    );

    const registeredParsers = listRegisteredBankParsers();
    let selectedParser: BankParser | DetailedBankParser | null = null;

    if (loadedTemplate !== null) {
      selectedParser = createCustomMappingParser(
        toCoreMappingConfig(loadedTemplate.config),
        {
          id: `template:${loadedTemplate.id}`,
          label: loadedTemplate.name,
        },
      );
    } else if (input.mapping !== undefined) {
      selectedParser = createCustomMappingParser(
        toCoreMappingConfig(input.mapping),
      );
    } else if (input.parserId !== undefined) {
      const found = registeredParsers.find((p) => p.id === input.parserId);
      if (!found) {
        throw new ValidationError(
          `Unknown bank parser "${input.parserId}"`,
          { code: "UNKNOWN_BANK_PARSER" },
        );
      }
      selectedParser = found;
    } else {
      selectedParser = detectBankParser(grid, registeredParsers);
    }

    // Unrecognized headers -> instruct client to open the Custom Column Mapper wizard
    if (selectedParser === null) {
      const sampleRows = grid
        .slice(0, 15)
        .map((row) => row.map((cell) => maskCardSecretsInImportedText(cell)));
      return {
        status: "needs_mapping",
        detectedFormat: tabularFormat,
        inputHash,
        sampleRows,
        detectedColumns: detectSampleColumns(sampleRows),
        suggestedDelimiter:
          tabularFormat === "csv"
            ? (effectiveDelimiter ?? suggestDelimiterFromCsvBytes(rawBytes, encoding))
            : null,
        availableParsers: registeredParsers.map(toParserInfoDto),
      };
    }

    effectiveFormat = tabularFormat;
    parseResult = previewDetailed(grid, selectedParser);
    parserMeta = {
      id: parseResult.parserId,
      version: parseResult.parserVersion,
      bankName: parseResult.bankName ?? parseResult.parserId,
      exportVersion: parseResult.exportVersion ?? parseResult.parserVersion,
      verifiedOnRealSample: parseResult.verifiedOnRealSample,
    };
  }

  // Bound total staged rows (valid + error) before touching PostgreSQL to prevent staging DoS
  if (parseResult.entries.length > MAX_RECONCILE_ROWS) {
    throw new ValidationError(
      `Import contains ${parseResult.entries.length} rows, exceeding maximum of ${MAX_RECONCILE_ROWS} rows per batch`,
      {
        code: "IMPORT_TOO_MANY_ROWS",
        details: {
          rows: parseResult.entries.length,
          maxRows: MAX_RECONCILE_ROWS,
        },
      },
    );
  }

  // Persist preview staging batch & rows inside scoped transaction (zero raw file bytes stored!)
  return runScoped(async (tx) => {
    const accRes = await tx.client.query<{
      id: string;
      workspace_id: string;
      scope_id: string;
      owner_user_id: string;
      visibility: Visibility;
      currency: string;
      opening_state: OpeningState;
      opening_balance_minor: string;
      opening_balance_on: string;
      revision: string;
      archived_at: Date | string | null;
    }>(
      `SELECT
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         currency,
         opening_state,
         opening_balance_minor::text AS opening_balance_minor,
         opening_balance_on::text AS opening_balance_on,
         revision::text AS revision,
         archived_at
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
    if (acc.archived_at !== null) {
      throw new ConflictError("Cannot preview import onto an archived account", {
        code: "ACCOUNT_ARCHIVED",
      });
    }
    const accountCurrency = normalizeCurrency(acc.currency);

    interface StagedValidEntry {
      readonly rowIndex: number;
      readonly gridRowIndex: number;
      readonly row: BankRow;
    }
    interface StagedErrorEntry {
      readonly rowIndex: number;
      readonly gridRowIndex: number;
      readonly code: string;
      readonly message: string;
      readonly rawRow: readonly string[];
    }

    const validEntries: StagedValidEntry[] = [];
    const errorEntriesByIndex = new Map<number, StagedErrorEntry>();
    const validIndexToOriginal = new Map<number, number>();
    const originalToValidIndex = new Map<number, number>();
    const currencySums: Record<string, bigint> = {};

    for (const entry of parseResult.entries) {
      if (entry.kind === "error") {
        errorEntriesByIndex.set(entry.rowIndex, {
          rowIndex: entry.rowIndex,
          gridRowIndex: entry.gridRowIndex,
          code: entry.errorCode,
          message: maskCardSecretsInImportedText(entry.message).slice(0, 512),
          rawRow: entry.rawRow.map((cell) =>
            maskCardSecretsInImportedText(cell),
          ),
        });
        continue;
      }

      const maskedRow: BankRow = {
        ...entry.row,
        payee: maskCardSecretsInImportedText(entry.row.payee),
        title: maskCardSecretsInImportedText(entry.row.title),
      };

      const rowCcy = normalizeCurrency(maskedRow.amount.currency);
      currencySums[rowCcy] = assertPgBigInt(
        (currencySums[rowCcy] ?? 0n) + maskedRow.amount.minor,
        "preview currency sum",
      );

      if (rowCcy !== accountCurrency) {
        errorEntriesByIndex.set(entry.rowIndex, {
          rowIndex: entry.rowIndex,
          gridRowIndex: entry.gridRowIndex,
          code: "CURRENCY_MISMATCH",
          message: `Row currency (${rowCcy}) does not match account currency (${accountCurrency})`,
          rawRow: [
            maskedRow.booked,
            maskedRow.payee,
            maskedRow.title,
            maskedRow.amount.minor.toString(10),
            rowCcy,
          ],
        });
        continue;
      }

      const validIdx = validEntries.length;
      validEntries.push({
        rowIndex: entry.rowIndex,
        gridRowIndex: entry.gridRowIndex,
        row: maskedRow,
      });
      validIndexToOriginal.set(validIdx, entry.rowIndex);
      originalToValidIndex.set(entry.rowIndex, validIdx);
    }

    const parserIdDb = parseResult.parserId.slice(0, 120);
    const previewSourceLabel = (
      parserIdDb ? `import:${parserIdDb}` : `import:${effectiveFormat}`
    ).slice(0, 64);

    const reconciled = await previewReconcile(
      tx,
      acc.id,
      validEntries.map((v) => v.row),
      { batchId: null, source: previewSourceLabel },
    );

    const decisionByValidIdx = new Map(
      reconciled.decisions.map((d) => [d.rowIndex, d]),
    );

    // Inspect voided source_id collisions to distinguish rollback-proven restorable
    // candidates from manual voids, payload/fingerprint mismatches, or blocked rows.
    const voidedCandidates: VoidedSourceCandidateInput[] = [];
    const conflictTxIdsToCheckStatus = new Set<Id>();
    for (let validIdx = 0; validIdx < validEntries.length; validIdx += 1) {
      const staged = validEntries[validIdx]!;
      const decisionObj = decisionByValidIdx.get(validIdx)!;
      if (decisionObj.decision !== "conflict" || decisionObj.transactionId === null) {
        continue;
      }
      conflictTxIdsToCheckStatus.add(decisionObj.transactionId);
      if (
        decisionObj.reason === "VOIDED_SOURCE_ID_CONFLICT" &&
        decisionObj.sourceId !== null
      ) {
        voidedCandidates.push({
          rowIndex: staged.rowIndex,
          sourceId: decisionObj.sourceId,
          bookedOn: assertIsoDay(staged.row.booked),
          amountMinor: assertPgBigInt(
            staged.row.amount.minor,
            "preview.amount.minor",
          ),
          currency: normalizeCurrency(staged.row.amount.currency),
          fingerprint: decisionObj.fingerprint,
          transactionId: decisionObj.transactionId,
        });
      }
    }

    const rawVoidedProposalsByRowIndex = await inspectVoidedSourceCandidates(tx, {
      scope: { workspace_id: acc.workspace_id, scope_id: acc.scope_id },
      accountId: acc.id,
      candidates: voidedCandidates,
    });

    // Only the primary occurrence of each eligible voided transaction in a batch
    // proposes restoration; identical duplicate lines become DUPLICATE_IN_BATCH.
    const effectiveVoidedProposalsByRowIndex = new Map(
      rawVoidedProposalsByRowIndex,
    );
    const seenEligibleVoidedTxIds = new Set<string>();
    for (let validIdx = 0; validIdx < validEntries.length; validIdx += 1) {
      const staged = validEntries[validIdx]!;
      const proposal = effectiveVoidedProposalsByRowIndex.get(staged.rowIndex);
      if (!proposal || !proposal.eligible) continue;
      const txKey = proposal.transactionId.toLowerCase();
      if (seenEligibleVoidedTxIds.has(txKey)) {
        effectiveVoidedProposalsByRowIndex.set(staged.rowIndex, {
          ...proposal,
          eligible: false,
          effectId: null,
          expectedRevision: null,
          rejectionReason: "DUPLICATE_IN_BATCH",
        });
      } else {
        seenEligibleVoidedTxIds.add(txKey);
      }
    }

    // Ensure any conflict referencing a voided transaction stores transaction_id = NULL
    // in public.import_rows to obey the migration 034 enforce_posted_tx_import_rows_trg guard.
    const voidedTxIdSet = new Set<Id>();
    if (conflictTxIdsToCheckStatus.size > 0) {
      const voidedCheckRes = await tx.client.query<{ id: string }>(
        `SELECT id
         FROM public.transactions
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = ANY($3::uuid[])
           AND (status <> 'posted' OR voided_at IS NOT NULL)`,
        [acc.workspace_id, acc.scope_id, [...conflictTxIdsToCheckStatus]],
      );
      for (const r of voidedCheckRes.rows) {
        voidedTxIdSet.add(r.id);
      }
    }

    // Compute opening-balance preview equation in account currency using posted DB rows,
    // deduplicated new 'import' rows, and any caller-selected eligible voided-source restores.
    const existingPosted = await loadPostedAccountMovements(tx, {
      workspaceId: acc.workspace_id,
      scopeId: acc.scope_id,
      accountId: acc.id,
    });
    const requestedRestoreRowIndices = new Set<number>(
      input.restoreRowIndices ?? [],
    );
    const newImportMovements: PostedMovement[] = [];
    for (let validIdx = 0; validIdx < validEntries.length; validIdx += 1) {
      const decisionObj = decisionByValidIdx.get(validIdx)!;
      const staged = validEntries[validIdx]!;
      const isNewImport = decisionObj.decision === "import";
      const effectiveVoided = effectiveVoidedProposalsByRowIndex.get(
        staged.rowIndex,
      );
      const isSelectedEligibleRestore =
        decisionObj.decision === "conflict" &&
        requestedRestoreRowIndices.has(staged.rowIndex) &&
        effectiveVoided !== undefined &&
        effectiveVoided.eligible;
      if (!isNewImport && !isSelectedEligibleRestore) continue;
      newImportMovements.push({
        id: isSelectedEligibleRestore
          ? effectiveVoided.transactionId
          : `preview:${staged.rowIndex}`,
        day: assertIsoDay(staged.row.booked),
        minor: assertPgBigInt(staged.row.amount.minor, "preview.amount.minor"),
      });
    }
    const parsedOpeningAnchor = input.openingAnchor
      ? parseOpeningAnchorInput(input.openingAnchor)
      : undefined;
    const openingPreview = computeOpeningPreview({
      account: {
        currency: accountCurrency,
        openingState: acc.opening_state,
        openingBalanceMinor: assertPgBigInt(
          BigInt(acc.opening_balance_minor),
          "opening_balance_minor",
        ),
        openingBalanceOn: assertIsoDay(
          String(acc.opening_balance_on).slice(0, 10),
        ),
        revision: acc.revision,
      },
      existingPosted,
      newImportMovements,
      ...(parsedOpeningAnchor ? { anchor: parsedOpeningAnchor } : {}),
    });

    const totalRows = parseResult.entries.length;

    const batchRes = await tx.client.query<ImportBatchDbRow>(
      `INSERT INTO public.import_batches (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         account_id,
         format,
         parser_id,
         input_hash,
         status,
         row_count,
         expires_at
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::uuid,
         $6::text,
         $7::text,
         $8::text,
         'preview',
         $9::integer,
         now() + ($10::bigint * interval '1 second')
       )
       RETURNING
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         account_id,
         format,
         parser_id,
         input_hash,
         status,
         row_count,
         expires_at,
         committed_at,
         created_at,
         revision::text AS revision`,
      [
        acc.workspace_id,
        acc.scope_id,
        acc.owner_user_id,
        acc.visibility,
        acc.id,
        effectiveFormat,
        parserIdDb,
        inputHash,
        totalRows,
        String(batchTtlSeconds),
      ],
    );
    const batchRow = batchRes.rows[0]!;

    const previewRowsWithoutId: Array<Omit<ImportPreviewRowDto, "rowId">> = [];
    const rowErrors: ImportRowErrorDto[] = [];
    const rowsToInsert: Array<{
      readonly rowIndex: number;
      readonly bookedOn: Day;
      readonly occurredOn: Day | null;
      readonly amountMinor: string;
      readonly currency: string;
      readonly payee: string;
      readonly title: string;
      readonly sourceId: string | null;
      readonly fingerprint: string;
      readonly decision: ImportRowDecisionDto;
      readonly errorCode: string | null;
      readonly transactionId: Id | null;
    }> = [];

    let importCount = 0;
    let duplicateCount = 0;
    let conflictCount = 0;
    let voidedConflictCount = 0;
    let restorableCount = 0;
    let skipCount = 0;
    let errorCount = 0;

    for (let idx = 0; idx < totalRows; idx += 1) {
      const errEntry = errorEntriesByIndex.get(idx);
      if (errEntry !== undefined) {
        errorCount += 1;
        const errFingerprint = sha256HexText(
          `tresorium:import-row-error:${batchRow.id}:${idx}`,
        );
        rowsToInsert.push({
          rowIndex: idx,
          bookedOn: SENTINEL_ERROR_DAY,
          occurredOn: null,
          amountMinor: "0",
          currency: accountCurrency,
          payee: "",
          title: errEntry.message.slice(0, 512),
          sourceId: null,
          fingerprint: errFingerprint,
          decision: "error",
          errorCode: errEntry.code.slice(0, 128),
          transactionId: null,
        });

        rowErrors.push({
          rowIndex: idx,
          gridRowIndex: errEntry.gridRowIndex,
          code: errEntry.code,
          message: errEntry.message,
          rawRow: [...errEntry.rawRow],
        });

        previewRowsWithoutId.push({
          rowIndex: idx,
          gridRowIndex: errEntry.gridRowIndex,
          decision: "error",
          errorCode: errEntry.code,
          reason: errEntry.code,
          bookedOn: null,
          occurredOn: null,
          amountMinor: null,
          currency: null,
          payee: "",
          title: errEntry.message.slice(0, 512),
          sourceId: null,
          fingerprint: errFingerprint,
          transactionId: null,
          conflictCandidateIds: [],
          voidedSource: null,
        });
        continue;
      }

      const validIdx = originalToValidIndex.get(idx)!;
      const staged = validEntries[validIdx]!;
      const decisionObj = decisionByValidIdx.get(validIdx)!;

      if (decisionObj.decision === "import") importCount += 1;
      else if (decisionObj.decision === "duplicate") duplicateCount += 1;
      else if (decisionObj.decision === "conflict") conflictCount += 1;
      else if (decisionObj.decision === "skip") skipCount += 1;

      const rowErrorCode =
        decisionObj.decision === "conflict" ? decisionObj.reason : null;

      const voidedSource = effectiveVoidedProposalsByRowIndex.get(idx) ?? null;
      if (voidedSource !== null) {
        voidedConflictCount += 1;
        if (voidedSource.eligible) {
          restorableCount += 1;
        }
      }

      const persistedTransactionId =
        decisionObj.transactionId !== null &&
        voidedTxIdSet.has(decisionObj.transactionId)
          ? null
          : decisionObj.transactionId;

      rowsToInsert.push({
        rowIndex: idx,
        bookedOn: staged.row.booked,
        occurredOn: staged.row.occurred,
        amountMinor: staged.row.amount.minor.toString(10),
        currency: staged.row.amount.currency,
        payee: staged.row.payee,
        title: staged.row.title,
        sourceId: decisionObj.sourceId,
        fingerprint: decisionObj.fingerprint,
        decision: decisionObj.decision,
        errorCode: rowErrorCode,
        transactionId: persistedTransactionId,
      });

      previewRowsWithoutId.push({
        rowIndex: idx,
        gridRowIndex: staged.gridRowIndex,
        decision: decisionObj.decision,
        errorCode: rowErrorCode,
        reason: decisionObj.reason,
        bookedOn: staged.row.booked,
        occurredOn: staged.row.occurred,
        amountMinor: staged.row.amount.minor.toString(10),
        currency: normalizeCurrency(staged.row.amount.currency),
        payee: staged.row.payee,
        title: staged.row.title,
        sourceId: decisionObj.sourceId,
        fingerprint: decisionObj.fingerprint,
        transactionId: decisionObj.transactionId,
        conflictCandidateIds: [...decisionObj.conflictCandidateIds],
        voidedSource,
      });
    }

    // Pre-lock all referenced transaction_ids in strict UUID ASC order before
    // inserting import_rows (whose 034 trigger acquires FOR SHARE in CSV row order).
    const previewReferencedTxIds = [
      ...new Set(
        rowsToInsert
          .map((r) => r.transactionId)
          .filter((id): id is Id => id !== null),
      ),
    ].sort((a, b) => {
      const la = a.toLowerCase();
      const lb = b.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    });
    if (previewReferencedTxIds.length > 0) {
      await tx.client.query(
        `SELECT id
         FROM public.transactions
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = ANY($3::uuid[])
         ORDER BY id ASC
         FOR SHARE`,
        [acc.workspace_id, acc.scope_id, previewReferencedTxIds],
      );
    }

    // Batched unnest() insert (chunks of 1,000 rows) to avoid N+1 per-row inserts
    const rowIdByRowIndex = new Map<number, Id>();
    for (
      let offset = 0;
      offset < rowsToInsert.length;
      offset += IMPORT_ROW_SQL_CHUNK_SIZE
    ) {
      const chunk = rowsToInsert.slice(
        offset,
        offset + IMPORT_ROW_SQL_CHUNK_SIZE,
      );
      const insertedRes = await tx.client.query<{
        id: string;
        row_index: number;
      }>(
        `INSERT INTO public.import_rows (
           workspace_id,
           scope_id,
           owner_user_id,
           visibility,
           batch_id,
           row_index,
           booked_on,
           occurred_on,
           amount_minor,
           currency,
           payee,
           title,
           source_id,
           fingerprint,
           decision,
           error_code,
           transaction_id
         )
         SELECT
           $1::uuid,
           $2::uuid,
           $3::uuid,
           $4::text,
           $5::uuid,
           t.row_index,
           t.booked_on,
           t.occurred_on,
           t.amount_minor,
           t.currency,
           t.payee,
           t.title,
           t.source_id,
           t.fingerprint,
           t.decision,
           t.error_code,
           t.transaction_id
         FROM unnest(
           $6::integer[],
           $7::date[],
           $8::date[],
           $9::bigint[],
           $10::text[],
           $11::text[],
           $12::text[],
           $13::text[],
           $14::text[],
           $15::text[],
           $16::text[],
           $17::uuid[]
         ) AS t(
           row_index,
           booked_on,
           occurred_on,
           amount_minor,
           currency,
           payee,
           title,
           source_id,
           fingerprint,
           decision,
           error_code,
           transaction_id
         )
         RETURNING id, row_index`,
        [
          acc.workspace_id,
          acc.scope_id,
          acc.owner_user_id,
          acc.visibility,
          batchRow.id,
          chunk.map((r) => r.rowIndex),
          chunk.map((r) => r.bookedOn),
          chunk.map((r) => r.occurredOn),
          chunk.map((r) => r.amountMinor),
          chunk.map((r) => r.currency),
          chunk.map((r) => r.payee),
          chunk.map((r) => r.title),
          chunk.map((r) => r.sourceId),
          chunk.map((r) => r.fingerprint),
          chunk.map((r) => r.decision),
          chunk.map((r) => r.errorCode),
          chunk.map((r) => r.transactionId),
        ],
      );
      for (const inserted of insertedRes.rows) {
        rowIdByRowIndex.set(Number(inserted.row_index), inserted.id);
      }
    }

    const previewRows: ImportPreviewRowDto[] = previewRowsWithoutId.map(
      (row) => ({
        rowId: rowIdByRowIndex.get(row.rowIndex)!,
        ...row,
      }),
    );

    const sumsByCurrency: Record<string, string> = {};
    for (const [ccy, sumMinor] of Object.entries(currencySums)) {
      sumsByCurrency[ccy] = sumMinor.toString(10);
    }

    const suggestedStatementPeriod: SuggestedStatementPeriodDto | null =
      input.statementPeriod !== undefined
        ? {
            fromDay: assertIsoDay(input.statementPeriod.fromDay),
            toDay: assertIsoDay(input.statementPeriod.toDay),
            closingMinor:
              input.statementPeriod.closingMinor !== undefined &&
              input.statementPeriod.closingMinor !== null
                ? assertPgBigInt(
                    BigInt(input.statementPeriod.closingMinor),
                    "statementPeriod.closingMinor",
                  ).toString(10)
                : null,
            source: "user_declared",
          }
        : headerSuggestedStatementPeriod;

    return {
      status: "ready",
      batch: mapImportBatchDto(batchRow),
      parserMeta,
      summary: {
        totalRows,
        importCount,
        duplicateCount,
        conflictCount,
        voidedConflictCount,
        restorableCount,
        skipCount,
        errorCount,
        skippedSourceRows: parseResult.skippedRowCount,
        sumsByCurrency,
      },
      rows: previewRows,
      rowErrors,
      opening: openingPreview,
      suggestedStatementPeriod,
    };
  });
}

/**
 * Prepares any required foreign-currency FX quotes strictly OUTSIDE the write
 * transaction and advisory locks before committing an import batch.
 */
async function prepareImportCommitFx(
  runScoped: ScopedRunner,
  batchId: Id,
  input: ImportCommitBodyDto,
  fxOptions: FixOptions = {},
): Promise<PreparedImportCommitFx> {
  const preRead = await runScoped(async (rtx) => {
    const batchRes = await rtx.client.query<{
      id: string;
      account_id: string;
      status: string;
      input_hash: string;
      revision: string;
      is_expired: boolean;
    }>(
      `SELECT
         id,
         account_id,
         status,
         input_hash,
         revision::text AS revision,
         (expires_at <= now()) AS is_expired
       FROM public.import_batches
       WHERE id = $1::uuid
       LIMIT 1`,
      [batchId],
    );
    const batch = batchRes.rows[0];
    if (!batch) {
      throw new NotFoundError("Import batch not found in active scope", {
        code: "NOT_FOUND",
      });
    }

    const wsRes = await rtx.client.query<{
      base_currency: string;
      country: string;
    }>(
      `SELECT base_currency, country
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       LIMIT 1`,
    );
    const ws = wsRes.rows[0];
    if (!ws) {
      throw new NotFoundError("Workspace not found in active scope", {
        code: "NOT_FOUND",
      });
    }

    const accRes = await rtx.client.query<{
      id: string;
      currency: string;
      revision: string;
      archived_at: Date | string | null;
    }>(
      `SELECT id, currency, revision::text AS revision, archived_at
       FROM public.accounts
       WHERE id = $1::uuid
       LIMIT 1`,
      [batch.account_id],
    );
    const acc = accRes.rows[0];
    if (!acc) {
      throw new NotFoundError("Account not found in active scope", {
        code: "NOT_FOUND",
      });
    }

    const accountCurrency = normalizeCurrency(acc.currency);
    const baseCurrency = normalizeCurrency(ws.base_currency);

    const normalizedInputHash = input.inputHash.toLowerCase();
    // Avoid external FX fetches when batch already fails fast-path guards or same currency
    const skipExternalFx =
      accountCurrency === baseCurrency ||
      acc.archived_at !== null ||
      batch.status !== "preview" ||
      batch.is_expired ||
      BigInt(batch.revision) !== BigInt(input.revision) ||
      (input.expectedAccountRevision !== undefined &&
        BigInt(acc.revision) !== BigInt(input.expectedAccountRevision)) ||
      batch.input_hash !== normalizedInputHash;

    if (skipExternalFx) {
      return {
        accountCurrency,
        baseCurrency,
        country: ws.country,
        days: [] as Day[],
      };
    }

    const rowsRes = await rtx.client.query<{
      row_index: number;
      booked_on: string | null;
      decision: string;
    }>(
      `SELECT row_index, booked_on::text AS booked_on, decision
       FROM public.import_rows
       WHERE batch_id = $1::uuid
       ORDER BY row_index ASC`,
      [batchId],
    );

    const errorRowCount = rowsRes.rows.filter(
      (r) => r.decision === "error",
    ).length;
    if (!input.skipErrors && errorRowCount > 0) {
      return {
        accountCurrency,
        baseCurrency,
        country: ws.country,
        days: [] as Day[],
      };
    }

    const skippedIndices = new Set<number>();
    if (input.resolutions) {
      for (const [rawIdx, action] of Object.entries(input.resolutions)) {
        if (action === "skip") {
          skippedIndices.add(Number(rawIdx));
        }
      }
    }
    if (input.restores) {
      // Restored transactions already have frozen FX snapshots on their existing DB row
      for (const item of input.restores) {
        skippedIndices.add(item.rowIndex);
      }
    }

    const days = [
      ...new Set(
        rowsRes.rows
          .filter(
            (r) =>
              r.decision !== "error" &&
              r.booked_on !== null &&
              !skippedIndices.has(r.row_index),
          )
          .map((r) => assertIsoDay(String(r.booked_on).slice(0, 10))),
      ),
    ].sort();

    return {
      accountCurrency,
      baseCurrency,
      country: ws.country,
      days,
    };
  });

  const quotesByDay = new Map<Day, FxQuote>();
  if (preRead.days.length === 0) {
    return {
      accountCurrency: preRead.accountCurrency,
      baseCurrency: preRead.baseCurrency,
      quotesByDay,
    };
  }

  const shortScopedDb: MoneyTx = {
    query: (sql, queryParams) =>
      runScoped((rtx) => rtx.client.query(sql, queryParams as unknown[])),
  };
  const durableGapRecorder: MarketGapRecorder = async (gap) => {
    await runScoped((gtx) => enqueueMarketGap(gtx, gap));
  };

  for (const day of preRead.days) {
    const quote = await fix(
      day,
      preRead.accountCurrency,
      preRead.baseCurrency,
      "ledger",
      {
        country: preRead.country,
        ...fxOptions,
        db: fxOptions.db ?? shortScopedDb,
        gapRecorder: fxOptions.gapRecorder ?? durableGapRecorder,
      },
    );
    quotesByDay.set(day, quote);
  }

  return {
    accountCurrency: preRead.accountCurrency,
    baseCurrency: preRead.baseCurrency,
    quotesByDay,
  };
}

async function commitImportApi(
  tx: Tx,
  batchId: Id,
  input: ImportCommitBodyDto,
  preparedFx?: PreparedImportCommitFx,
): Promise<ImportCommitResponseDto> {
  // Deterministic global lock hierarchy via lockImport():
  // unlocked batch probe -> advisory tresorium:reconcile:<account> -> accounts (FOR UPDATE when opening may change, else FOR SHARE)
  // -> advisory tresorium:transfers:<ws>:<scope> -> import_batches FOR UPDATE -> transactions (UUID ASC) -> transfer_pairs (UUID ASC).
  const writeOpening =
    input.openingAnchor !== undefined || input.acceptOpeningChange === true;
  const locked = await lockImport(tx, batchId, writeOpening);

  const accRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    currency: string;
    opening_state: OpeningState;
    opening_balance_minor: string;
    opening_balance_on: string;
    revision: string;
    archived_at: Date | string | null;
  }>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       currency,
       opening_state,
       opening_balance_minor::text AS opening_balance_minor,
       opening_balance_on::text AS opening_balance_on,
       revision::text AS revision,
       archived_at
     FROM public.accounts
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [locked.scope.workspace_id, locked.scope.scope_id, locked.accountId],
  );
  const acc = accRes.rows[0];
  if (!acc) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (acc.archived_at !== null) {
    throw new ConflictError("Cannot commit import onto an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }
  if (
    input.expectedAccountRevision !== undefined &&
    BigInt(acc.revision) !== BigInt(input.expectedAccountRevision)
  ) {
    throw new ConflictError(
      "Account was modified after import preview; re-preview before committing",
      {
        code: "REVISION_CONFLICT",
        details: {
          expectedAccountRevision: input.expectedAccountRevision,
          currentAccountRevision: acc.revision,
        },
      },
    );
  }

  const batchRes = await tx.client.query<ImportBatchDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       format,
       parser_id,
       input_hash,
       status,
       row_count,
       expires_at,
       committed_at,
       created_at,
       revision::text AS revision,
       (expires_at <= now()) AS is_expired
     FROM public.import_batches
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     LIMIT 1`,
    [locked.scope.workspace_id, locked.scope.scope_id, batchId],
  );
  const batch = batchRes.rows[0];
  if (!batch) {
    throw new NotFoundError("Import batch not found in active scope", {
      code: "NOT_FOUND",
    });
  }

  if (batch.status === "committed") {
    throw new ConflictError("Import batch has already been committed", {
      code: "IMPORT_BATCH_COMMITTED",
    });
  }
  if (batch.status === "reversed" || batch.status === "partially_reversed") {
    throw new ConflictError("Import batch has already been reversed", {
      code: "IMPORT_BATCH_REVERSED",
    });
  }
  if (batch.status === "expired" || batch.is_expired === true) {
    throw new ConflictError("Import preview batch has expired; preview the file again", {
      code: "IMPORT_BATCH_EXPIRED",
    });
  }
  if (batch.status === "failed") {
    throw new ConflictError("Import batch is in failed state", {
      code: "IMPORT_BATCH_FAILED",
    });
  }
  if (batch.status !== "preview") {
    throw new ConflictError("Import batch is not in preview state", {
      code: "IMPORT_BATCH_NOT_EDITABLE",
    });
  }

  if (BigInt(batch.revision) !== BigInt(input.revision)) {
    throw new ConflictError(
      "Import batch revision does not match current version",
      { code: "REVISION_CONFLICT" },
    );
  }

  if (batch.input_hash !== input.inputHash.toLowerCase()) {
    throw new ConflictError(
      "Import batch inputHash does not match the previewed file digest",
      { code: "IMPORT_HASH_MISMATCH" },
    );
  }

  const existingEffectsRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.import_effects
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND batch_id = $3::uuid
     LIMIT 1`,
    [batch.workspace_id, batch.scope_id, batch.id],
  );
  if (existingEffectsRes.rows[0]) {
    throw new ConflictError(
      "Import batch already has recorded effects from standalone restoration; preview a fresh batch to commit",
      { code: "IMPORT_BATCH_NOT_EDITABLE" },
    );
  }

  const rowsRes = await tx.client.query<ImportRowDbRow>(
    `SELECT
       id,
       row_index,
       booked_on::text AS booked_on,
       occurred_on::text AS occurred_on,
       amount_minor::text AS amount_minor,
       currency,
       payee,
       title,
       source_id,
       fingerprint,
       decision,
       error_code,
       transaction_id
     FROM public.import_rows
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND batch_id = $3::uuid
     ORDER BY row_index ASC`,
    [batch.workspace_id, batch.scope_id, batch.id],
  );

  const errorRows: ImportRowDbRow[] = [];
  const validRows: ImportRowDbRow[] = [];
  const originalToValidIdx = new Map<number, number>();

  for (const row of rowsRes.rows) {
    if (row.decision === "error") {
      errorRows.push(row);
    } else {
      originalToValidIdx.set(row.row_index, validRows.length);
      validRows.push(row);
    }
  }

  if (errorRows.length > 0 && !input.skipErrors) {
    throw new ValidationError(
      `Import batch has ${errorRows.length} row error(s); correct the file or pass skipErrors: true`,
      {
        code: "IMPORT_HAS_ROW_ERRORS",
        details: {
          errorCount: errorRows.length,
          errorRowIndices: errorRows.map((r) => r.row_index),
        },
      },
    );
  }

  const restoreRowIndices = new Set<number>(
    (input.restores ?? []).map((r) => r.rowIndex),
  );
  if (input.resolutions && restoreRowIndices.size > 0) {
    for (const rawIdx of Object.keys(input.resolutions)) {
      const originalIdx = Number(rawIdx);
      if (restoreRowIndices.has(originalIdx)) {
        throw new ValidationError(
          `Row ${originalIdx} cannot appear in both resolutions and restores`,
          { code: "CONFLICTING_RESTORE_RESOLUTION" },
        );
      }
    }
  }

  // For mixed restore + reconcile commits, collect the complete set of existing
  // reconcile (source_id / ±3-day window) AND cross-account transfer candidates
  // upfront so restoreSourcesUnderLock acquires FOR UPDATE locks on the ENTIRE
  // union [restoreTargets ∪ reconcileCandidates ∪ transferCandidates] in ONE
  // single global ORDER BY id ASC pass BEFORE restoring or reconciling any row.
  const requestedRestores = input.restores ?? [];
  let mixedCommitExtraLockIds: Id[] = [];
  if (requestedRestores.length > 0) {
    const preLockRemainingRows = validRows.filter(
      (row) => !restoreRowIndices.has(row.row_index),
    );
    const incomingSourceIds: string[] = [];
    const reconcileBookedDays: Day[] = [];
    for (const row of preLockRemainingRows) {
      if (row.source_id !== null && row.source_id.trim().length > 0) {
        incomingSourceIds.push(row.source_id.trim());
      }
      reconcileBookedDays.push(assertIsoDay(String(row.booked_on).slice(0, 10)));
    }
    const transferSeedDays = validRows.map((row) =>
      assertIsoDay(String(row.booked_on).slice(0, 10)),
    );
    mixedCommitExtraLockIds = await collectReconcilePreLockTransactionIds(
      tx,
      {
        workspaceId: batch.workspace_id,
        scopeId: batch.scope_id,
      },
      {
        accountId: batch.account_id,
        incomingSourceIds,
        reconcileBookedDays,
        transferSeedDays,
      },
    );
  }

  // Execute explicitly confirmed voided-source restorations under lockImport BEFORE
  // reconciling remaining rows so any duplicate follower in the same batch sees the
  // reactivated posted row and any unconfirmed voided collision still fails with 409.
  // Share a monotonic TxLockOrderGuard across restore -> reconcile -> detectTransfers
  // so no later READ COMMITTED query can ever invert UUID-ASC lock order.
  const txLockGuard: TxLockOrderGuard = createTxLockOrderGuard();
  const restoredExecutions = await restoreSourcesUnderLock(
    tx,
    locked,
    batch.id,
    validRows,
    requestedRestores,
    {
      ...(mixedCommitExtraLockIds.length > 0
        ? { extraLockTransactionIds: mixedCommitExtraLockIds }
        : {}),
      txLockGuard,
    },
  );
  const restoredByOriginalIndex = new Map(
    restoredExecutions.map((r) => [r.rowIndex, r]),
  );
  const restoredTxIds = restoredExecutions.map((r) => r.transactionId);

  const remainingRows: ImportRowDbRow[] = [];
  const originalToRemainingIdx = new Map<number, number>();
  for (const row of validRows) {
    if (restoredByOriginalIndex.has(row.row_index)) {
      continue;
    }
    originalToRemainingIdx.set(row.row_index, remainingRows.length);
    remainingRows.push(row);
  }

  let mappedResolutions: Record<number, ReconcileConflictResolution> | undefined;
  if (input.resolutions && Object.keys(input.resolutions).length > 0) {
    mappedResolutions = {};
    for (const [rawIdx, action] of Object.entries(input.resolutions)) {
      const originalIdx = Number(rawIdx);
      if (!originalToValidIdx.has(originalIdx)) {
        throw new ValidationError(
          `Resolution rowIndex "${rawIdx}" does not match a valid row in this batch`,
          { code: "INVALID_RESOLUTION_INDEX" },
        );
      }
      const remIdx = originalToRemainingIdx.get(originalIdx);
      if (remIdx !== undefined) {
        mappedResolutions[remIdx] = action;
      }
    }
  }

  const remainingBankRows: BankRow[] = remainingRows.map((row) => ({
    sourceId: row.source_id,
    booked: assertIsoDay(String(row.booked_on).slice(0, 10)),
    occurred: row.occurred_on
      ? assertIsoDay(String(row.occurred_on).slice(0, 10))
      : null,
    amount: {
      minor: assertPgBigInt(BigInt(row.amount_minor), "import_rows.amount_minor"),
      currency: normalizeCurrency(row.currency),
    },
    payee: maskCardSecretsInImportedText(row.payee),
    title: maskCardSecretsInImportedText(row.title),
  }));

  const scopeRules = await loadActiveScopeRules(
    tx,
    batch.workspace_id,
    batch.scope_id,
  );
  const ruleById = new Map(scopeRules.map((rule) => [rule.id, rule]));
  const sourceLabel = (
    batch.parser_id ? `import:${batch.parser_id}` : `import:${batch.format}`
  ).slice(0, 64);

  const reconciled = await reconcileDetailed(
    tx,
    batch.account_id,
    remainingBankRows,
    {
      source: sourceLabel,
      batchId: null,
      confirmationBatchId: batch.id,
      holdInboxReviews: true,
      deferConfirmations: true,
      resolutions: mappedResolutions,
      onConflict: "throw",
      detectTransfers: true,
      txLockGuard,
      ...(restoredTxIds.length > 0
        ? { extraTransferSeedIds: restoredTxIds }
        : {}),
      ...(scopeRules.length > 0
        ? {
            classifyRow: (row, accountId) => {
              const hit = classifyWithOrigin(row, accountId, scopeRules);
              if (!hit) return null;
              const matchedRule = ruleById.get(hit.ruleId);
              const activePack =
                matchedRule?.pack?.state === "active" ? matchedRule.pack : null;
              return {
                categoryId: hit.categoryId,
                ruleId: hit.ruleId,
                packId: activePack?.packId ?? null,
                packVersion: activePack?.packVersion ?? null,
              };
            },
          }
        : {}),
      ...(preparedFx
        ? {
            expectedAccountCurrency: preparedFx.accountCurrency,
            expectedBaseCurrency: preparedFx.baseCurrency,
            ...(preparedFx.quotesByDay.size > 0
              ? { quotesByDay: preparedFx.quotesByDay }
              : {}),
          }
        : {}),
    },
  );

  // Persist final committed row decisions back to public.import_rows atomically
  let skippedCount = 0;
  const reconciledDecisionsWithOriginalIndex = reconciled.decisions.map(
    (decision) => {
      const originalRow = remainingRows[decision.rowIndex]!;
      if (decision.decision === "skip") {
        skippedCount += 1;
      }
      return {
        originalRowId: originalRow.id,
        rowIndex: originalRow.row_index,
        fingerprint: decision.fingerprint,
        sourceId: decision.sourceId,
        decision: decision.decision,
        transactionId: decision.transactionId,
        reason: decision.reason,
        conflictCandidateIds: [...decision.conflictCandidateIds],
      };
    },
  );

  // Pre-lock any unheld referenced transaction_ids in strict UUID ASC order before
  // updating import_rows (whose 034 trigger acquires FOR SHARE in row order).
  const commitRowReferencedTxIds = [
    ...new Set(
      reconciledDecisionsWithOriginalIndex
        .map((item) => item.transactionId)
        .filter((id): id is Id => id !== null),
    ),
  ].sort((a, b) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : 0;
  });
  const unheldCommitRowTxIds = commitRowReferencedTxIds.filter(
    (id) => !hasTxLockMode(txLockGuard, id, "share"),
  );
  for (const id of unheldCommitRowTxIds) {
    if (wouldInvertTxLockOrder(txLockGuard, id, "share")) {
      throw new ConflictError(
        "Concurrent transaction changed commit lock order; retry import commit",
        {
          code: "IMPORT_COMMIT_RETRY_REQUIRED",
          details: { transactionId: id },
        },
      );
    }
  }
  if (unheldCommitRowTxIds.length > 0) {
    await tx.client.query(
      `SELECT id
       FROM public.transactions
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = ANY($3::uuid[])
       ORDER BY id ASC
       FOR SHARE`,
      [batch.workspace_id, batch.scope_id, unheldCommitRowTxIds],
    );
    recordLockedTransactionIds(txLockGuard, unheldCommitRowTxIds, "share");
  }

  // Batched unnest() update (chunks of 1,000 rows) to avoid N+1 updates under advisory locks
  for (
    let offset = 0;
    offset < reconciledDecisionsWithOriginalIndex.length;
    offset += IMPORT_ROW_SQL_CHUNK_SIZE
  ) {
    const chunk = reconciledDecisionsWithOriginalIndex.slice(
      offset,
      offset + IMPORT_ROW_SQL_CHUNK_SIZE,
    );
    await tx.client.query(
      `UPDATE public.import_rows AS ir
       SET decision = u.decision,
           fingerprint = u.fingerprint,
           error_code = u.error_code,
           transaction_id = u.transaction_id,
           revision = ir.revision + 1
       FROM unnest(
         $3::uuid[],
         $4::text[],
         $5::text[],
         $6::text[],
         $7::uuid[]
       ) AS u(id, decision, fingerprint, error_code, transaction_id)
       WHERE ir.workspace_id = $1::uuid
         AND ir.scope_id = $2::uuid
         AND ir.id = u.id`,
      [
        batch.workspace_id,
        batch.scope_id,
        chunk.map((item) => item.originalRowId),
        chunk.map((item) => item.decision),
        chunk.map((item) => item.fingerprint),
        chunk.map((item) => (item.decision === "conflict" ? item.reason : null)),
        chunk.map((item) => item.transactionId),
      ],
    );
  }

  const decisionsWithOriginalIndex = [
    ...reconciledDecisionsWithOriginalIndex,
    ...restoredExecutions.map((r) => ({
      originalRowId: r.rowId,
      rowIndex: r.rowIndex,
      fingerprint: r.fingerprint,
      sourceId: r.sourceId,
      decision: "import" as const,
      transactionId: r.transactionId,
      reason: "USER_RESTORE_VOIDED_SOURCE" as const,
      conflictCandidateIds: [] as Id[],
    })),
  ].sort((a, b) => a.rowIndex - b.rowIndex);

  const updatedBatchRes = await tx.client.query<ImportBatchDbRow>(
    `UPDATE public.import_batches
     SET status = 'committed',
         committed_at = now(),
         revision = revision + 1
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND id = $3::uuid
     RETURNING
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       account_id,
       format,
       parser_id,
       input_hash,
       status,
       row_count,
       expires_at,
       committed_at,
       created_at,
       revision::text AS revision`,
    [batch.workspace_id, batch.scope_id, batch.id],
  );
  const updatedBatch = updatedBatchRes.rows[0]!;

  // Recompute opening balance under commitImportApi locks from actual posted rows
  const currentOpeningState = acc.opening_state;
  const currentOpeningOn = assertIsoDay(
    String(acc.opening_balance_on).slice(0, 10),
  );
  const currentOpeningMinor: bigint | null =
    currentOpeningState === "unknown"
      ? null
      : assertPgBigInt(
          BigInt(acc.opening_balance_minor),
          "opening_balance_minor",
        );

  const postedAfter = await loadPostedAccountMovements(tx, {
    workspaceId: acc.workspace_id,
    scopeId: acc.scope_id,
    accountId: acc.id,
  });

  let earliestPostedDay: Day | null = null;
  for (const m of postedAfter) {
    if (earliestPostedDay === null || m.day < earliestPostedDay) {
      earliestPostedDay = m.day;
    }
  }

  let nextOpeningState: OpeningState;
  let computedOpening: {
    readonly on: Day;
    readonly minor: bigint | null;
    readonly delta: bigint;
  };

  if (input.openingAnchor !== undefined) {
    const anchor = parseOpeningAnchorInput(input.openingAnchor);
    const first: Day =
      earliestPostedDay ??
      (anchor.kind === "unknown" ? currentOpeningOn : anchor.day);
    computedOpening = deriveOpening(anchor, first, postedAfter);
    nextOpeningState = anchor.kind === "unknown" ? "unknown" : "known";
  } else {
    computedOpening = rebaseOpeningBackwards(
      {
        on: currentOpeningOn,
        minor: currentOpeningMinor,
        state: currentOpeningState,
      },
      postedAfter,
    );
    nextOpeningState = currentOpeningState;
  }

  const openingChanged =
    nextOpeningState !== currentOpeningState ||
    computedOpening.on !== currentOpeningOn ||
    computedOpening.minor !== currentOpeningMinor;

  if (input.expectedOpening !== undefined) {
    const expectedOn = assertIsoDay(input.expectedOpening.on);
    const expectedMinor =
      input.expectedOpening.minor === null
        ? null
        : assertPgBigInt(
            BigInt(input.expectedOpening.minor),
            "expectedOpening.minor",
          );
    if (
      input.expectedOpening.state !== nextOpeningState ||
      expectedOn !== computedOpening.on ||
      expectedMinor !== computedOpening.minor
    ) {
      throw new ConflictError(
        "Computed opening balance does not match the previewed opening balance; re-preview before committing",
        {
          code: "OPENING_PREVIEW_MISMATCH",
          details: {
            expectedState: input.expectedOpening.state,
            expectedOn,
            expectedMinor:
              expectedMinor !== null ? expectedMinor.toString(10) : null,
            computedState: nextOpeningState,
            computedOn: computedOpening.on,
            computedMinor:
              computedOpening.minor !== null
                ? computedOpening.minor.toString(10)
                : null,
          },
        },
      );
    }
  }

  if (openingChanged && input.acceptOpeningChange !== true) {
    throw new ValidationError(
      "Opening balance or opening date would change; explicit acceptance (acceptOpeningChange: true) is required",
      {
        code: "OPENING_CHANGE_ACCEPTANCE_REQUIRED",
        details: {
          currentState: currentOpeningState,
          currentOn: currentOpeningOn,
          currentMinor:
            currentOpeningMinor !== null
              ? currentOpeningMinor.toString(10)
              : null,
          proposedState: nextOpeningState,
          proposedOn: computedOpening.on,
          proposedMinor:
            computedOpening.minor !== null
              ? computedOpening.minor.toString(10)
              : null,
        },
      },
    );
  }

  let finalAccountRevision = BigInt(acc.revision).toString(10);
  const wealthDirtyDays: Day[] = [];
  if (openingChanged) {
    const sqlOpeningMinor =
      nextOpeningState === "unknown"
        ? 0n
        : assertPgBigInt(
            computedOpening.minor as bigint,
            "opening_balance_minor",
          );
    const updAccRes = await tx.client.query<{ revision: string }>(
      `UPDATE public.accounts
       SET opening_state = $2::text,
           opening_balance_minor = $3::bigint,
           opening_balance_on = $4::date,
           revision = revision + 1
       WHERE id = $1::uuid
       RETURNING revision::text AS revision`,
      [
        acc.id,
        nextOpeningState,
        sqlOpeningMinor.toString(10),
        computedOpening.on,
      ],
    );
    finalAccountRevision = BigInt(updAccRes.rows[0]!.revision).toString(10);

    let dirtyDay: Day =
      currentOpeningOn <= computedOpening.on
        ? currentOpeningOn
        : computedOpening.on;
    if (earliestPostedDay !== null && earliestPostedDay < dirtyDay) {
      dirtyDay = earliestPostedDay;
    }
    wealthDirtyDays.push(dirtyDay);
  }

  if (restoredExecutions.length > 0) {
    const restoredDays = restoredExecutions.map((r) => r.bookedOn);
    await refreshScopeBudgetsAfterRollback(tx, batch.scope_id, restoredDays);
    wealthDirtyDays.push(...restoredDays);
  }

  const inboxMatches = reconciled.inboxMatches ?? [];
  if (inboxMatches.length > 0) {
    const bankMatchDirtyDays: Day[] = [];
    for (const match of inboxMatches) {
      if (match.oldBookedOn !== match.newBookedOn || match.fxUpdated) {
        bankMatchDirtyDays.push(match.oldBookedOn, match.newBookedOn);
      }
    }
    if (bankMatchDirtyDays.length > 0) {
      await refreshScopeBudgetsAfterRollback(
        tx,
        batch.scope_id,
        bankMatchDirtyDays,
      );
      wealthDirtyDays.push(...bankMatchDirtyDays);
    }
  }

  if (wealthDirtyDays.length > 0) {
    const callerCtx = await resolveCallerCtxFromTx(tx);
    if (callerCtx) {
      const accountScope: Scope = {
        workspace_id: batch.workspace_id,
        scope_id: batch.scope_id,
        owner_user_id: batch.owner_user_id,
        visibility: batch.visibility,
      };
      await recalculateScopeWealthFromDays(
        tx,
        callerCtx,
        accountScope,
        wealthDirtyDays,
      );
    }
  }

  // Remap reconciled effect rowIndex (remainingRows index -> original import_rows.row_index)
  // and persist actual commit effects (including 'restored') + booking confirmations atomically
  const mappedEffects: CommitEffect[] = reconciled.effects.map((effect) => {
    if (effect.rowIndex === null) {
      return effect;
    }
    const originalRow = remainingRows[effect.rowIndex];
    if (!originalRow) {
      throw new Error(
        `Missing staged import_row for reconciled effect rowIndex=${effect.rowIndex}`,
      );
    }
    return {
      ...effect,
      rowIndex: originalRow.row_index,
    };
  });

  if (restoredExecutions.length > 0) {
    const restoredCommitEffects = await buildRestoredCommitEffects(
      tx,
      { workspace_id: batch.workspace_id, scope_id: batch.scope_id },
      batch.id,
      restoredExecutions.map((r) => ({
        rowIndex: r.rowIndex,
        transactionId: r.transactionId,
        beforeSource: r.beforeSource,
        beforeFingerprint: r.beforeFingerprint,
      })),
    );
    mappedEffects.push(...restoredCommitEffects);
  }

  if (openingChanged) {
    const afterAccountRevision = BigInt(finalAccountRevision);
    const afterOpeningMinor =
      nextOpeningState === "unknown"
        ? null
        : assertPgBigInt(
            computedOpening.minor as bigint,
            "opening_balance_minor",
          );
    mappedEffects.push({
      kind: "opening",
      rowIndex: null,
      transactionId: null,
      pairId: null,
      beforeSource: null,
      beforeFingerprint: null,
      beforeOpening: {
        on: currentOpeningOn,
        minor: currentOpeningMinor,
        delta: computedOpening.delta,
      },
      afterRevision: afterAccountRevision,
      digest: await computeOpeningEffectDigest({
        accountId: acc.id,
        openingState: nextOpeningState,
        openingMinor: afterOpeningMinor,
        openingOn: computedOpening.on,
        revision: afterAccountRevision,
      }),
    });
  }

  await recordEffects(tx, batch.id, {
    ...reconciled,
    batchId: batch.id,
    effects: mappedEffects,
  });
  await recordBookingConfirmations(tx, {
    accountId: batch.account_id,
    batchId: batch.id,
    source: sourceLabel,
    result: reconciled,
    ...(restoredTxIds.length > 0
      ? { excludeTransactionIds: restoredTxIds }
      : {}),
  });

  let statementCoverage: StatementCoverageDto | null = null;
  if (
    input.statementPeriod !== undefined &&
    input.statementPeriod.confirmed === true
  ) {
    const covFrom = assertIsoDay(input.statementPeriod.fromDay);
    const covTo = assertIsoDay(input.statementPeriod.toDay);
    if (covFrom > covTo) {
      throw new ValidationError(
        "statementPeriod.fromDay must be on or before statementPeriod.toDay",
        { code: "INVALID_STATEMENT_PERIOD" },
      );
    }
    const covClosingMinor =
      input.statementPeriod.closingMinor !== undefined &&
      input.statementPeriod.closingMinor !== null
        ? assertPgBigInt(
            BigInt(input.statementPeriod.closingMinor),
            "statementPeriod.closingMinor",
          ).toString(10)
        : null;

    const covRes = await tx.client.query<{
      id: string;
      account_id: string;
      batch_id: string;
      from_day: string;
      to_day: string;
      confirmed: boolean;
      closing_minor: string | null;
      created_at: Date | string;
      revision: string;
    }>(
      `INSERT INTO public.statement_coverage (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         account_id,
         batch_id,
         from_day,
         to_day,
         confirmed,
         closing_minor
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::uuid,
         $6::uuid,
         $7::date,
         $8::date,
         true,
         $9::bigint
       )
       RETURNING
         id,
         account_id,
         batch_id,
         from_day::text AS from_day,
         to_day::text AS to_day,
         confirmed,
         closing_minor::text AS closing_minor,
         created_at,
         revision::text AS revision`,
      [
        batch.workspace_id,
        batch.scope_id,
        batch.owner_user_id,
        batch.visibility,
        batch.account_id,
        batch.id,
        covFrom,
        covTo,
        covClosingMinor,
      ],
    );
    const covRow = covRes.rows[0]!;
    statementCoverage = {
      id: covRow.id,
      accountId: covRow.account_id,
      batchId: covRow.batch_id,
      fromDay: assertIsoDay(String(covRow.from_day).slice(0, 10)),
      toDay: assertIsoDay(String(covRow.to_day).slice(0, 10)),
      confirmed: Boolean(covRow.confirmed),
      closingMinor: covRow.closing_minor,
      createdAt: toIsoInstant(covRow.created_at),
      revision: BigInt(covRow.revision).toString(10),
    };
  }

  const transferPairs = await loadTransferPairDtosByIds(
    tx,
    reconciled.transferPairs.map((pair) => pair.id),
  );

  return {
    batch: mapImportBatchDto(updatedBatch),
    postedIds: [...reconciled.postedIds],
    postedCount: reconciled.postedIds.length,
    restoredIds: [...restoredTxIds],
    restoredCount: restoredTxIds.length,
    duplicateIds: [...reconciled.duplicateIds],
    duplicateCount: reconciled.duplicateIds.length,
    skippedCount,
    skippedErrorCount: errorRows.length,
    transferPairs,
    decisions: decisionsWithOriginalIndex.map(
      ({ originalRowId: _ignored, ...dto }) => dto,
    ),
    opening: {
      accountRevision: finalAccountRevision,
      state: nextOpeningState,
      on: computedOpening.on,
      minor:
        computedOpening.minor !== null
          ? computedOpening.minor.toString(10)
          : null,
      delta: computedOpening.delta.toString(10),
      changed: openingChanged,
    },
    statementCoverage,
  };
}

async function listMappingTemplatesApi(
  tx: Tx,
  query: ListMappingTemplatesQueryDto = {},
): Promise<ListMappingTemplatesResponseDto> {
  const scopeIds = await visibleScopes(tx, parseViewParam(query.view, "all"));
  const res = await tx.client.query<MappingTemplateDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       format,
       config,
       created_at,
       revision::text AS revision
     FROM public.mapping_templates
     WHERE scope_id = ANY($1::uuid[])
     ORDER BY lower(btrim(name)) ASC, id ASC`,
    [scopeIds],
  );
  return {
    templates: res.rows.map(mapMappingTemplateDto),
  };
}

async function createMappingTemplateApi(
  tx: Tx,
  ctx: Ctx,
  input: CreateMappingTemplateBodyDto,
): Promise<MappingTemplateDto> {
  const scope = await resolveTargetScope(tx, ctx, input.visibility ?? "shared");

  await tx.client.query(
    `SELECT pg_catalog.pg_advisory_xact_lock(
       pg_catalog.hashtextextended('tresorium:mapping_templates:' || $1::text || ':' || $2::text, 0)
     )`,
    [scope.workspace_id.toLowerCase(), scope.scope_id.toLowerCase()],
  );

  try {
    const res = await tx.client.query<MappingTemplateDbRow>(
      `INSERT INTO public.mapping_templates (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         name,
         format,
         config
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::text,
         $6::text,
         $7::jsonb
       )
       RETURNING
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         name,
         format,
         config,
         created_at,
         revision::text AS revision`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        input.name,
        input.format,
        JSON.stringify(input.config),
      ],
    );
    return mapMappingTemplateDto(res.rows[0]!);
  } catch (err) {
    if (extractPgErrorCode(err) === "23505") {
      throw new ConflictError(
        `A mapping template named "${input.name}" already exists in this scope`,
        { code: "TEMPLATE_ALREADY_EXISTS", cause: err },
      );
    }
    throw err;
  }
}

async function updateMappingTemplateApi(
  tx: Tx,
  templateId: Id,
  input: UpdateMappingTemplateBodyDto,
): Promise<MappingTemplateDto> {
  const existingRes = await tx.client.query<MappingTemplateDbRow>(
    `SELECT
       id,
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       name,
       format,
       config,
       created_at,
       revision::text AS revision
     FROM public.mapping_templates
     WHERE id = $1::uuid
     LIMIT 1
     FOR UPDATE`,
    [templateId],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundError("Mapping template not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (BigInt(existing.revision) !== BigInt(input.revision)) {
    throw new ConflictError(
      "Mapping template revision does not match current version",
      { code: "REVISION_CONFLICT" },
    );
  }

  const nextName = input.name ?? existing.name;
  const nextFormat = input.format ?? existing.format;
  const nextConfig = input.config ?? MappingConfigSchema.parse(existing.config);

  try {
    const res = await tx.client.query<MappingTemplateDbRow>(
      `UPDATE public.mapping_templates
       SET name = $2::text,
           format = $3::text,
           config = $4::jsonb,
           revision = revision + 1
       WHERE id = $1::uuid
       RETURNING
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         name,
         format,
         config,
         created_at,
         revision::text AS revision`,
      [existing.id, nextName, nextFormat, JSON.stringify(nextConfig)],
    );
    return mapMappingTemplateDto(res.rows[0]!);
  } catch (err) {
    if (extractPgErrorCode(err) === "23505") {
      throw new ConflictError(
        `A mapping template named "${nextName}" already exists in this scope`,
        { code: "TEMPLATE_ALREADY_EXISTS", cause: err },
      );
    }
    throw err;
  }
}

async function deleteMappingTemplateApi(
  tx: Tx,
  templateId: Id,
): Promise<void> {
  const res = await tx.client.query<{ id: string }>(
    `DELETE FROM public.mapping_templates
     WHERE id = $1::uuid
     RETURNING id`,
    [templateId],
  );
  if (!res.rows[0]) {
    throw new NotFoundError("Mapping template not found in active scope", {
      code: "NOT_FOUND",
    });
  }
}

export interface RegisterImportRoutesOptions {
  readonly fxOptions?: FixOptions;
  readonly importBatchTtlSeconds?: number;
}

export function registerImportRoutes(
  app: FastifyInstance,
  options: RegisterImportRoutesOptions = {},
): void {
  const batchTtlSeconds = Math.max(
    1,
    Math.trunc(
      options.importBatchTtlSeconds ?? DEFAULT_IMPORT_BATCH_TTL_SECONDS,
    ),
  );
  const fxOptions = options.fxOptions ?? {};

  registerV1Route(app, {
    method: "GET",
    path: "/imports/parsers",
    scope: "read:transactions",
    summary:
      "List registered bank CSV/XLSX parsers and their real-sample verification metadata",
    tags: ["imports"],
    responseSchema: ListImportParsersResponseSchema,
    handler: async (): Promise<{
      statusCode: 200;
      body: ListImportParsersResponseDto;
    }> => ({
      statusCode: 200,
      body: {
        parsers: listRegisteredBankParsers().map(toParserInfoDto),
      },
    }),
  });

  registerV1Route(app, {
    method: "POST",
    path: "/imports/preview",
    scope: "write:transactions",
    idempotent: false,
    bodyLimit: PREVIEW_JSON_BODY_LIMIT_BYTES,
    summary:
      "Parse a bank CSV/XLSX/MT940/CAMT.053/OFX file in memory inside an isolated worker, preview per-row errors, totals, and dedup decisions, or trigger custom column mapping",
    tags: ["imports"],
    bodySchema: ImportPreviewBodySchema,
    responseSchema: ImportPreviewResponseSchema,
    handler: async ({ body, withScope: runScoped }) => {
      const result = await previewImportApi(runScoped, body, batchTtlSeconds);
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/imports/:id/commit",
    scope: "write:transactions",
    summary:
      "Atomically commit a previewed import batch with TTL, revision, inputHash, rule classification, controlled voided-source restoration, transfer detection, and out-of-tx FX preparation",
    tags: ["imports"],
    paramsSchema: ImportBatchIdParamsSchema,
    bodySchema: ImportCommitBodySchema,
    responseSchema: ImportCommitResponseSchema,
    prepare: ({ params, body, withScope: runScoped }) =>
      prepareImportCommitFx(runScoped, params.id, body, fxOptions),
    handler: async ({ params, body, prepared, tx }) => {
      const result = await commitImportApi(tx!, params.id, body, prepared);
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/imports/templates",
    scope: "read:transactions",
    summary: "List reusable custom column mapping templates in visible scopes",
    tags: ["imports", "templates"],
    querySchema: ListMappingTemplatesQuerySchema,
    responseSchema: ListMappingTemplatesResponseSchema,
    handler: async ({ query, withScope: runScoped }) => {
      const result = await runScoped((tx) => listMappingTemplatesApi(tx, query));
      return {
        statusCode: 200,
        body: result,
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/imports/templates",
    scope: "write:transactions",
    summary: "Save a custom column mapping template in a workspace scope",
    tags: ["imports", "templates"],
    bodySchema: CreateMappingTemplateBodySchema,
    responseSchema: MappingTemplateResponseSchema,
    handler: async ({ body, ctx, tx }) => {
      const template = await createMappingTemplateApi(tx!, ctx, body);
      return {
        statusCode: 201,
        body: { template },
      };
    },
  });

  registerV1Route(app, {
    method: "PATCH",
    path: "/imports/templates/:id",
    scope: "write:transactions",
    summary: "Update a custom column mapping template with optimistic revision check",
    tags: ["imports", "templates"],
    paramsSchema: MappingTemplateIdParamsSchema,
    bodySchema: UpdateMappingTemplateBodySchema,
    responseSchema: MappingTemplateResponseSchema,
    handler: async ({ params, body, tx }) => {
      const template = await updateMappingTemplateApi(tx!, params.id, body);
      return {
        statusCode: 200,
        body: { template },
      };
    },
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/imports/templates/:id",
    scope: "write:transactions",
    summary: "Delete a custom column mapping template in the active scope",
    tags: ["imports", "templates"],
    paramsSchema: MappingTemplateIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ params, tx }) => {
      await deleteMappingTemplateApi(tx!, params.id);
      return {
        statusCode: 204,
      };
    },
  });
}
