import crypto from "node:crypto";
import { Readable } from "node:stream";
import {
  API_PREFIX,
  COLOR_MODES,
  type ColorMode,
  type ExportBondIssueTermRefDto,
  type ExportContributionLimitRefDto,
  type ExportDocumentManifestItemDto,
  ExportDocumentManifestItemSchema,
  type ExportInstrumentRefDto,
  type ExportMacroObservationRefDto,
  type ExportManifestDto,
  type ExportManifestFileDto,
  ExportManifestSchema,
  type ExportNonRedistributableSeriesDto,
  type ExportPermittedFxQuoteRefDto,
  type ExportPermittedQuoteRefDto,
  ExportQuerySchema,
  type ExportUiPreferencesDto,
  type ExportWealthManifestV1Dto,
  type ExportWealthRecoveryInstructionsDto,
  LAYOUT_VARIANTS,
  type LayoutVariant,
  LOCALE_IDS,
  type LocaleId,
  ONBOARDING_PRESETS,
  type OnboardingPreset,
  THEME_IDS,
  type ThemeId,
  type WealthDayDto,
  validateInput,
  validateOutput,
  z,
} from "@tresorium/contracts";
import {
  aggregateWealthDaysAcrossScopes,
  assertIsoDay,
  assertPgBigInt,
  assertValidRatio,
  type Ctx,
  type DailyWealthPoint,
  type Day,
  ForbiddenError,
  type Id,
  type InstrumentKind,
  isModuleKey,
  isRole,
  isUuid,
  type MacroObservationKind,
  type ModuleKey,
  normalizeCurrency,
  type Observation,
  type PersonalLoanKind,
  type PreciousMetalCode,
  type QuoteBasis,
  reconstructDailyNetWorth,
  type SupportedCurrency,
  UnauthorizedError,
  ValidationError,
  type View,
  type WealthAccountInput,
  type WealthBrokerTradeInput,
  type WealthFxQuoteInput,
  type WealthInstrumentInput,
  type WealthLoanInput,
  type WealthManualCryptoInput,
  type WealthMarketQuoteInput,
  type WealthMetalLotInput,
  type WealthObservedWalletInput,
  type WealthPersonalClaimInput,
  type WealthPropertyInput,
  type WealthRentalDepositInput,
  type WealthTransactionInput,
} from "@tresorium/core";
import { registerPlCountryPack } from "@tresorium/country-packs/pl";
import {
  createDrizzleDb,
  getDefaultScopePool,
  type ScopeClient,
  type ScopeDb,
  type Tx,
} from "@tresorium/db";
import { configure as configureZipJs, ZipWriter } from "@zip.js/zip.js";
import { stringify as stringifyCsvSync } from "csv-stringify/sync";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { authorize } from "./access.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import {
  buildBondsByDaySeries,
  buildClosedDaysByInstrument,
  inferMarketQuoteUnit,
  type ScopeLedgerSnapshot,
} from "./backfill.js";
import {
  type BootstrapDb,
  resolveLiveAllowanceGuardianFingerprintViaBootstrap,
  resolveMembershipWithEpoch,
} from "./bootstrap.js";
import {
  type DocumentDbRow,
  type DocumentStorageBackend,
  resolveDocumentStorageBackend,
  unwrapDocumentFileKey,
  verifyAndPrepareDocumentDecryption,
} from "./documents/store.js";
import {
  canonicalJsonStringify,
  registerV1CustomRouteMetadata,
} from "./routes.js";
import type { KekKeyring } from "./vault.js";
import {
  DEFAULT_VIEW,
  parseViewParam,
  rejectForeignScopeOverride,
  visibleScopes,
} from "./visibility.js";

configureZipJs({ useWebWorkers: false });

export const EXPORT_FORMAT = "tresorium-export-v1" as const;
export const EXPORT_SCHEMA_VERSION = "1.0.0" as const;
export const EXPORT_DOCUMENTS_NOTE =
  "M2-12 decrypted document export active (no visible ready documents in export scope)" as const;
export const EXPORT_DOCUMENTS_INCLUDED_NOTE =
  "M2-12 decrypted visible documents included (verified AES-256-GCM)" as const;

const DEFAULT_BATCH_SIZE = 500;
const MAX_BATCH_SIZE = 2000;
const SAFE_ENTRY_NAME_RE =
  /^(?:[a-z0-9_]+\.(?:csv|json)|documents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:webp|pdf))$/;
const SAFE_SQL_IDENTIFIER_RE = /^[a-z][a-z0-9_]*$/;
const STRICT_INTEGER_VALUE_RE = /^-?\d+$/;
const CSV_FORMULA_TRIGGER_RE = /^(?:[\t\r]|[\s\u0000-\u0020\u00A0\uFEFF]*[=+\-@])/;
const FORBIDDEN_SECRET_COLUMN_RE =
  /(?:password|passwd|secret|token_hash|password_hash|totp|backup_code|recovery_code|wrapped_dek|wrap_nonce|wrap_tag|private_key|kek_version|dek_version|api_key|^token$)/i;

export type ExportColumnKind =
  | "uuid"
  | "text"
  | "integer"
  | "bigint"
  | "date"
  | "timestamp"
  | "boolean"
  | "json"
  | "intArray"
  | "textArray";

export interface ExportColumnDef {
  readonly name: string;
  readonly kind: ExportColumnKind;
  /**
   * When true on a nullable `document_id` FK column, projects `NULL` during
   * export whenever the referenced document is soft-deleted or not `ready`,
   * preserving the parent row without emitting a dangling document reference.
   */
  readonly nullIfDocumentNotReady?: boolean;
}

export interface ExportTableDef {
  readonly tableName: string;
  readonly columns: readonly ExportColumnDef[];
  /**
   * When true, only rows whose `(workspace_id, scope_id, document_id)` points
   * to an active (`status = 'ready' AND deleted_at IS NULL`) row in
   * `public.documents` are exported, preventing deleted-document child records
   * (e.g. cancelled warranty alerts or dangling items/links) from leaking.
   */
  readonly requireReadyDocument?: boolean;
  /** Optional SQL predicate (`AND ...`) appended to the scoped export SELECT. */
  readonly extraWhereSql?: string;
}

export const EXPORTABLE_TABLES: readonly ExportTableDef[] = Object.freeze([
  {
    tableName: "accounts",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "kind", kind: "text" },
      { name: "currency", kind: "text" },
      { name: "parent_account_id", kind: "uuid" },
      { name: "opening_state", kind: "text" },
      { name: "opening_balance_minor", kind: "bigint" },
      { name: "opening_balance_on", kind: "date" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "categories",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "kind", kind: "text" },
      { name: "parent_category_id", kind: "uuid" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "transactions",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "account_id", kind: "uuid" },
      { name: "booked_on", kind: "date" },
      { name: "occurred_on", kind: "date" },
      { name: "amount_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "base_amount_minor", kind: "bigint" },
      { name: "base_currency", kind: "text" },
      { name: "fx_snapshot_id", kind: "uuid" },
      { name: "payee", kind: "text" },
      { name: "title", kind: "text" },
      { name: "category_id", kind: "uuid" },
      { name: "payment_method_id", kind: "uuid" },
      { name: "source", kind: "text" },
      { name: "source_id", kind: "text" },
      { name: "fingerprint", kind: "text" },
      { name: "status", kind: "text" },
      { name: "voided_at", kind: "timestamp" },
      { name: "tax_deductible_pct_bps", kind: "integer" },
      { name: "cost_center", kind: "text" },
      { name: "posting_kind", kind: "text" },
      { name: "adjustment_reason", kind: "text" },
      { name: "owner_transfer", kind: "boolean" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "splits",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "transaction_id", kind: "uuid" },
      { name: "position", kind: "integer" },
      { name: "category_id", kind: "uuid" },
      { name: "amount_minor", kind: "bigint" },
      { name: "base_amount_minor", kind: "bigint" },
      { name: "note", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "transfer_pairs",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "left_transaction_id", kind: "uuid" },
      { name: "right_transaction_id", kind: "uuid" },
      { name: "status", kind: "text" },
      { name: "fee_minor", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "tags",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "color", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "transaction_tags",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "transaction_id", kind: "uuid" },
      { name: "tag_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "rules",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "priority", kind: "integer" },
      { name: "name", kind: "text" },
      { name: "filters", kind: "json" },
      { name: "category_id", kind: "uuid" },
      { name: "enabled", kind: "boolean" },
      { name: "source_fingerprint", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "rule_pack_entries",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "pack_id", kind: "text" },
      { name: "pack_version", kind: "text" },
      { name: "rule_key", kind: "text" },
      { name: "rule_id", kind: "uuid" },
      { name: "installed_revision", kind: "bigint" },
      { name: "category_key", kind: "text" },
      { name: "state", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "category_origins",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "transaction_id", kind: "uuid" },
      { name: "rule_id", kind: "uuid" },
      { name: "pack_id", kind: "text" },
      { name: "pack_version", kind: "text" },
      { name: "assigned_revision", kind: "bigint" },
      { name: "previous_category_id", kind: "uuid" },
      { name: "category_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "import_batches",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "account_id", kind: "uuid" },
      { name: "format", kind: "text" },
      { name: "parser_id", kind: "text" },
      { name: "input_hash", kind: "text" },
      { name: "status", kind: "text" },
      { name: "row_count", kind: "integer" },
      { name: "expires_at", kind: "timestamp" },
      { name: "committed_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "import_rows",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "batch_id", kind: "uuid" },
      { name: "row_index", kind: "integer" },
      { name: "booked_on", kind: "date" },
      { name: "occurred_on", kind: "date" },
      { name: "amount_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "payee", kind: "text" },
      { name: "title", kind: "text" },
      { name: "source_id", kind: "text" },
      { name: "fingerprint", kind: "text" },
      { name: "decision", kind: "text" },
      { name: "error_code", kind: "text" },
      { name: "transaction_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "import_effects",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "batch_id", kind: "uuid" },
      { name: "row_id", kind: "uuid" },
      { name: "kind", kind: "text" },
      { name: "transaction_id", kind: "uuid" },
      { name: "pair_id", kind: "uuid" },
      { name: "account_id", kind: "uuid" },
      { name: "before_source_id", kind: "text" },
      { name: "before_fingerprint", kind: "text" },
      { name: "before_opening_minor", kind: "bigint" },
      { name: "before_opening_on", kind: "date" },
      { name: "before_opening_state", kind: "text" },
      { name: "after_revision", kind: "bigint" },
      { name: "after_digest", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "inbox_aliases",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "alias", kind: "text" },
      { name: "account_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "inbox_events",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "alias_id", kind: "uuid" },
      { name: "source", kind: "text" },
      { name: "external_event_id", kind: "text" },
      { name: "ingestion_digest", kind: "text" },
      { name: "amount_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "occurred_at", kind: "timestamp" },
      { name: "merchant", kind: "text" },
      { name: "state", kind: "text" },
      { name: "booking_ref", kind: "uuid" },
      { name: "expires_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "inbox_bookings",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "transaction_id", kind: "uuid" },
      { name: "event_id", kind: "uuid" },
      { name: "booking_ref", kind: "uuid" },
      { name: "reconciliation_state", kind: "text" },
      { name: "settled_on", kind: "date" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "booking_confirmations",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "transaction_id", kind: "uuid" },
      { name: "batch_id", kind: "uuid" },
      { name: "booking_id", kind: "uuid" },
      { name: "state", kind: "text" },
      { name: "account_id", kind: "uuid" },
      { name: "source", kind: "text" },
      { name: "source_ref", kind: "text" },
      { name: "row_ref", kind: "text" },
      { name: "bank_row_version", kind: "integer" },
      { name: "bank_row_payload", kind: "json" },
      { name: "resolves_confirmation_id", kind: "uuid" },
      { name: "confirmed_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "booking_review_dismissals",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "confirmation_id", kind: "uuid" },
      { name: "transaction_id", kind: "uuid" },
      { name: "reason", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "import_reversals",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "batch_id", kind: "uuid" },
      { name: "actor_id", kind: "uuid" },
      { name: "mode", kind: "text" },
      { name: "digest", kind: "text" },
      { name: "reversed_count", kind: "integer" },
      { name: "blocked_count", kind: "integer" },
      { name: "reason_counts", kind: "json" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "reversal_effects",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "reversal_id", kind: "uuid" },
      { name: "effect_id", kind: "uuid" },
      { name: "void_revision", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "statement_coverage",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "account_id", kind: "uuid" },
      { name: "batch_id", kind: "uuid" },
      { name: "from_day", kind: "date" },
      { name: "to_day", kind: "date" },
      { name: "confirmed", kind: "boolean" },
      { name: "closing_minor", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "mapping_templates",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "format", kind: "text" },
      { name: "config", kind: "json" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "fx_snapshots",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "source", kind: "text" },
      { name: "table_number", kind: "text" },
      { name: "effective_day", kind: "date" },
      { name: "requested_day", kind: "date" },
      { name: "mode", kind: "text" },
      { name: "basis", kind: "text" },
      { name: "from_currency", kind: "text" },
      { name: "to_currency", kind: "text" },
      { name: "rate_n", kind: "bigint" },
      { name: "rate_d", kind: "bigint" },
      { name: "source_minor", kind: "bigint" },
      { name: "base_minor", kind: "bigint" },
      { name: "quoted_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "budgets",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "period_kind", kind: "text" },
      { name: "limit_minor", kind: "bigint" },
      { name: "rollover", kind: "boolean" },
      { name: "starts_on", kind: "date" },
      { name: "ends_on", kind: "date" },
      { name: "thresholds", kind: "intArray" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "budget_categories",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "budget_id", kind: "uuid" },
      { name: "category_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "budget_alerts",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "budget_id", kind: "uuid" },
      { name: "period_key", kind: "text" },
      { name: "threshold", kind: "integer" },
      { name: "spent_minor", kind: "bigint" },
      { name: "effective_limit_minor", kind: "bigint" },
      { name: "triggered_at", kind: "timestamp" },
      { name: "acknowledged_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "payment_methods",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "account_id", kind: "uuid" },
      { name: "holder_user_id", kind: "uuid" },
      { name: "label", kind: "text" },
      { name: "kind", kind: "text" },
      { name: "last4", kind: "text" },
      { name: "expiry_month", kind: "text" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "subscriptions",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "payment_method_id", kind: "uuid" },
      { name: "payee", kind: "text" },
      { name: "label", kind: "text" },
      { name: "amount_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "cadence", kind: "text" },
      { name: "anchor_day", kind: "integer" },
      { name: "anchor_month", kind: "integer" },
      { name: "next_due_on", kind: "date" },
      { name: "status", kind: "text" },
      { name: "source", kind: "text" },
      { name: "notes", kind: "text" },
      { name: "cancelled_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "subscription_alerts",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "subscription_id", kind: "uuid" },
      { name: "payment_method_id", kind: "uuid" },
      { name: "alert_kind", kind: "text" },
      { name: "target_date", kind: "date" },
      { name: "window_days", kind: "integer" },
      { name: "status", kind: "text" },
      { name: "triggered_at", kind: "timestamp" },
      { name: "cancelled_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "scheduled_flows",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "account_id", kind: "uuid" },
      { name: "asset_id", kind: "uuid" },
      { name: "label", kind: "text" },
      { name: "kind", kind: "text" },
      { name: "amount_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "cadence", kind: "text" },
      { name: "anchor_day", kind: "integer" },
      { name: "start_on", kind: "date" },
      { name: "end_on", kind: "date" },
      { name: "status", kind: "text" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "flow_occurrences",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "occurrence_key", kind: "text" },
      { name: "due_on", kind: "date" },
      { name: "amount_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "state", kind: "text" },
      { name: "scheduled_flow_id", kind: "uuid" },
      { name: "subscription_id", kind: "uuid" },
      { name: "loan_id", kind: "uuid" },
      { name: "oki_statement_id", kind: "uuid" },
      { name: "oki_tax_year", kind: "integer" },
      { name: "contract_payment_id", kind: "uuid" },
      { name: "rent_due_id", kind: "uuid" },
      { name: "business_reserve_id", kind: "uuid" },
      { name: "transaction_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "goals",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "target_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "target_on", kind: "date" },
      { name: "funding_mode", kind: "text" },
      { name: "dedicated_account_id", kind: "uuid" },
      { name: "notes", kind: "text" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "allocations",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "goal_id", kind: "uuid" },
      { name: "account_id", kind: "uuid" },
      { name: "amount_minor", kind: "bigint" },
      { name: "allocated_on", kind: "date" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "document_transaction_links",
    requireReadyDocument: true,
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "document_id", kind: "uuid" },
      { name: "transaction_id", kind: "uuid" },
      { name: "allocated_minor", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "receipt_items",
    requireReadyDocument: true,
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "document_id", kind: "uuid" },
      { name: "line_no", kind: "integer" },
      { name: "label", kind: "text" },
      { name: "quantity_milli", kind: "integer" },
      { name: "gross_minor", kind: "bigint" },
      { name: "discount_minor", kind: "bigint" },
      { name: "amount_minor", kind: "bigint" },
      { name: "category_id", kind: "uuid" },
      { name: "asset_id", kind: "uuid" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "document_warranty_alerts",
    requireReadyDocument: true,
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "document_id", kind: "uuid" },
      { name: "asset_id", kind: "uuid" },
      { name: "warranty_kind", kind: "text" },
      { name: "due_on", kind: "date" },
      { name: "window_days", kind: "integer" },
      { name: "status", kind: "text" },
      { name: "notified_at", kind: "timestamp" },
      { name: "cancelled_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "portfolios",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "tax_wrapper", kind: "text" },
      { name: "asset_class", kind: "text" },
      { name: "currency", kind: "text" },
      { name: "broker_name", kind: "text" },
      { name: "settlement_account_id", kind: "uuid" },
      { name: "notes", kind: "text" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "trades",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "instrument_id", kind: "uuid" },
      { name: "kind", kind: "text" },
      { name: "occurred_at", kind: "timestamp" },
      { name: "sequence", kind: "integer" },
      { name: "tax_day", kind: "date" },
      { name: "qty_atoms", kind: "bigint" },
      { name: "qty_scale", kind: "integer" },
      { name: "gross_minor", kind: "bigint" },
      { name: "gross_currency", kind: "text" },
      { name: "fee_minor", kind: "bigint" },
      { name: "fee_currency", kind: "text" },
      { name: "split_n", kind: "bigint" },
      { name: "split_d", kind: "bigint" },
      { name: "external_id", kind: "text" },
      { name: "settlement_account_id", kind: "uuid" },
      { name: "linked_transaction_id", kind: "uuid" },
      { name: "cash_posted", kind: "boolean" },
      { name: "status", kind: "text" },
      { name: "version", kind: "integer" },
      { name: "supersedes_trade_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "contributions",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "year", kind: "integer" },
      { name: "kind", kind: "text" },
      { name: "employment_profile", kind: "text" },
      { name: "party", kind: "text" },
      { name: "paid_minor", kind: "bigint" },
      { name: "payroll_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "occurred_on", kind: "date" },
      { name: "source", kind: "text" },
      { name: "version", kind: "integer" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "lot_runs",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "generation", kind: "integer" },
      { name: "is_current", kind: "boolean" },
      { name: "reason", kind: "text" },
      { name: "trigger_trade_id", kind: "uuid" },
      { name: "calc_version", kind: "text" },
      { name: "fx_pending_count", kind: "integer" },
      { name: "event_count", kind: "integer" },
      { name: "lot_count", kind: "integer" },
      { name: "match_count", kind: "integer" },
      { name: "superseded_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "lots",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "run_id", kind: "uuid" },
      { name: "recalc_generation", kind: "integer" },
      { name: "is_current", kind: "boolean" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "instrument_id", kind: "uuid" },
      { name: "buy_trade_id", kind: "uuid" },
      { name: "lot_index", kind: "integer" },
      { name: "acquired_at", kind: "timestamp" },
      { name: "acquired_sequence", kind: "integer" },
      { name: "tax_day", kind: "date" },
      { name: "original_qty_atoms", kind: "bigint" },
      { name: "basis_qty_atoms", kind: "bigint" },
      { name: "remaining_qty_atoms", kind: "bigint" },
      { name: "qty_scale", kind: "integer" },
      { name: "buy_gross_pln", kind: "bigint" },
      { name: "buy_fee_pln", kind: "bigint" },
      { name: "cost_basis_pln", kind: "bigint" },
      { name: "basis_cost_pln", kind: "bigint" },
      { name: "remaining_cost_basis_pln", kind: "bigint" },
      { name: "gross_fx_table_number", kind: "text" },
      { name: "gross_fx_effective_day", kind: "date" },
      { name: "gross_fx_rate_n", kind: "bigint" },
      { name: "gross_fx_rate_d", kind: "bigint" },
      { name: "fee_fx_table_number", kind: "text" },
      { name: "fee_fx_effective_day", kind: "date" },
      { name: "fee_fx_rate_n", kind: "bigint" },
      { name: "fee_fx_rate_d", kind: "bigint" },
      { name: "calc_version", kind: "text" },
      { name: "fx_pending", kind: "boolean" },
      { name: "superseded_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "lot_matches",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "run_id", kind: "uuid" },
      { name: "recalc_generation", kind: "integer" },
      { name: "is_current", kind: "boolean" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "instrument_id", kind: "uuid" },
      { name: "lot_id", kind: "uuid" },
      { name: "buy_trade_id", kind: "uuid" },
      { name: "sell_trade_id", kind: "uuid" },
      { name: "match_kind", kind: "text" },
      { name: "match_index", kind: "integer" },
      { name: "acquired_at", kind: "timestamp" },
      { name: "acquired_tax_day", kind: "date" },
      { name: "disposed_at", kind: "timestamp" },
      { name: "disposed_tax_day", kind: "date" },
      { name: "matched_qty_atoms", kind: "bigint" },
      { name: "qty_scale", kind: "integer" },
      { name: "fractional_num", kind: "bigint" },
      { name: "fractional_den", kind: "bigint" },
      { name: "cost_basis_pln", kind: "bigint" },
      { name: "gross_proceeds_pln", kind: "bigint" },
      { name: "sell_fee_pln", kind: "bigint" },
      { name: "net_proceeds_pln", kind: "bigint" },
      { name: "realized_gain_pln", kind: "bigint" },
      { name: "gross_fx_table_number", kind: "text" },
      { name: "gross_fx_effective_day", kind: "date" },
      { name: "gross_fx_rate_n", kind: "bigint" },
      { name: "gross_fx_rate_d", kind: "bigint" },
      { name: "fee_fx_table_number", kind: "text" },
      { name: "fee_fx_effective_day", kind: "date" },
      { name: "fee_fx_rate_n", kind: "bigint" },
      { name: "fee_fx_rate_d", kind: "bigint" },
      { name: "calc_version", kind: "text" },
      { name: "fx_pending", kind: "boolean" },
      { name: "superseded_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "dividends",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "instrument_id", kind: "uuid" },
      { name: "country", kind: "text" },
      { name: "ex_day", kind: "date" },
      { name: "pay_day", kind: "date" },
      { name: "withholding_tax_day", kind: "date" },
      { name: "fee_tax_day", kind: "date" },
      { name: "gross_minor", kind: "bigint" },
      { name: "gross_currency", kind: "text" },
      { name: "withheld_minor", kind: "bigint" },
      { name: "withheld_currency", kind: "text" },
      { name: "fee_minor", kind: "bigint" },
      { name: "fee_currency", kind: "text" },
      { name: "net_minor", kind: "bigint" },
      { name: "net_currency", kind: "text" },
      { name: "gross_pln", kind: "bigint" },
      { name: "withheld_pln", kind: "bigint" },
      { name: "fee_pln", kind: "bigint" },
      { name: "net_pln", kind: "bigint" },
      { name: "gross_fx_source", kind: "text" },
      { name: "gross_fx_table_number", kind: "text" },
      { name: "gross_fx_effective_day", kind: "date" },
      { name: "gross_fx_rate_n", kind: "bigint" },
      { name: "gross_fx_rate_d", kind: "bigint" },
      { name: "withheld_fx_source", kind: "text" },
      { name: "withheld_fx_table_number", kind: "text" },
      { name: "withheld_fx_effective_day", kind: "date" },
      { name: "withheld_fx_rate_n", kind: "bigint" },
      { name: "withheld_fx_rate_d", kind: "bigint" },
      { name: "fee_fx_source", kind: "text" },
      { name: "fee_fx_table_number", kind: "text" },
      { name: "fee_fx_effective_day", kind: "date" },
      { name: "fee_fx_rate_n", kind: "bigint" },
      { name: "fee_fx_rate_d", kind: "bigint" },
      { name: "calc_version", kind: "text" },
      { name: "fx_pending", kind: "boolean" },
      { name: "reinvest_trade_id", kind: "uuid" },
      { name: "external_id", kind: "text" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "byok_market_quotes",
    extraWhereSql: ` AND (
            LOWER(t.source) = ANY(ARRAY[
              'manual', 'manual_csv', 'user_csv', 'csv', 'identity',
              'nbp_gold', 'nbp_gold_fixing', 'nbp_table_a',
              'ecb_exr', 'ecb_fallback', 'gus_cpi'
            ])
            OR LOWER(t.source) LIKE 'nbp:%'
            OR LOWER(t.source) LIKE 'ecb:%'
            OR LOWER(t.source) LIKE 'gus:%'
            OR LOWER(t.source) LIKE 'manual:%'
            OR LOWER(t.source) LIKE 'csv:%'
          )`,
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "byok_key_fingerprint", kind: "text" },
      { name: "source", kind: "text" },
      { name: "table_number", kind: "text" },
      { name: "license_tier", kind: "text" },
      { name: "instrument", kind: "text" },
      { name: "mic", kind: "text" },
      { name: "currency", kind: "text" },
      { name: "basis", kind: "text" },
      { name: "interval", kind: "text" },
      { name: "effective_day", kind: "date" },
      { name: "quoted_at", kind: "timestamp" },
      { name: "value_n", kind: "bigint" },
      { name: "value_d", kind: "bigint" },
      { name: "quote_revision", kind: "integer" },
      { name: "is_current", kind: "boolean" },
      { name: "delayed_seconds", kind: "integer" },
      { name: "fetched_at", kind: "timestamp" },
      { name: "superseded_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "crypto_addresses",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "chain", kind: "text" },
      { name: "address", kind: "text" },
      { name: "canonical_address", kind: "text" },
      { name: "label", kind: "text" },
      { name: "coingecko_id", kind: "text" },
      { name: "native_symbol", kind: "text" },
      { name: "disclosure_acknowledged_at", kind: "timestamp" },
      { name: "latest_atoms", kind: "bigint" },
      { name: "latest_scale", kind: "integer" },
      { name: "latest_observed_at", kind: "timestamp" },
      { name: "latest_provider", kind: "text" },
      { name: "reconciliation_status", kind: "text" },
      { name: "reconciliation_choice", kind: "text" },
      { name: "reconciled_at", kind: "timestamp" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "crypto_balance_observations",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "address_id", kind: "uuid" },
      { name: "chain", kind: "text" },
      { name: "coingecko_id", kind: "text" },
      { name: "observed_at", kind: "timestamp" },
      { name: "atoms", kind: "bigint" },
      { name: "scale", kind: "integer" },
      { name: "provider", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "crypto_manual_positions",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "source", kind: "text" },
      { name: "trade_kind", kind: "text" },
      { name: "chain", kind: "text" },
      { name: "coingecko_id", kind: "text" },
      { name: "symbol", kind: "text" },
      { name: "atoms", kind: "bigint" },
      { name: "scale", kind: "integer" },
      { name: "cost_basis_minor", kind: "bigint" },
      { name: "cost_basis_currency", kind: "text" },
      { name: "fee_minor", kind: "bigint" },
      { name: "fee_currency", kind: "text" },
      { name: "acquired_at", kind: "timestamp" },
      { name: "tax_day", kind: "date" },
      { name: "external_id", kind: "text" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "crypto_reconciliations",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "chain", kind: "text" },
      { name: "coingecko_id", kind: "text" },
      { name: "choice", kind: "text" },
      { name: "manual_atoms", kind: "bigint" },
      { name: "observed_atoms", kind: "bigint" },
      { name: "delta_atoms", kind: "bigint" },
      { name: "scale", kind: "integer" },
      { name: "reconciled_at", kind: "timestamp" },
      { name: "note", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "metal_lots",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "metal_code", kind: "text" },
      { name: "name", kind: "text" },
      { name: "form", kind: "text" },
      { name: "units", kind: "integer" },
      { name: "gross_grams_n", kind: "bigint" },
      { name: "gross_grams_d", kind: "bigint" },
      { name: "purity_per_mille_n", kind: "bigint" },
      { name: "purity_per_mille_d", kind: "bigint" },
      { name: "acquired_on", kind: "date" },
      { name: "cost_minor", kind: "bigint" },
      { name: "cost_currency", kind: "text" },
      { name: "spread_bps", kind: "bigint" },
      { name: "notes", kind: "text" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "properties",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "asset_kind", kind: "text" },
      { name: "name", kind: "text" },
      { name: "currency", kind: "text" },
      { name: "acquired_on", kind: "date" },
      { name: "acquisition_cost_minor", kind: "bigint" },
      { name: "disposed_on", kind: "date" },
      { name: "disposal_proceeds_minor", kind: "bigint" },
      { name: "notes", kind: "text" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "appraisals",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "property_id", kind: "uuid" },
      { name: "valued_on", kind: "date" },
      { name: "value_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "method", kind: "text" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "loans",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "property_id", kind: "uuid" },
      { name: "name", kind: "text" },
      { name: "lender", kind: "text" },
      { name: "loan_kind", kind: "text" },
      { name: "currency", kind: "text" },
      { name: "principal_minor", kind: "bigint" },
      { name: "current_balance_minor", kind: "bigint" },
      { name: "annual_rate_bps", kind: "integer" },
      { name: "term_months", kind: "integer" },
      { name: "remaining_months", kind: "integer" },
      { name: "prepayment_mode", kind: "text" },
      { name: "scheduled_payment_minor", kind: "bigint" },
      { name: "started_on", kind: "date" },
      { name: "notes", kind: "text" },
      { name: "closed_at", kind: "timestamp" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "installments",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "loan_id", kind: "uuid" },
      { name: "paid_on", kind: "date" },
      { name: "opening_balance_minor", kind: "bigint" },
      { name: "principal_minor", kind: "bigint" },
      { name: "interest_minor", kind: "bigint" },
      { name: "extra_minor", kind: "bigint" },
      { name: "total_minor", kind: "bigint" },
      { name: "outstanding_minor", kind: "bigint" },
      { name: "annual_rate_bps", kind: "integer" },
      { name: "linked_transaction_id", kind: "uuid" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "valuation_runs",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "generation", kind: "bigint" },
      { name: "state", kind: "text" },
      { name: "base_currency", kind: "text" },
      { name: "from_day", kind: "date" },
      { name: "to_day", kind: "date" },
      { name: "earliest_dirty_day", kind: "date" },
      { name: "source_revision", kind: "text" },
      { name: "membership_epoch", kind: "bigint" },
      { name: "missing_count", kind: "integer" },
      { name: "missing_summary", kind: "json" },
      { name: "is_active", kind: "boolean" },
      { name: "published_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "wealth_days",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "run_id", kind: "uuid" },
      { name: "generation", kind: "bigint" },
      { name: "day", kind: "date" },
      { name: "base_currency", kind: "text" },
      { name: "cash_minor", kind: "bigint" },
      { name: "broker_minor", kind: "bigint" },
      { name: "wallet_minor", kind: "bigint" },
      { name: "manual_crypto_minor", kind: "bigint" },
      { name: "metals_minor", kind: "bigint" },
      { name: "property_minor", kind: "bigint" },
      { name: "bonds_minor", kind: "bigint" },
      { name: "receivables_minor", kind: "bigint" },
      { name: "loans_minor", kind: "bigint" },
      { name: "payables_minor", kind: "bigint" },
      { name: "assets_minor", kind: "bigint" },
      { name: "liabilities_minor", kind: "bigint" },
      { name: "total_minor", kind: "bigint" },
      { name: "is_complete", kind: "boolean" },
      { name: "missing", kind: "json" },
      { name: "source_revision", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "bond_positions",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "series", kind: "text" },
      { name: "units", kind: "integer" },
      { name: "bought_on", kind: "date" },
      { name: "redeemed_on", kind: "date" },
      { name: "early_redeemed", kind: "boolean" },
      { name: "notes", kind: "text" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "oki_accounts",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "taxpayer_user_id", kind: "uuid" },
      { name: "taxpayer_confirmed", kind: "boolean" },
      { name: "institution_name", kind: "text" },
      { name: "account_form", kind: "text" },
      { name: "opened_on", kind: "date" },
      { name: "closed_on", kind: "date" },
      { name: "fund_exception", kind: "boolean" },
      { name: "fund_exception_basis", kind: "text" },
      { name: "fund_exception_source", kind: "text" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "oki_classifications",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "oki_account_id", kind: "uuid" },
      { name: "instrument_id", kind: "uuid" },
      { name: "bond_position_id", kind: "uuid" },
      { name: "cash_kind", kind: "text" },
      { name: "valid_from", kind: "date" },
      { name: "valid_to", kind: "date" },
      { name: "oki_group", kind: "text" },
      { name: "legal_article", kind: "text" },
      { name: "source", kind: "text" },
      { name: "confirmed", kind: "boolean" },
      { name: "valuation_basis", kind: "text" },
      { name: "issue_price_minor", kind: "bigint" },
      { name: "nominal_minor", kind: "bigint" },
      { name: "issue_on", kind: "date" },
      { name: "maturity_on", kind: "date" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "oki_cash_events",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "oki_account_id", kind: "uuid" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "transaction_id", kind: "uuid" },
      { name: "event_kind", kind: "text" },
      { name: "event_day", kind: "date" },
      { name: "last_valuation_day", kind: "date" },
      { name: "settled_on", kind: "date" },
      { name: "cash_kind", kind: "text" },
      { name: "currency", kind: "text" },
      { name: "amount_minor", kind: "bigint" },
      { name: "pln_minor", kind: "bigint" },
      { name: "fx_rate_day", kind: "date" },
      { name: "confirmed", kind: "boolean" },
      { name: "source", kind: "text" },
      { name: "external_ref", kind: "text" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "oki_day_components",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "run_id", kind: "uuid" },
      { name: "oki_account_id", kind: "uuid" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "day", kind: "date" },
      { name: "component_key", kind: "text" },
      { name: "instrument_id", kind: "uuid" },
      { name: "bond_position_id", kind: "uuid" },
      { name: "account_id", kind: "uuid" },
      { name: "cash_event_id", kind: "uuid" },
      { name: "quantity_atoms", kind: "bigint" },
      { name: "quantity_scale", kind: "integer" },
      { name: "minor", kind: "bigint" },
      { name: "valuation_basis", kind: "text" },
      { name: "source_day", kind: "date" },
      { name: "oki_group", kind: "text" },
      { name: "fx_rate_day", kind: "date" },
      { name: "missing_codes", kind: "textArray" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "oki_days",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "run_id", kind: "uuid" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "day", kind: "date" },
      { name: "oki_group", kind: "text" },
      { name: "minor", kind: "bigint" },
      { name: "source_day", kind: "date" },
      { name: "missing_codes", kind: "textArray" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "oki_statements",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "institution_ref", kind: "text" },
      { name: "account_ref", kind: "text" },
      { name: "year", kind: "integer" },
      { name: "version", kind: "integer" },
      { name: "supersedes_id", kind: "uuid" },
      { name: "statement_kind", kind: "text" },
      { name: "mean_s", kind: "bigint" },
      { name: "mean_i", kind: "bigint" },
      { name: "mean_n", kind: "bigint" },
      { name: "source", kind: "text" },
      { name: "confirmed_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "projects",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "icon", kind: "text" },
      { name: "color", kind: "text" },
      { name: "starts_on", kind: "date" },
      { name: "ends_on", kind: "date" },
      { name: "currency", kind: "text" },
      { name: "budget_minor", kind: "bigint" },
      { name: "status", kind: "text" },
      { name: "asset_id", kind: "uuid" },
      { name: "exclude_typical", kind: "boolean" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "project_limits",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "project_id", kind: "uuid" },
      { name: "category_id", kind: "uuid" },
      { name: "limit_minor", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "project_parts",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "project_id", kind: "uuid" },
      { name: "part_kind", kind: "text" },
      { name: "transaction_id", kind: "uuid" },
      { name: "split_id", kind: "uuid" },
      { name: "category_id", kind: "uuid" },
      { name: "label", kind: "text" },
      { name: "occurred_on", kind: "date" },
      { name: "original_minor", kind: "bigint" },
      { name: "original_currency", kind: "text" },
      { name: "project_minor", kind: "bigint" },
      { name: "base_minor", kind: "bigint" },
      { name: "base_currency", kind: "text" },
      { name: "project_fx_n", kind: "bigint" },
      { name: "project_fx_d", kind: "bigint" },
      { name: "project_fx_source", kind: "text" },
      { name: "project_fx_as_of", kind: "date" },
      { name: "base_fx_n", kind: "bigint" },
      { name: "base_fx_d", kind: "bigint" },
      { name: "base_fx_source", kind: "text" },
      { name: "base_fx_as_of", kind: "date" },
      { name: "scenario_fx_n", kind: "bigint" },
      { name: "scenario_fx_d", kind: "bigint" },
      { name: "scenario_fx_source", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "project_documents",
    requireReadyDocument: true,
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "project_id", kind: "uuid" },
      { name: "document_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "local_parties",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "alias", kind: "text" },
      { name: "note", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "personal_loans",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "party_id", kind: "uuid" },
      { name: "kind", kind: "text" },
      { name: "principal_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "due_on", kind: "date" },
      { name: "transaction_id", kind: "uuid" },
      { name: "split_id", kind: "uuid" },
      { name: "own_minor", kind: "bigint" },
      { name: "occurred_on", kind: "date" },
      { name: "note", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "personal_settlements",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "claim_id", kind: "uuid" },
      { name: "counter_claim_id", kind: "uuid" },
      { name: "kind", kind: "text" },
      { name: "settled_on", kind: "date" },
      { name: "amount_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "settled_claim_minor", kind: "bigint" },
      { name: "base_minor", kind: "bigint" },
      { name: "fx_snapshot_id", kind: "uuid" },
      { name: "fx_n", kind: "bigint" },
      { name: "fx_d", kind: "bigint" },
      { name: "fx_source", kind: "text" },
      { name: "fx_as_of", kind: "date" },
      { name: "transaction_id", kind: "uuid" },
      { name: "category_id", kind: "uuid" },
      { name: "surplus_action", kind: "text" },
      { name: "note", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "claim_valuations",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "claim_id", kind: "uuid" },
      { name: "as_of", kind: "date" },
      { name: "recoverable_minor", kind: "bigint" },
      { name: "note", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "subscription_splits",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "subscription_id", kind: "uuid" },
      { name: "split_mode", kind: "text" },
      { name: "owner_included", kind: "boolean" },
      { name: "owner_share_weight", kind: "integer" },
      { name: "due_offset_days", kind: "integer" },
      { name: "auto_accrue", kind: "boolean" },
      { name: "enabled", kind: "boolean" },
      { name: "next_accrual_on", kind: "date" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "subscription_split_participants",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "split_id", kind: "uuid" },
      { name: "party_id", kind: "uuid" },
      { name: "exact_minor", kind: "bigint" },
      { name: "share_weight", kind: "integer" },
      { name: "sort_order", kind: "integer" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "subscription_split_accruals",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "subscription_id", kind: "uuid" },
      { name: "split_id", kind: "uuid" },
      { name: "period_key", kind: "text" },
      { name: "occurred_on", kind: "date" },
      { name: "due_on", kind: "date" },
      { name: "total_minor", kind: "bigint" },
      { name: "own_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "trigger_source", kind: "text" },
      { name: "created_at", kind: "timestamp" },
    ],
  },
  {
    tableName: "subscription_split_accrual_items",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "accrual_id", kind: "uuid" },
      { name: "personal_loan_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
    ],
  },
  {
    tableName: "contracts",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "provider", kind: "text" },
      { name: "policy_number", kind: "text" },
      { name: "kind", kind: "text" },
      { name: "starts_on", kind: "date" },
      { name: "ends_on", kind: "date" },
      { name: "auto_renew", kind: "boolean" },
      { name: "renewal_minor", kind: "bigint" },
      { name: "renewal_currency", kind: "text" },
      { name: "notice_opens", kind: "date" },
      { name: "notice_count", kind: "integer" },
      { name: "notice_unit", kind: "text" },
      { name: "notice_override", kind: "date" },
      { name: "notice_sent_on", kind: "date" },
      { name: "notice_confirmed_on", kind: "date" },
      { name: "decision", kind: "text" },
      { name: "verified", kind: "boolean" },
      { name: "suggestion_source", kind: "text" },
      { name: "reminder_open_offsets", kind: "intArray" },
      { name: "reminder_last_offsets", kind: "intArray" },
      { name: "document_id", kind: "uuid", nullIfDocumentNotReady: true },
      { name: "asset_id", kind: "uuid" },
      { name: "account_id", kind: "uuid" },
      { name: "subscription_id", kind: "uuid" },
      { name: "notes", kind: "text" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "contract_payments",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "contract_id", kind: "uuid" },
      { name: "scheduled_flow_id", kind: "uuid" },
      { name: "subscription_id", kind: "uuid" },
      { name: "inherit_contract_subscription", kind: "boolean" },
      { name: "label", kind: "text" },
      { name: "amount_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "cadence", kind: "text" },
      { name: "starts_on", kind: "date" },
      { name: "ends_on", kind: "date" },
      { name: "next_due_on", kind: "date" },
      { name: "obligation_ends_on", kind: "date" },
      { name: "active", kind: "boolean" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "contract_reminders",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "contract_id", kind: "uuid" },
      { name: "contract_revision", kind: "bigint" },
      { name: "window_key", kind: "text" },
      { name: "kind", kind: "text" },
      { name: "offset_days", kind: "integer" },
      { name: "target_day", kind: "date" },
      { name: "remind_on", kind: "date" },
      { name: "status", kind: "text" },
      { name: "sent_at", kind: "timestamp" },
      { name: "cancelled_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "asset_cost_parts",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "asset_id", kind: "uuid" },
      { name: "transaction_id", kind: "uuid" },
      { name: "split_id", kind: "uuid" },
      { name: "minor", kind: "bigint" },
      { name: "kind", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "vehicle_energy",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "asset_id", kind: "uuid" },
      { name: "day", kind: "date" },
      { name: "odometer_km", kind: "bigint" },
      { name: "carrier", kind: "text" },
      { name: "quantity_atoms", kind: "bigint" },
      { name: "quantity_scale", kind: "integer" },
      { name: "full_fill", kind: "boolean" },
      { name: "meter_reset", kind: "boolean" },
      { name: "transaction_id", kind: "uuid" },
      { name: "split_id", kind: "uuid" },
      { name: "cost_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "property_profiles",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "asset_id", kind: "uuid" },
      { name: "area_milli_m2", kind: "bigint" },
      { name: "purchase_fees_minor", kind: "bigint" },
      { name: "equity_minor", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "property_usage",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "asset_id", kind: "uuid" },
      { name: "from_day", kind: "date" },
      { name: "to_day", kind: "date" },
      { name: "kind", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "property_ownership",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "asset_id", kind: "uuid" },
      { name: "from_day", kind: "date" },
      { name: "to_day", kind: "date" },
      { name: "share_n", kind: "bigint" },
      { name: "share_d", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "rent_dues",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "asset_id", kind: "uuid" },
      { name: "usage_id", kind: "uuid" },
      { name: "contract_id", kind: "uuid" },
      { name: "due_on", kind: "date" },
      { name: "minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "rent_receipts",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "due_id", kind: "uuid" },
      { name: "transaction_id", kind: "uuid" },
      { name: "split_id", kind: "uuid" },
      { name: "minor", kind: "bigint" },
      { name: "classification", kind: "text" },
      { name: "confirmed", kind: "boolean" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "rental_deposits",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "asset_id", kind: "uuid" },
      { name: "transaction_id", kind: "uuid" },
      { name: "day", kind: "date" },
      { name: "kind", kind: "text" },
      { name: "minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "rental_tax_profiles",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "year", kind: "integer" },
      { name: "marital_election", kind: "boolean" },
      { name: "marital_community_confirmed", kind: "boolean" },
      { name: "statement_filed_confirmed", kind: "boolean" },
      { name: "evidence", kind: "text" },
      { name: "rule_version", kind: "text" },
      { name: "verified_mixed_excess_split", kind: "boolean" },
      { name: "verified_related_excess_minor", kind: "bigint" },
      { name: "verified_revenue_fingerprint", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "rental_tax_inputs",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "year", kind: "integer" },
      { name: "property_ref", kind: "text" },
      { name: "day", kind: "date" },
      { name: "eligible_minor", kind: "bigint" },
      { name: "related", kind: "boolean" },
      { name: "confirmed", kind: "boolean" },
      { name: "notes", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "rental_tax_classifications",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "year", kind: "integer" },
      { name: "property_ref", kind: "text" },
      { name: "related", kind: "boolean" },
      { name: "confirmed", kind: "boolean" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "inflation_baskets",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "consent_granted", kind: "boolean" },
      { name: "consent_granted_at", kind: "timestamp" },
      { name: "basket_version", kind: "bigint" },
      { name: "shared_summary_opt_in", kind: "boolean" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "basket_items",
    extraWhereSql: `
            AND t.receipt_item_scope_id = ANY($4::uuid[])
            AND EXISTS (
              SELECT 1
              FROM public.receipt_items ri
              JOIN public.documents d
                ON d.workspace_id = ri.workspace_id
               AND d.scope_id = ri.scope_id
               AND d.id = ri.document_id
              WHERE ri.workspace_id = t.workspace_id
                AND ri.scope_id = t.receipt_item_scope_id
                AND ri.id = t.receipt_item_id
                AND d.status = 'ready'
                AND d.deleted_at IS NULL
                AND d.staging_state = 'committed'
            )`,
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "basket_id", kind: "uuid" },
      { name: "receipt_item_scope_id", kind: "uuid" },
      { name: "receipt_item_id", kind: "uuid" },
      { name: "product_key", kind: "text" },
      { name: "pack_atoms", kind: "text" },
      { name: "pack_scale", kind: "integer" },
      { name: "unit", kind: "text" },
      { name: "confirmed", kind: "boolean" },
      { name: "confirmed_receipt_revision", kind: "bigint" },
      { name: "confirmed_label", kind: "text" },
      { name: "confirmed_quantity_milli", kind: "bigint" },
      { name: "confirmed_amount_minor", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "portfolio_plans",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "name", kind: "text" },
      { name: "currency", kind: "text" },
      { name: "objective", kind: "text" },
      { name: "axis", kind: "text" },
      { name: "version", kind: "bigint" },
      { name: "assumptions", kind: "json" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "plan_portfolios",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "plan_id", kind: "uuid" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "plan_targets",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "plan_id", kind: "uuid" },
      { name: "axis", kind: "text" },
      { name: "target_key", kind: "text" },
      { name: "label", kind: "text" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "instrument_id", kind: "uuid" },
      { name: "target_bps", kind: "bigint" },
      { name: "lot_cost_minor", kind: "bigint" },
      { name: "fee_minor", kind: "bigint" },
      { name: "fee_bps", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "broker_connections",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "provider", kind: "text" },
      { name: "status", kind: "text" },
      { name: "checked_at", kind: "timestamp" },
      { name: "proof_version", kind: "bigint" },
      { name: "created_by", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "broker_accounts",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "connection_id", kind: "uuid" },
      { name: "remote_ref", kind: "text" },
      { name: "portfolio_id", kind: "uuid" },
      { name: "active", kind: "boolean" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "broker_events",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "broker_account_id", kind: "uuid" },
      { name: "external_id", kind: "text" },
      { name: "version", kind: "integer" },
      { name: "kind", kind: "text" },
      { name: "occurred_at", kind: "timestamp" },
      { name: "trade_id", kind: "uuid" },
      { name: "dividend_id", kind: "uuid" },
      { name: "fee_asset", kind: "text" },
      { name: "fee_atoms", kind: "text" },
      { name: "fee_scale", kind: "integer" },
      { name: "source_digest", kind: "text" },
      { name: "state", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "broker_coverage",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "broker_account_id", kind: "uuid" },
      { name: "event_kind", kind: "text" },
      { name: "from_day", kind: "date" },
      { name: "to_day", kind: "date" },
      { name: "state", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "broker_observations",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "broker_account_id", kind: "uuid" },
      { name: "as_of", kind: "timestamp" },
      { name: "instrument_id", kind: "uuid" },
      { name: "atoms", kind: "text" },
      { name: "scale", kind: "integer" },
      { name: "cash_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "state", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  // M3v2-53: Guardian-managed virtual family allowances (protected by guardian RLS on export)
  {
    tableName: "allowance_programs",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "alias", kind: "text" },
      { name: "currency", kind: "text" },
      { name: "guardian_id", kind: "uuid" },
      { name: "cadence", kind: "text" },
      { name: "default_grant_minor", kind: "bigint" },
      { name: "next_on", kind: "date" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "allowance_jars",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "program_id", kind: "uuid" },
      { name: "name", kind: "text" },
      { name: "sort_order", kind: "integer" },
      { name: "goal_minor", kind: "bigint" },
      { name: "bps", kind: "bigint" },
      { name: "archived_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "allowance_entries",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "program_id", kind: "uuid" },
      { name: "jar_id", kind: "uuid" },
      { name: "entry_kind", kind: "text" },
      { name: "occurrence", kind: "text" },
      { name: "occurred_on", kind: "date" },
      { name: "minor", kind: "bigint" },
      { name: "title", kind: "text" },
      { name: "state", kind: "text" },
      { name: "transaction_id", kind: "uuid" },
      { name: "split_id", kind: "uuid" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "business_profiles",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "period_start", kind: "date" },
      { name: "period_end", kind: "date" },
      { name: "mode", kind: "text" },
      { name: "form", kind: "text" },
      { name: "vat_status", kind: "text" },
      { name: "parameters", kind: "json" },
      { name: "version", kind: "text" },
      { name: "confirmed_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "business_reserves",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "profile_id", kind: "uuid" },
      { name: "kind", kind: "text" },
      { name: "due_on", kind: "date" },
      { name: "amount_minor", kind: "bigint" },
      { name: "currency", kind: "text" },
      { name: "source", kind: "text" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "reserve_payments",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "reserve_id", kind: "uuid" },
      { name: "transaction_id", kind: "uuid" },
      { name: "allocated_minor", kind: "bigint" },
      { name: "created_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "business_invoices",
    requireReadyDocument: true,
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "document_id", kind: "uuid" },
      { name: "direction", kind: "text" },
      { name: "invoice_number", kind: "text" },
      { name: "issued_on", kind: "date" },
      { name: "corrects_id", kind: "uuid" },
      { name: "confirmed_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
  {
    tableName: "business_cost_allocations",
    extraWhereSql:
      "\n            AND (t.document_id IS NULL OR EXISTS (SELECT 1 FROM public.documents d WHERE d.workspace_id = t.workspace_id AND d.scope_id = t.scope_id AND d.id = t.document_id AND d.status = 'ready' AND d.deleted_at IS NULL AND d.staging_state = 'committed'))",
    columns: [
      { name: "id", kind: "uuid" },
      { name: "workspace_id", kind: "uuid" },
      { name: "scope_id", kind: "uuid" },
      { name: "owner_user_id", kind: "uuid" },
      { name: "visibility", kind: "text" },
      { name: "document_id", kind: "uuid" },
      { name: "transaction_id", kind: "uuid" },
      { name: "split_id", kind: "uuid" },
      { name: "asset_id", kind: "uuid" },
      { name: "profile_version", kind: "text" },
      { name: "net_minor", kind: "bigint" },
      { name: "vat_minor", kind: "bigint" },
      { name: "deductible_vat_minor", kind: "bigint" },
      { name: "kup_minor", kind: "bigint" },
      { name: "confirmed_at", kind: "timestamp" },
      { name: "created_at", kind: "timestamp" },
      { name: "updated_at", kind: "timestamp" },
      { name: "revision", kind: "bigint" },
    ],
  },
]);

/**
 * Exhaustive registry of non-exported tables in `public.*` and `auth.*` with
 * explicit security/architectural rationale. CI tests assert that EVERY table
 * in `pg_tables` (`public` and `auth`) is registered either in
 * `EXPORTABLE_TABLES` or here.
 */
export const EXPORT_EXCLUDED_TABLES: Readonly<Record<string, string>> =
  Object.freeze({
    // Public schema infrastructure, security, and shared global caches
    "public.schema_migrations":
      "Internal database migration state; inaccessible to runtime app role and non-portable.",
    "public.broker_credentials":
      "DEK/KEK-encrypted private broker API secrets; strictly excluded from ZIP archives so zero credentials ever leave the vault.",
    "public.broker_checkpoints":
      "Ephemeral incremental broker sync cursors and watermarks; excluded from public ZIP archives per M3v2-41.",
    "public.emergency_items":
      "AES-256-GCM DEK/KEK-sealed Emergency Vault continuity envelopes (M3v2-50); strictly excluded from standard ZIP archives and exported only via a separate re-authenticated encrypted channel (M3v2-52).",
    "public.sensitive_export_grants":
      "Short-lived single-use session/request-bound sensitive export authorization grants (M3v2-50/51); transient operational security state excluded from exports and restore.",
    "public.allowance_guardians":
      "Access-control guardian assignment and revocation records for family allowances (M3v2-53); excluded to avoid exposing other workspace members' user IDs or revocation state, and automatically re-assigned to the restoring guardian on restore.",
    "public.workspaces":
      "Tenant configuration table; non-secret active workspace summary is emitted in manifest.json without exposing internal personal owner IDs or tax metadata.",
    "public.user_ui_preferences":
      "Per-user personal UI preferences (navigation mode, motion mode, Treso mute/dismissed tips, hidden retirement wrappers, and local appearance overrides); personal presentation state excluded from portable financial export/restore round-trips.",
    "public.memberships":
      "Access-control membership and epoch state; excluded to avoid exposing other workspace members' user IDs, roles, or revocation epochs.",
    "public.workspace_invites":
      "Access-control invitation records containing SHA-256 token hashes and recipient emails; excluded to prevent leaking invite metadata.",
    "public.scopes":
      "Internal RLS scope registry; every exported domain row already includes its scope_id and visibility.",
    "public.key_versions":
      "Envelope encryption KEK/DEK metadata (wrapped_dek, wrap_nonce, wrap_tag); cryptographic material is strictly forbidden in exports.",
    "public.idempotency_keys":
      "Ephemeral 24-hour HTTP write-replay cache; operational transport state, not user ledger data.",
    "public.audit_events":
      "Tamper-evident append-only security audit chain restricted strictly to tresorium_audit; contains security IP/user-agent telemetry.",
    "public.audit_checkpoints":
      "HMAC-signed security audit chain checkpoints restricted strictly to tresorium_audit.",
    "public.market_quotes":
      "Global shared market quote cache (non-tenant); transaction-level frozen FX quotes are exported in fx_snapshots.",
    "public.market_gaps":
      "Global shared market quote backfill queue (non-tenant operational table).",
    "public.market_leases":
      "Global shared market quote fetch fencing lease registry (non-tenant operational coordination table).",
    "public.macro_series":
      "Global shared public macro-economic reference series catalog (non-tenant CPI and reference rate versions).",
    "public.byok_market_gaps":
      "Tenant-isolated operational BYOK market quote coverage and error queue; cached BYOK quote values are exported in byok_market_quotes.",
    "public.shared_settlements":
      "Encrypted revocable shared settlement snapshots sealed with the workspace shared DEK (AES-256-GCM ciphertext envelope and hashed share-link token); excluded from raw ledger exports to prevent double-counting and avoid exporting envelope metadata.",
    "public.settlement_source_links":
      "Private-scoped linkage between a sharer's private transaction and its shared settlement projection; excluded from portable exports to prevent exposing private-to-shared correlation metadata.",
    "public.settlement_cleanup_queue":
      "Internal revocation and M2-12 shared attachment cleanup queue containing hashed share-link tokens and worker status; operational queue, not portable user ledger data.",
    "public.job_outbox":
      "Operational background-job transactional outbox and dead-letter retry state (M2-04); non-portable runtime scheduling metadata, never exported.",
    "public.job_effects":
      "Append-only exactly-once background-job effect deduplication ledger (M2-04); operational worker idempotency state, not portable user ledger data.",
    "public.job_schedules":
      "Operational recurring background-job schedule definitions (M2-04); runtime automation state, not portable user ledger data.",
    "public.bank_auth_states":
      "Ephemeral 10-minute single-use PSD2/Enable Banking consent state SHA-256 hashes (M2-05); transient OAuth security state, never exported.",
    "public.bank_connections":
      "Enable Banking AIS session metadata and AES-256-GCM vault-sealed session envelopes (M2-05/M2-06); encrypted provider session secrets are strictly forbidden in exports.",
    "public.bank_account_links":
      "Operational remote PSD2 bank account UID mappings and incremental sync cursors/watermarks (M2-05/M2-06); portable ledger accounts and transactions are already exported in accounts and transactions.",
    "public.bank_provider_credentials":
      "Vault-sealed self-host Enable Banking application ID and RSA private key envelopes (M2-05); cryptographic signing material is strictly forbidden in exports.",
    "public.market_provider_credentials":
      "Vault-sealed workspace BYOK market data provider API key envelopes (Twelve Data, CoinGecko, MetalpriceAPI); encrypted provider secrets are strictly forbidden in portable exports.",
    "public.documents":
      "Encrypted receipt/invoice document records containing AES-256-GCM file key envelopes and internal storage keys (M2-11/M2-12); raw table rows are strictly excluded to guarantee zero crypto or storage secret leakage — verified decrypted visible documents are exported separately in documents.json and documents/<id>.<webp|pdf>.",
    "public.ai_settings":
      "Per-user private AI opt-in consent state and AES-256-GCM private-DEK sealed BYOK API key envelopes (M2-15); encrypted provider keys and consent configuration are strictly excluded from portable exports.",
    "public.ai_drafts":
      "Ephemeral unapproved AI OCR, category suggestion, and bank PDF preview drafts (M2-16); excluded from portable exports so unverified or rejected AI output never leaks into financial archives — only human-approved data committed to documents, receipt_items, and transactions is exported.",
    "public.ai_proposals":
      "Ephemeral TTL-bounded AI assistant proposals pending explicit human approval (M2-17); approved rules, budgets, and goals are already exported in their canonical ledger tables.",
    "public.instruments":
      "Global shared public financial instrument reference catalog (ISIN/MIC/symbol, non-tenant); trades reference instruments by UUID.",
    "public.contribution_limits":
      "Global shared public statutory retirement contribution limit catalog (non-tenant reference data for M3-12).",
    "public.issue_terms":
      "Global shared public Treasury bond issue terms catalog (non-tenant reference data for M3-14).",
    "public.account_entitlements":
      "Account-scoped operator entitlement grants and quota ceilings (M4-01); host operational state, never exported in portable financial archives.",
    "public.account_consents":
      "Per-user private signup consent and marketing opt-in audit records (M4-01); host operational state inaccessible to runtime app/worker roles.",
    "public.entitlement_hook_events":
      "Zero-PII M4-01 entitlement webhook idempotency inbox; host operational state inaccessible to runtime app queries.",
    "public.operator_runtime_settings":
      "Singleton operator registration gate and default quota settings; host operational state inaccessible to runtime app queries.",
    "public.pending_signup_metadata":
      "Ephemeral pre-verification signup consent and pending invite staging metadata; host operational state inaccessible to runtime app queries.",
    "public.pending_storage_deletes":
      "Durable post-commit encrypted document unlink queue for GDPR account deletion (M4-01); host operational state inaccessible to runtime app queries.",

    // Auth schema credentials, sessions, MFA secrets, tokens, and rate limits
    "auth.user":
      "Authentication user identity table isolated to tresorium_auth; never exported across workspace boundaries.",
    "auth.session":
      "Active authentication session tokens and metadata isolated to tresorium_auth; secrets strictly forbidden in exports.",
    "auth.account":
      "Argon2id password hashes and OAuth credentials isolated to tresorium_auth; secrets strictly forbidden in exports.",
    "auth.verification":
      "One-time authentication verification tokens isolated to tresorium_auth; secrets strictly forbidden in exports.",
    "auth.passkey":
      "WebAuthn passkey credentials and public-key counters isolated to tresorium_auth; authentication material excluded.",
    "auth.twoFactor":
      "Encrypted TOTP secrets and recovery backup codes isolated to tresorium_auth; secrets strictly forbidden in exports.",
    "auth.refresh_families":
      "Refresh-token session family metadata and IP/user-agent history isolated to tresorium_auth.",
    "auth.refresh_tokens":
      "Hashed single-use refresh tokens isolated to tresorium_auth; secrets strictly forbidden in exports.",
    "auth.personal_access_tokens":
      "Hashed Personal Access Tokens and token prefixes isolated to tresorium_auth; secrets strictly forbidden in exports.",
    "auth.rate_limits":
      "Ephemeral IP and per-account rate-limit counters isolated to tresorium_auth.",
  });

// Static startup assertion: guarantee zero secret-like columns can ever slip into EXPORTABLE_TABLES
for (const table of EXPORTABLE_TABLES) {
  if (!SAFE_SQL_IDENTIFIER_RE.test(table.tableName)) {
    throw new Error(`Invalid exportable table identifier: ${table.tableName}`);
  }
  for (const col of table.columns) {
    if (!SAFE_SQL_IDENTIFIER_RE.test(col.name)) {
      throw new Error(
        `Invalid exportable column identifier: ${table.tableName}.${col.name}`,
      );
    }
    if (FORBIDDEN_SECRET_COLUMN_RE.test(col.name)) {
      throw new Error(
        `Refusing to export potentially sensitive column: ${table.tableName}.${col.name}`,
      );
    }
  }
}

export interface ExportAllOptions {
  readonly pool?: ScopeDb;
  /**
   * Optional view scope narrowing (`"mine" | "ours" | "all"`).
   * ALWAYS defaults to `"all"` regardless of any last active UI view tab.
   */
  readonly view?: View;
  readonly bootstrapDb?: BootstrapDb;
  /**
   * When true, uses `resolveMembershipWithEpoch` (dedicated `tresorium_bootstrap`
   * pool from env when `bootstrapDb` is omitted) instead of borrowing a second
   * connection from `pool`. Defaults to true when `bootstrapDb` is provided or
   * `pool` is omitted.
   */
  readonly useBootstrapPool?: boolean;
  readonly auditDb?: AuditDb;
  /**
   * When true, writes export audit events via `audit()` even when `auditDb` is
   * omitted (resolving the dedicated `tresorium_audit` pool from environment).
   */
  readonly auditEnabled?: boolean;
  readonly auditAction?: string;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
  readonly batchSize?: number;
  readonly exportedAt?: Date;
  readonly keyring?: KekKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly documentBufferDir?: string;
  /**
   * Optional hook invoked before each table is exported (used in tests to
   * deterministically simulate mid-stream epoch bump or membership revocation).
   */
  readonly onBeforeTable?: (tableName: string) => Promise<void> | void;
}

export interface RegisterExportRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly useBootstrapPool?: boolean;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly keyring?: KekKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly documentBufferDir?: string;
  readonly exportOptions?: Pick<ExportAllOptions, "batchSize" | "onBeforeTable">;
}

/**
 * Neutralizes spreadsheet formula injection (CSV/Excel/Calc/Sheets) including
 * payloads prefixed by spaces, tabs, CR/LF, NBSP (`\u00A0`), or BOM.
 * Pure canonical base-10 integer strings in strictly integer/bigint columns
 * remain unprefixed so ledger amounts stay machine-readable.
 */
export function neutralizeCsvCell(
  value: string,
  isStrictIntegerColumn = false,
): string {
  if (value.length === 0) return "";
  if (isStrictIntegerColumn && STRICT_INTEGER_VALUE_RE.test(value)) {
    return value;
  }
  if (CSV_FORMULA_TRIGGER_RE.test(value)) {
    return `'${value}`;
  }
  return value;
}

export function buildExportFilename(
  workspaceId: Id,
  exportedAt: Date = new Date(),
): string {
  if (!isUuid(workspaceId)) {
    throw new ForbiddenError("Invalid workspace identifier for export", {
      code: "INVALID_WORKSPACE",
    });
  }
  const safeId = workspaceId.toLowerCase().replace(/[^a-f0-9-]/g, "");
  const iso = exportedAt.toISOString();
  const stamp = iso
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `tresorium-export-${safeId}-${stamp}.zip`;
}

function assertSafeEntryName(filename: string): string {
  if (!SAFE_ENTRY_NAME_RE.test(filename)) {
    throw new Error(`Unsafe ZIP entry filename rejected: ${filename}`);
  }
  return filename;
}

function isStrictIntegerKind(kind: ExportColumnKind): boolean {
  return kind === "integer" || kind === "bigint";
}

function buildSelectSql(table: ExportTableDef): string {
  const selectList = table.columns.map((col) => {
    if (col.nullIfDocumentNotReady) {
      return `CASE WHEN t.${col.name} IS NOT NULL AND EXISTS (SELECT 1 FROM public.documents d WHERE d.workspace_id = t.workspace_id AND d.scope_id = t.scope_id AND d.id = t.${col.name} AND d.status = 'ready' AND d.deleted_at IS NULL AND d.staging_state = 'committed') THEN t.${col.name} ELSE NULL END AS ${col.name}`;
    }
    switch (col.kind) {
      case "date":
        return `to_char(t.${col.name}, 'YYYY-MM-DD') AS ${col.name}`;
      case "bigint":
        return `t.${col.name}::text AS ${col.name}`;
      default:
        return `t.${col.name}`;
    }
  });
  // Full microsecond precision UTC cursor column prevents JS millisecond truncation
  selectList.push(
    `to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS __cursor_created_at`,
  );

  const readyDocFilter = table.requireReadyDocument
    ? `
            AND EXISTS (
              SELECT 1
              FROM public.documents d
              WHERE d.workspace_id = t.workspace_id
                AND d.scope_id = t.scope_id
                AND d.id = t.document_id
                AND d.status = 'ready'
                AND d.deleted_at IS NULL
                AND d.staging_state = 'committed'
            )`
    : "";

  const extraWhere = table.extraWhereSql ?? "";

  return `SELECT ${selectList.join(", ")}
          FROM public.${table.tableName} t
          WHERE t.scope_id = ANY($4::uuid[])
            AND ($1::timestamptz IS NULL OR (t.created_at, t.id) > ($1::timestamptz, $2::uuid))${readyDocFilter}${extraWhere}
          ORDER BY t.created_at ASC, t.id ASC
          LIMIT $3::integer`;
}

function formatJsonValue(col: ExportColumnDef, raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  switch (col.kind) {
    case "bigint":
      return typeof raw === "bigint" ? raw.toString() : String(raw);
    case "integer":
      return typeof raw === "number" ? raw : Number(raw);
    case "boolean":
      return Boolean(raw);
    case "date":
      return typeof raw === "string"
        ? raw
        : new Date(String(raw)).toISOString().slice(0, 10);
    case "timestamp":
      return raw instanceof Date
        ? raw.toISOString()
        : new Date(String(raw)).toISOString();
    case "intArray":
      return Array.isArray(raw) ? raw.map((v) => Number(v)) : [];
    case "textArray":
      return Array.isArray(raw) ? raw.map((v) => String(v)) : [];
    case "json":
      return raw;
    case "uuid":
    case "text":
    default:
      // Preserve exact raw string in JSON without formula prefixing
      return String(raw);
  }
}

function formatCsvCell(col: ExportColumnDef, raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  let serialized: string;
  switch (col.kind) {
    case "bigint":
      serialized = typeof raw === "bigint" ? raw.toString() : String(raw);
      break;
    case "integer":
      serialized = String(raw);
      break;
    case "boolean":
      serialized = raw ? "true" : "false";
      break;
    case "date":
      serialized =
        typeof raw === "string"
          ? raw
          : new Date(String(raw)).toISOString().slice(0, 10);
      break;
    case "timestamp":
      serialized =
        raw instanceof Date
          ? raw.toISOString()
          : new Date(String(raw)).toISOString();
      break;
    case "intArray":
      serialized = JSON.stringify(
        Array.isArray(raw) ? raw.map((v) => Number(v)) : [],
      );
      break;
    case "textArray":
      serialized = JSON.stringify(
        Array.isArray(raw) ? raw.map((v) => String(v)) : [],
      );
      break;
    case "json":
      serialized = canonicalJsonStringify(raw);
      break;
    case "uuid":
    case "text":
    default:
      serialized = String(raw);
      break;
  }
  return neutralizeCsvCell(serialized, isStrictIntegerKind(col.kind));
}

async function openDedicatedLiveClientIfNeeded(
  pool: ScopeDb,
): Promise<pg.Client | null> {
  const maybeOpts = (pool as { options?: pg.PoolConfig }).options;
  if (!maybeOpts || maybeOpts.max !== 1) {
    return null;
  }
  const {
    max: _max,
    min: _min,
    idleTimeoutMillis: _idle,
    allowExitOnIdle: _allowExit,
    maxUses: _maxUses,
    maxLifetimeSeconds: _maxLife,
    ...restConfig
  } = maybeOpts;
  // pg-pool defines `options.password` as non-enumerable, so object rest/spread omits it;
  // copy password explicitly so discrete `{ host, port, user, password, database }` pools work (I4).
  const clientConfig: pg.ClientConfig = {
    ...restConfig,
    ...(maybeOpts.password !== undefined
      ? { password: maybeOpts.password }
      : {}),
  };
  const liveClient = new pg.Client(clientConfig);
  await liveClient.connect();
  return liveClient;
}

async function resolveLiveAllowanceGuardianFingerprint(
  ctx: Ctx,
  pool: ScopeDb,
  options: {
    readonly bootstrapDb?: BootstrapDb;
    readonly useBootstrapPool: boolean;
    readonly liveClient?: pg.Client | null;
  },
): Promise<string | null> {
  if (options.bootstrapDb || options.useBootstrapPool) {
    return await resolveLiveAllowanceGuardianFingerprintViaBootstrap(
      ctx.user_id,
      ctx.workspace_id,
      options.bootstrapDb,
    );
  }

  // Fallback ONLY when exportAll(ctx, { pool }) runs without bootstrapDb
  const borrowedFromPool = !options.liveClient;
  const client = options.liveClient ?? (await pool.connect());
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query(
      "BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY",
    );
    inTx = true;
    await client.query("SET LOCAL ROLE tresorium_app");
    await client.query(
      "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', $3, true), pg_catalog.set_config('app.bypass_rls', 'off', true)",
      [ctx.workspace_id, ctx.user_id, ctx.role],
    );
    const res = await client.query<{ fp: string | null }>(
      `SELECT CASE
         WHEN pg_catalog.to_regprocedure('app_rls.live_allowance_guardian_fingerprint()') IS NOT NULL
         THEN app_rls.live_allowance_guardian_fingerprint()
         ELSE ''
       END AS fp`,
    );
    await client.query("COMMIT");
    inTx = false;
    return res.rows[0]?.fp ?? null;
  } catch (err) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
        inTx = false;
      } catch {
        destroyClient = true;
      }
    } else {
      destroyClient = true;
    }
    throw err;
  } finally {
    if (borrowedFromPool) {
      (client as ScopeClient).release(destroyClient);
    }
  }
}

async function resolveLiveMembershipEpoch(
  ctx: Ctx,
  pool: ScopeDb,
  options: {
    readonly bootstrapDb?: BootstrapDb;
    readonly useBootstrapPool: boolean;
    readonly liveClient?: pg.Client | null;
  },
): Promise<{ readonly role: string; readonly epoch: bigint } | null> {
  if (options.bootstrapDb || options.useBootstrapPool) {
    try {
      const resolved = await resolveMembershipWithEpoch(
        ctx.user_id,
        ctx.workspace_id,
        options.bootstrapDb,
      );
      return {
        role: resolved.ctx.role,
        epoch: resolved.epoch,
      };
    } catch (err) {
      if (err instanceof ForbiddenError) {
        return null;
      }
      throw err;
    }
  }

  // Fallback when exportAll(ctx, { pool }) is called directly without bootstrapDb:
  // open an independent READ COMMITTED transaction outside the REPEATABLE READ snapshot
  const borrowedFromPool = !options.liveClient;
  const client = options.liveClient ?? (await pool.connect());
  let inTx = false;
  let destroyClient = false;
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY");
    inTx = true;
    await client.query("SET LOCAL ROLE tresorium_app");
    await client.query(
      "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', $3, true), pg_catalog.set_config('app.bypass_rls', 'off', true)",
      [ctx.workspace_id, ctx.user_id, ctx.role],
    );
    const res = await client.query<{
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
    await client.query("COMMIT");
    inTx = false;

    const row = res.rows[0];
    if (!row || row.status !== "active") {
      return null;
    }
    return {
      role: row.role,
      epoch: BigInt(row.epoch),
    };
  } catch (err) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
      } catch {
        destroyClient = true;
      }
    } else {
      destroyClient = true;
    }
    throw err;
  } finally {
    if (borrowedFromPool) {
      (client as ScopeClient).release(destroyClient);
    }
  }
}

async function safeAuditExport(
  auditTarget: {
    readonly auditDb?: AuditDb;
    readonly auditEnabled: boolean;
  },
  params: {
    readonly actor: Id;
    readonly action: string;
    readonly result: "success" | "denied" | "error";
    readonly ip: string | null;
    readonly userAgent: string | null;
  },
): Promise<void> {
  if (!auditTarget.auditDb && !auditTarget.auditEnabled) return;
  try {
    await audit(
      {
        actor: params.actor,
        action: params.action,
        result: params.result,
        ip: params.ip,
        userAgent: params.userAgent,
        at: new Date().toISOString(),
      },
      auditTarget.auditDb ? { db: auditTarget.auditDb } : {},
    );
  } catch {
    // Best-effort audit logging must never mask export abort/domain errors
  }
}

interface WorkspaceMetaRow {
  id: string;
  kind: "personal" | "household" | "business";
  base_currency: string;
  timezone: string;
  country: string;
  enabled_modules: unknown;
  ui_preferences: unknown;
}

const WEALTH_MANIFEST_VERSION = "wealth.v1" as const;
const EXPORT_M3V2_EXTENSION_VERSION = 1 as const;
const EXPORT_M3V2_LIMITS = Object.freeze({
  maxArchiveBytes: 256 * 1024 * 1024, // 256 MiB
  maxUncompressedBytes: 1024 * 1024 * 1024, // 1 GiB
  maxEntries: 20_000,
});
const EXPORT_M3V2_RULE_VERSIONS: Readonly<Record<string, string>> =
  Object.freeze({
    exportFormat: EXPORT_FORMAT,
    schemaVersion: EXPORT_SCHEMA_VERSION,
    wealth: WEALTH_MANIFEST_VERSION,
    m3v2: String(EXPORT_M3V2_EXTENSION_VERSION),
    restore: "m3v2.v1",
    bonds: "pl.bonds.v1",
    lots: "fifo.v1",
    taxFx: "pl.taxfx.art11a.v1",
    oki: "pl.oki.v1",
    business: "pl.business.v1",
    vehicleTax: "pl.vehicle_tax.v1",
  });
const EXPORT_M3V2_LIMITATIONS: readonly string[] = Object.freeze([
  "Excludes Personal Access Tokens, passkeys, TOTP secrets, and session credentials.",
  "Excludes AI settings, BYOK AI keys, AI drafts, and AI proposals (AI stays opt-in).",
  "Excludes bank connections, bank provider credentials, private broker credentials, and sync cursors/checkpoints.",
  "Excludes M2 private share links, shared settlement envelopes, source links, and cleanup queues (require explicit re-sharing after restore).",
  "Excludes Emergency Vault envelopes (exported strictly via separate re-authenticated age-encrypted channel).",
  "Exports guardian-managed child allowance programs strictly for authorized guardians only (never non-guardian household members).",
  "Excludes private scopes owned by other workspace members (RLS isolation).",
  "Excludes non-redistributable market quotes (re-import via CSV or BYOK using manifest recoveryInstructions).",
]);

function buildWealthM3v2Extension(documentsIncluded: boolean) {
  const sections = EXPORTABLE_TABLES.map((t) => t.tableName);
  if (documentsIncluded) {
    sections.push("documents");
  }
  return {
    m3v2: {
      version: EXPORT_M3V2_EXTENSION_VERSION,
      sections,
      ruleVersions: { ...EXPORT_M3V2_RULE_VERSIONS },
      limits: { ...EXPORT_M3V2_LIMITS },
      limitations: [...EXPORT_M3V2_LIMITATIONS],
    },
  };
}

const REDISTRIBUTABLE_SOURCE_SQL = `(
  LOWER(source) = ANY(ARRAY[
    'manual', 'manual_csv', 'user_csv', 'csv', 'identity',
    'nbp_gold', 'nbp_gold_fixing', 'nbp_table_a',
    'ecb_exr', 'ecb_fallback', 'gus_cpi'
  ])
  OR LOWER(source) LIKE 'nbp:%'
  OR LOWER(source) LIKE 'ecb:%'
  OR LOWER(source) LIKE 'gus:%'
  OR LOWER(source) LIKE 'manual:%'
  OR LOWER(source) LIKE 'csv:%'
)`;

export function isRedistributableMarketSource(source: string): boolean {
  const s = source.trim().toLowerCase();
  return (
    s === "manual" ||
    s === "manual_csv" ||
    s === "user_csv" ||
    s === "csv" ||
    s === "identity" ||
    s === "nbp_gold" ||
    s === "nbp_gold_fixing" ||
    s === "nbp_table_a" ||
    s === "ecb_exr" ||
    s === "ecb_fallback" ||
    s === "gus_cpi" ||
    s.startsWith("nbp:") ||
    s.startsWith("ecb:") ||
    s.startsWith("gus:") ||
    s.startsWith("manual:") ||
    s.startsWith("csv:")
  );
}

function normalizeExportUiPreferences(raw: unknown): ExportUiPreferencesDto {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const locale: LocaleId =
    typeof obj.locale === "string" &&
    (LOCALE_IDS as readonly string[]).includes(obj.locale)
      ? (obj.locale as LocaleId)
      : "en";
  const theme: ThemeId =
    typeof obj.theme === "string" &&
    (THEME_IDS as readonly string[]).includes(obj.theme)
      ? (obj.theme as ThemeId)
      : "emerald";
  const colorMode: ColorMode =
    typeof obj.colorMode === "string" &&
    (COLOR_MODES as readonly string[]).includes(obj.colorMode)
      ? (obj.colorMode as ColorMode)
      : "system";
  const layout: LayoutVariant =
    typeof obj.layout === "string" &&
    (LAYOUT_VARIANTS as readonly string[]).includes(obj.layout)
      ? (obj.layout as LayoutVariant)
      : "sidebar";
  const preset: OnboardingPreset | null =
    typeof obj.preset === "string" &&
    (ONBOARDING_PRESETS as readonly string[]).includes(obj.preset)
      ? (obj.preset as OnboardingPreset)
      : null;
  const onboardingCompleted = Boolean(obj.onboardingCompleted);
  return { locale, theme, colorMode, layout, preset, onboardingCompleted };
}

export function buildInstrumentCandidateKeys(inst: {
  readonly symbol: string;
  readonly mic?: string | null;
  readonly isin?: string | null;
  readonly kind: string;
}): string[] {
  const out = new Set<string>();
  const rawSym = inst.symbol.trim();
  const symUpper = rawSym.toUpperCase();
  const symLower = rawSym.toLowerCase();
  const mic = inst.mic?.trim().toUpperCase() || null;
  const kind = inst.kind.trim().toLowerCase();
  if (kind === "crypto") {
    out.add(`crypto:${symLower}`);
    out.add(symLower);
    out.add(symUpper);
  } else if (kind === "metal") {
    out.add(`metal:${symUpper}`);
    out.add(symUpper);
    if (symUpper === "XAU") {
      out.add("goldPL:XAU");
    }
  } else {
    if (mic) {
      out.add(`equity:${mic}:${symUpper}`);
      out.add(`${kind}:${mic}:${symUpper}`);
      out.add(`etf:${mic}:${symUpper}`);
      out.add(`${mic}:${symUpper}`);
    }
    out.add(`${kind}:${symUpper}`);
    out.add(symUpper);
  }
  if (inst.isin && inst.isin.trim().length > 0) {
    out.add(inst.isin.trim());
  }
  return [...out];
}

function formatDayValue(val: Date | string): Day {
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10) as Day;
  }
  return assertIsoDay(String(val).slice(0, 10));
}

function formatInstantValue(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function safeIsoInstant(val: string | undefined): string {
  if (!val) return "";
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : val;
}

/**
 * Builds a deterministic deduplication key for market quotes that preserves
 * distinct timestamps (`quotedAt`) and ratios (`value.n/value.d`) so later
 * equal-revision quotes reach `reconstructDailyNetWorth()` tie-breaking.
 */
export function buildMarketQuoteDedupKey(q: {
  readonly source?: string;
  readonly instrument: string;
  readonly mic?: string | null;
  readonly currency: string;
  readonly effectiveDay: string;
  readonly basis: string;
  readonly revision?: number;
  readonly quotedAt?: string;
  readonly value: { readonly n: bigint; readonly d: bigint };
}): string {
  return `${q.source ?? ""}|${q.instrument}|${q.mic ?? ""}|${normalizeCurrency(q.currency)}|${q.effectiveDay}|${q.basis}|${q.revision ?? 1}|${safeIsoInstant(q.quotedAt)}|${q.value.n.toString()}|${q.value.d.toString()}`;
}

/**
 * Validates `scopeId` and `visibility` provenance on manifest `permittedQuotes`
 * against the archive's known scopes and view filter.
 */
export function validatePermittedQuotesProvenance(
  permittedQuotes: readonly ExportPermittedQuoteRefDto[],
  archiveScopeVisibilityById: ReadonlyMap<string, "private" | "shared">,
  manifestView: View,
): void {
  const seenQuoteScopeVis = new Map<string, "private" | "shared">();
  for (const q of permittedQuotes) {
    if (
      q.scope === "public" &&
      (q.scopeId !== undefined || q.visibility !== undefined)
    ) {
      throw new ValidationError(
        "Public permitted quote entry must not carry scopeId or visibility",
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    if (
      q.visibility !== undefined &&
      !scopeMatchesViewFilter(q.visibility, manifestView)
    ) {
      throw new ValidationError(
        `Permitted quote visibility '${q.visibility}' violates manifest view '${manifestView}'`,
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    if (q.scopeId === undefined) continue;
    if (typeof q.scopeId !== "string" || !isUuid(q.scopeId)) {
      throw new ValidationError(
        `Permitted quote has invalid scopeId '${String(q.scopeId)}'`,
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    const qScopeIdLower = q.scopeId.toLowerCase();
    const knownVis = archiveScopeVisibilityById.get(qScopeIdLower);
    if (archiveScopeVisibilityById.size > 0 && knownVis === undefined) {
      throw new ValidationError(
        `Permitted quote references unknown archive scopeId '${q.scopeId}'`,
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    if (
      knownVis !== undefined &&
      !scopeMatchesViewFilter(knownVis, manifestView)
    ) {
      throw new ValidationError(
        `Permitted quote scopeId '${q.scopeId}' (${knownVis}) violates manifest view '${manifestView}'`,
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    if (
      knownVis !== undefined &&
      q.visibility !== undefined &&
      knownVis !== q.visibility
    ) {
      throw new ValidationError(
        `Permitted quote scopeId '${q.scopeId}' (${knownVis}) contradicts visibility '${q.visibility}'`,
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    if (q.visibility !== undefined) {
      const prevVis = seenQuoteScopeVis.get(qScopeIdLower);
      if (prevVis !== undefined && prevVis !== q.visibility) {
        throw new ValidationError(
          `Permitted quotes contain conflicting visibilities for scopeId '${q.scopeId}'`,
          { code: "ARCHIVE_INVALID_MANIFEST" },
        );
      }
      seenQuoteScopeVis.set(qScopeIdLower, q.visibility);
    }
  }
}

function buildWealthRecoveryInstructions(): ExportWealthRecoveryInstructionsDto {
  return {
    docPath: "docs/self-hosting.md",
    summary:
      "Commercial market data series (e.g. twelve_data, coingecko, metalpriceapi) are omitted from exports per provider licensing terms. Re-hydrate missing prices in your target instance using your own BYOK API keys or controlled CSV import.",
    csvImportEndpoint: "/api/v1/quotes/import-csv",
    csvHeader: "day,instrument,currency,price,basis",
    steps: [
      "Review manifest.wealth.nonRedistributableSeries to identify omitted commercial instruments and date spans.",
      "Option A (BYOK API keys): Configure your own provider API credentials on the target self-hosted instance and run market quote backfill for the recorded date ranges.",
      "Option B (CSV upload): Export or prepare historical EOD prices under your own rights with header `day,instrument,currency,price,basis` and upload via POST /api/v1/quotes/import-csv.",
      "Run POST /api/v1/net-worth/backfill with publish=true to reconstruct active daily net-worth series.",
    ],
  };
}

async function collectWealthManifestV1(
  client: ScopeClient,
  workspaceRow: WorkspaceMetaRow,
  scopeIds: readonly string[],
  view: View,
  documentsIncluded: boolean,
): Promise<ExportWealthManifestV1Dto> {
  const baseCurrency = normalizeCurrency(workspaceRow.base_currency);
  const countryUpper = workspaceRow.country.trim().toUpperCase();
  const enabledModules = normalizeEnabledModules(workspaceRow.enabled_modules);
  const uiPreferences = normalizeExportUiPreferences(workspaceRow.ui_preferences);

  const recoveryInstructions = buildWealthRecoveryInstructions();
  const extensions = buildWealthM3v2Extension(documentsIncluded);

  if (scopeIds.length === 0) {
    return {
      version: WEALTH_MANIFEST_VERSION,
      view,
      baseCurrency,
      country: countryUpper,
      timezone: workspaceRow.timezone,
      enabledModules,
      uiPreferences,
      wealthPeriod: { from: null, to: null, dayCount: 0 },
      referenceCatalog: {
        instruments: [],
        issueTerms: [],
        contributionLimits: [],
        macroObservations: [],
        permittedQuotes: [],
        permittedFxQuotes: [],
      },
      nonRedistributableSeries: [],
      recoveryInstructions,
      extensions,
    };
  }

  // Run all metadata queries sequentially on the single ScopeClient (zero Promise.all on one tx)
  const instRes = await client.query<{
    id: string;
    symbol: string;
    mic: string | null;
    isin: string | null;
    kind: string;
    currency: string;
    scale: number;
    name: string;
  }>(
    `SELECT DISTINCT i.id, i.symbol, i.mic, i.isin, i.kind, i.currency, i.scale, i.name
     FROM public.instruments i
     WHERE i.id IN (
       SELECT t.instrument_id
       FROM public.trades t
       WHERE t.scope_id = ANY($1::uuid[])
         AND t.instrument_id IS NOT NULL
       UNION
       SELECT d.instrument_id
       FROM public.dividends d
       WHERE d.scope_id = ANY($1::uuid[])
         AND d.instrument_id IS NOT NULL
       UNION
       SELECT oc.instrument_id
       FROM public.oki_classifications oc
       WHERE oc.scope_id = ANY($1::uuid[])
         AND oc.instrument_id IS NOT NULL
       UNION
       SELECT pt.instrument_id
       FROM public.plan_targets pt
       WHERE pt.scope_id = ANY($1::uuid[])
         AND pt.instrument_id IS NOT NULL
       UNION
       SELECT bo.instrument_id
       FROM public.broker_observations bo
       WHERE bo.scope_id = ANY($1::uuid[])
         AND bo.instrument_id IS NOT NULL
     )
     ORDER BY i.symbol ASC, i.id ASC`,
    [scopeIds],
  );
  const instruments: ExportInstrumentRefDto[] = instRes.rows.map((r) => ({
    id: r.id,
    symbol: r.symbol,
    mic: r.mic,
    isin: r.isin,
    kind: r.kind,
    currency: r.currency.toUpperCase(),
    scale: Number(r.scale),
    name: r.name,
  }));

  const cryptoRes = await client.query<{
    coingecko_id: string;
    symbol: string | null;
  }>(
    `SELECT DISTINCT LOWER(TRIM(coingecko_id)) AS coingecko_id, NULL::text AS symbol
     FROM public.crypto_addresses
     WHERE scope_id = ANY($1::uuid[])
     UNION
     SELECT DISTINCT LOWER(TRIM(coingecko_id)) AS coingecko_id, UPPER(TRIM(symbol)) AS symbol
     FROM public.crypto_manual_positions
     WHERE scope_id = ANY($1::uuid[])`,
    [scopeIds],
  );

  const metalRes = await client.query<{ metal_code: string }>(
    `SELECT DISTINCT UPPER(TRIM(metal_code)) AS metal_code
     FROM public.metal_lots
     WHERE scope_id = ANY($1::uuid[])`,
    [scopeIds],
  );

  const candidateKeySet = new Set<string>();
  for (const inst of instruments) {
    for (const k of buildInstrumentCandidateKeys(inst)) {
      candidateKeySet.add(k);
    }
  }
  for (const cr of cryptoRes.rows) {
    if (cr.coingecko_id) {
      candidateKeySet.add(`crypto:${cr.coingecko_id}`);
      candidateKeySet.add(cr.coingecko_id);
    }
    if (cr.symbol) {
      candidateKeySet.add(`crypto:${cr.symbol.toLowerCase()}`);
      candidateKeySet.add(cr.symbol);
    }
  }
  for (const ml of metalRes.rows) {
    if (ml.metal_code) {
      candidateKeySet.add(`metal:${ml.metal_code}`);
      candidateKeySet.add(ml.metal_code);
      if (ml.metal_code === "XAU") {
        candidateKeySet.add("goldPL:XAU");
      }
    }
  }
  const candidateKeys = [...candidateKeySet].sort();

  const currencyRes = await client.query<{ currency: string }>(
    `SELECT DISTINCT UPPER(TRIM(currency)) AS currency
     FROM (
       SELECT currency FROM public.accounts WHERE scope_id = ANY($1::uuid[])
       UNION
       SELECT currency FROM public.properties WHERE scope_id = ANY($1::uuid[])
       UNION
       SELECT currency FROM public.appraisals WHERE scope_id = ANY($1::uuid[])
       UNION
       SELECT currency FROM public.loans WHERE scope_id = ANY($1::uuid[])
       UNION
       SELECT currency FROM public.personal_loans WHERE scope_id = ANY($1::uuid[])
       UNION
       SELECT cost_currency AS currency FROM public.metal_lots WHERE scope_id = ANY($1::uuid[])
       UNION
       SELECT gross_currency AS currency FROM public.trades WHERE scope_id = ANY($1::uuid[]) AND gross_currency IS NOT NULL
       UNION
       SELECT cost_basis_currency AS currency FROM public.crypto_manual_positions WHERE scope_id = ANY($1::uuid[]) AND cost_basis_currency IS NOT NULL
       UNION
       SELECT currency FROM public.oki_cash_events WHERE scope_id = ANY($1::uuid[])
     ) c
     WHERE currency IS NOT NULL`,
    [scopeIds],
  );
  const currencySet = new Set<string>([baseCurrency]);
  for (const row of currencyRes.rows) {
    if (/^[A-Z]{3}$/.test(row.currency)) currencySet.add(row.currency);
  }
  for (const inst of instruments) {
    if (/^[A-Z]{3}$/.test(inst.currency)) currencySet.add(inst.currency);
  }
  const plnNeedRes = await client.query<{ needs_pln: boolean }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM public.bond_positions WHERE scope_id = ANY($1::uuid[])
       )
       OR EXISTS (
         SELECT 1 FROM public.oki_accounts WHERE scope_id = ANY($1::uuid[])
       )
     ) AS needs_pln`,
    [scopeIds],
  );
  if (plnNeedRes.rows[0]?.needs_pln && baseCurrency !== "PLN") {
    currencySet.add("PLN");
  }

  const permittedQuotes: ExportPermittedQuoteRefDto[] = [];
  if (candidateKeys.length > 0) {
    const pubQuotesRes = await client.query<{
      source: string;
      instrument: string;
      mic: string;
      currency: string;
      effective_day: Date | string;
      basis: string;
      interval: string;
      value_n: string;
      value_d: string;
      revision: number;
      quoted_at: Date | string;
    }>(
      `SELECT source, instrument, mic, currency, effective_day, basis, interval,
              value_n::text AS value_n, value_d::text AS value_d,
              revision, quoted_at
       FROM public.market_quotes
       WHERE interval = '1day'
         AND is_current = true
         AND instrument = ANY($1::text[])
         AND (
           basis = 'raw'
           OR (basis = 'fixing' AND (instrument LIKE 'goldPL:%' OR source = 'nbp:gold'))
         )
         AND ${REDISTRIBUTABLE_SOURCE_SQL}
       ORDER BY effective_day ASC, (currency = $2::text) DESC, revision ASC, quoted_at ASC`,
      [candidateKeys, baseCurrency],
    );
    for (const q of pubQuotesRes.rows) {
      const ccy = q.currency.toUpperCase();
      if (/^[A-Z]{3}$/.test(ccy)) currencySet.add(ccy);
      const unit = inferMarketQuoteUnit({
        instrument: q.instrument,
        source: q.source,
        mic: q.mic,
      });
      permittedQuotes.push({
        scope: "public",
        source: q.source,
        instrument: q.instrument,
        mic: q.mic,
        currency: ccy,
        effectiveDay: formatDayValue(q.effective_day),
        basis: q.basis,
        interval: q.interval,
        valueN: q.value_n,
        valueD: q.value_d,
        ...(unit ? { unit } : {}),
        revision: Number(q.revision),
        quotedAt: formatInstantValue(q.quoted_at),
      });
    }
  }

  const byokPubRes = await client.query<{
    scope_id: string;
    visibility: "private" | "shared";
    source: string;
    instrument: string;
    mic: string;
    currency: string;
    effective_day: Date | string;
    basis: string;
    interval: string;
    value_n: string;
    value_d: string;
    quote_revision: number;
    quoted_at: Date | string;
  }>(
    `SELECT scope_id, visibility, source, instrument, mic, currency, effective_day, basis, interval,
            value_n::text AS value_n, value_d::text AS value_d,
            quote_revision, quoted_at
     FROM public.byok_market_quotes
     WHERE scope_id = ANY($1::uuid[])
       AND interval = '1day'
       AND is_current = true
       AND (
         basis = 'raw'
         OR (basis = 'fixing' AND (instrument LIKE 'goldPL:%' OR source = 'nbp:gold'))
       )
       AND ${REDISTRIBUTABLE_SOURCE_SQL}
     ORDER BY effective_day ASC, (currency = $2::text) DESC, quote_revision ASC, quoted_at ASC`,
    [scopeIds, baseCurrency],
  );
  for (const q of byokPubRes.rows) {
    const ccy = q.currency.toUpperCase();
    if (/^[A-Z]{3}$/.test(ccy)) currencySet.add(ccy);
    const unit = inferMarketQuoteUnit({
      instrument: q.instrument,
      source: q.source,
      mic: q.mic,
    });
    permittedQuotes.push({
      scope: "byok",
      scopeId: q.scope_id,
      visibility: q.visibility,
      source: q.source,
      instrument: q.instrument,
      mic: q.mic,
      currency: ccy,
      effectiveDay: formatDayValue(q.effective_day),
      basis: q.basis,
      interval: q.interval,
      valueN: q.value_n,
      valueD: q.value_d,
      ...(unit ? { unit } : {}),
      revision: Number(q.quote_revision),
      quotedAt: formatInstantValue(q.quoted_at),
    });
  }

  const relevantCurrencies = [...currencySet];
  const fxRes = await client.query<{
    source: string;
    instrument: string;
    currency: string;
    effective_day: Date | string;
    basis: string;
    value_n: string;
    value_d: string;
    table_number: string | null;
    quoted_at: Date | string;
  }>(
    `SELECT source, instrument, currency, effective_day, basis,
            value_n::text AS value_n, value_d::text AS value_d,
            table_number, quoted_at
     FROM public.market_quotes
     WHERE is_current = true
       AND interval = '1day'
       AND basis IN ('fixing', 'raw', 'midpoint')
       AND ${REDISTRIBUTABLE_SOURCE_SQL}
       AND (
         (
           instrument LIKE '%/%'
           AND SPLIT_PART(instrument, '/', 1) = ANY($1::text[])
           AND SPLIT_PART(instrument, '/', 2) = ANY($1::text[])
         )
         OR (
           instrument = ANY($1::text[])
           AND UPPER(currency) = ANY($1::text[])
           AND instrument <> UPPER(currency)
         )
       )
     ORDER BY effective_day ASC, (basis = 'fixing') DESC, revision ASC, quoted_at ASC`,
    [relevantCurrencies],
  );
  const permittedFxQuotes: ExportPermittedFxQuoteRefDto[] = fxRes.rows.map(
    (r) => ({
      source: r.source,
      instrument: r.instrument,
      currency: r.currency.toUpperCase(),
      effectiveDay: formatDayValue(r.effective_day),
      basis: r.basis,
      valueN: r.value_n,
      valueD: r.value_d,
      tableNumber: r.table_number,
      quotedAt: formatInstantValue(r.quoted_at),
    }),
  );

  // Commercial non-redistributable series: aggregate IDENTIFIERS ONLY (never select value_n/value_d)
  const nonRedistributableMap = new Map<
    string,
    ExportNonRedistributableSeriesDto
  >();
  const addNonRedistributableAgg = (row: {
    instrument: string;
    source: string;
    currency: string;
    exchange: string | null;
    interval: string;
    license_tier: string;
    from_day: Date | string;
    to_day: Date | string;
    sample_count: number;
  }) => {
    const key = `${row.source}|${row.instrument}|${row.currency}|${row.exchange ?? ""}|${row.interval}|${row.license_tier}`;
    const fromDay = formatDayValue(row.from_day);
    const toDay = formatDayValue(row.to_day);
    const existing = nonRedistributableMap.get(key);
    if (!existing) {
      nonRedistributableMap.set(key, {
        instrumentKey: row.instrument,
        source: row.source,
        currency: row.currency.toUpperCase(),
        exchange: row.exchange,
        interval: row.interval,
        licenseTier: row.license_tier,
        fromDay,
        toDay,
        sampleCount: Number(row.sample_count),
        redistributable: false,
      });
    } else {
      nonRedistributableMap.set(key, {
        ...existing,
        fromDay: fromDay < existing.fromDay ? fromDay : existing.fromDay,
        toDay: toDay > existing.toDay ? toDay : existing.toDay,
        sampleCount: existing.sampleCount + Number(row.sample_count),
      });
    }
  };

  if (candidateKeys.length > 0) {
    const nrPubRes = await client.query<{
      instrument: string;
      source: string;
      currency: string;
      exchange: string | null;
      interval: string;
      license_tier: string;
      from_day: Date | string;
      to_day: Date | string;
      sample_count: number;
    }>(
      `SELECT instrument, source, currency, NULLIF(mic, '') AS exchange,
              interval, license_tier,
              MIN(effective_day) AS from_day, MAX(effective_day) AS to_day,
              COUNT(*)::integer AS sample_count
       FROM public.market_quotes
       WHERE instrument = ANY($1::text[])
         AND NOT ${REDISTRIBUTABLE_SOURCE_SQL}
       GROUP BY instrument, source, currency, mic, interval, license_tier
       ORDER BY source ASC, instrument ASC`,
      [candidateKeys],
    );
    for (const row of nrPubRes.rows) {
      addNonRedistributableAgg(row);
    }
  }

  const nrByokRes = await client.query<{
    instrument: string;
    source: string;
    currency: string;
    exchange: string | null;
    interval: string;
    license_tier: string;
    from_day: Date | string;
    to_day: Date | string;
    sample_count: number;
  }>(
    `SELECT instrument, source, currency, NULLIF(mic, '') AS exchange,
            interval, license_tier,
            MIN(effective_day) AS from_day, MAX(effective_day) AS to_day,
            COUNT(*)::integer AS sample_count
     FROM public.byok_market_quotes
     WHERE scope_id = ANY($1::uuid[])
       AND NOT ${REDISTRIBUTABLE_SOURCE_SQL}
     GROUP BY instrument, source, currency, mic, interval, license_tier
     ORDER BY source ASC, instrument ASC`,
    [scopeIds],
  );
  for (const row of nrByokRes.rows) {
    addNonRedistributableAgg(row);
  }

  const issueTermsRes = await client.query<{
    series: string;
    country: string;
    family: string;
    terms: Record<string, unknown>;
    source_url: string;
    letter_ref: string;
    version: string;
  }>(
    `SELECT DISTINCT it.series, it.country, it.family, it.terms, it.source_url, it.letter_ref, it.version
     FROM public.issue_terms it
     WHERE it.series IN (
       SELECT DISTINCT bp.series
       FROM public.bond_positions bp
       WHERE bp.scope_id = ANY($1::uuid[])
     )
     ORDER BY it.series ASC`,
    [scopeIds],
  );
  const issueTerms: ExportBondIssueTermRefDto[] = issueTermsRes.rows.map(
    (row) => {
      const t = row.terms ?? {};
      const er =
        t.earlyRedemption && typeof t.earlyRedemption === "object"
          ? (t.earlyRedemption as Record<string, unknown>)
          : {};
      return {
        series: row.series,
        country: row.country.toUpperCase(),
        family: row.family,
        nominalMinor: String(t.nominalMinor ?? "10000"),
        currency: String(t.currency ?? "PLN").toUpperCase(),
        termMonths: Number(t.termMonths ?? 1),
        periodMonths: Number(t.periodMonths ?? 1),
        firstPeriodRateBps: Number(t.firstPeriodRateBps ?? 0),
        indexKind: String(t.indexKind ?? "fixed"),
        marginBps: Number(t.marginBps ?? 0),
        minRateBps: Number(t.minRateBps ?? 0),
        ...(t.cpiDeflationFloorBps !== undefined
          ? { cpiDeflationFloorBps: Number(t.cpiDeflationFloorBps) }
          : {}),
        ...(t.cpiLagMonths !== undefined
          ? { cpiLagMonths: Number(t.cpiLagMonths) }
          : {}),
        ...(typeof t.dayCountBasis === "string"
          ? { dayCountBasis: t.dayCountBasis }
          : {}),
        payoutMode: String(t.payoutMode ?? "maturity"),
        earlyRedemption: {
          allowed: Boolean(er.allowed),
          ...(er.forfeitInterest !== undefined
            ? { forfeitInterest: Boolean(er.forfeitInterest) }
            : {}),
          feeMinorPerUnit: String(er.feeMinorPerUnit ?? "0"),
          ...(er.minHoldDays !== undefined
            ? { minHoldDays: Number(er.minHoldDays) }
            : {}),
          ...(er.cutoffDaysBeforeMaturity !== undefined
            ? { cutoffDaysBeforeMaturity: Number(er.cutoffDaysBeforeMaturity) }
            : {}),
          ...(er.settlementBusinessDays !== undefined
            ? { settlementBusinessDays: Number(er.settlementBusinessDays) }
            : {}),
          ...(er.capFeeAtAccrued !== undefined
            ? { capFeeAtAccrued: Boolean(er.capFeeAtAccrued) }
            : {}),
        },
        saleStartOn: formatDayValue(String(t.saleStartOn ?? "2020-01-01")),
        saleEndOn: formatDayValue(String(t.saleEndOn ?? "2099-12-31")),
        sourceUrl: row.source_url,
        letterRef: row.letter_ref,
        version: row.version,
      };
    },
  );

  const limitsRes = await client.query<{
    country: string;
    year: number;
    kind: string;
    employment_profile: string;
    allowed_minor: string | null;
    rate_bps: number | null;
    currency: string;
    source: string;
    effective_from: Date | string;
    version: number;
  }>(
    `SELECT country, year, kind, employment_profile,
            allowed_minor::text AS allowed_minor, rate_bps,
            currency, source, effective_from, version
     FROM public.contribution_limits
     WHERE UPPER(country) = $1::text
     ORDER BY year ASC, kind ASC, employment_profile ASC, version DESC`,
    [countryUpper],
  );
  const contributionLimits: ExportContributionLimitRefDto[] = limitsRes.rows.map(
    (r) => ({
      country: r.country.toUpperCase(),
      year: Number(r.year),
      kind: r.kind,
      employmentProfile: r.employment_profile,
      allowedMinor: r.allowed_minor,
      rateBps: r.rate_bps !== null ? Number(r.rate_bps) : null,
      currency: r.currency.toUpperCase(),
      source: r.source,
      effectiveFrom: formatDayValue(r.effective_from),
      version: Number(r.version),
    }),
  );

  const macroRes = await client.query<{
    country: string;
    series_kind: string;
    period: string;
    published_day: string;
    effective_from: Date | string;
    value_n: string;
    value_d: string;
    value_bps: string;
    source: string;
    source_url: string | null;
    revision: number;
    is_current: boolean;
  }>(
    `SELECT country, series_kind, period,
            to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS published_day,
            effective_from,
            value_n::text AS value_n,
            value_d::text AS value_d,
            value_bps::text AS value_bps,
            source, source_url, revision, is_current
     FROM public.macro_series
     WHERE UPPER(country) = $1::text
       AND ${REDISTRIBUTABLE_SOURCE_SQL}
     ORDER BY series_kind ASC, period ASC, source ASC, revision ASC`,
    [countryUpper],
  );
  const macroObservations: ExportMacroObservationRefDto[] = macroRes.rows.map(
    (r) => ({
      country: r.country.toUpperCase(),
      seriesKind: r.series_kind,
      period: r.period,
      publishedAt: assertIsoDay(r.published_day),
      effectiveFrom: formatDayValue(r.effective_from),
      valueN: r.value_n,
      valueD: r.value_d,
      valueBps: r.value_bps,
      source: r.source,
      sourceUrl: r.source_url,
      revision: Number(r.revision),
      isCurrent: Boolean(r.is_current),
    }),
  );

  const periodRes = await client.query<{
    min_day: Date | string | null;
    max_day: Date | string | null;
    day_count: number;
  }>(
    `SELECT MIN(wd.day) AS min_day,
            MAX(wd.day) AS max_day,
            COUNT(DISTINCT wd.day)::integer AS day_count
     FROM public.wealth_days wd
     JOIN public.valuation_runs vr
       ON vr.id = wd.run_id
     WHERE wd.scope_id = ANY($1::uuid[])
       AND vr.is_active = true`,
    [scopeIds],
  );
  const periodRow = periodRes.rows[0];
  const fromPeriod =
    periodRow?.min_day !== null && periodRow?.min_day !== undefined
      ? formatDayValue(periodRow.min_day)
      : null;
  const toPeriod =
    periodRow?.max_day !== null && periodRow?.max_day !== undefined
      ? formatDayValue(periodRow.max_day)
      : null;

  return {
    version: WEALTH_MANIFEST_VERSION,
    view,
    baseCurrency,
    country: countryUpper,
    timezone: workspaceRow.timezone,
    enabledModules,
    uiPreferences,
    wealthPeriod: {
      from: fromPeriod,
      to: toPeriod,
      dayCount: Number(periodRow?.day_count ?? 0),
    },
    referenceCatalog: {
      instruments,
      issueTerms,
      contributionLimits,
      macroObservations,
      permittedQuotes,
      permittedFxQuotes,
    },
    nonRedistributableSeries: [...nonRedistributableMap.values()],
    recoveryInstructions,
    extensions,
  };
}

function normalizeEnabledModules(raw: unknown): ModuleKey[] {
  if (!Array.isArray(raw)) return [];
  const out: ModuleKey[] = [];
  const seen = new Set<ModuleKey>();
  for (const item of raw) {
    if (isModuleKey(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function sanitizeExportRowValue(
  tableName: string,
  colName: string,
  value: unknown,
  row: Record<string, unknown>,
): unknown {
  if (tableName === "broker_connections" && colName === "status") {
    return "revoked";
  }
  if (tableName === "broker_accounts" && colName === "active") {
    return false;
  }
  if (tableName === "broker_accounts" && colName === "remote_ref") {
    const idPrefix = String(row.id ?? "acct").slice(0, 8);
    return `redacted:${idPrefix}`;
  }
  return value;
}

async function streamTableCsvEntry(
  zipWriter: ZipWriter<unknown>,
  client: ScopeClient,
  table: ExportTableDef,
  scopeIds: readonly Id[],
  batchSize: number,
  checkEpoch: () => Promise<void>,
): Promise<ExportManifestFileDto> {
  const filename = assertSafeEntryName(`${table.tableName}.csv`);
  const sql = buildSelectSql(table);
  const columnNames = table.columns.map((c) => c.name);
  const hasher = crypto.createHash("sha256");
  let totalBytes = 0;
  let totalRows = 0;
  let headerWritten = false;
  let cursorCreatedAt: string | null = null;
  let cursorId: string | null = null;
  let batchIndex = 0;

  const entryStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (batchIndex > 0) {
          await checkEpoch();
        }
        const res = await client.query<Record<string, unknown>>(sql, [
          cursorCreatedAt,
          cursorId,
          batchSize,
          [...scopeIds],
        ]);
        const rows = res.rows;

        if (rows.length === 0) {
          if (!headerWritten) {
            const headerChunk = Buffer.from(
              stringifyCsvSync([], {
                header: true,
                columns: columnNames,
                record_delimiter: "\n",
                bom: false,
              }),
              "utf8",
            );
            hasher.update(headerChunk);
            totalBytes += headerChunk.byteLength;
            headerWritten = true;
            controller.enqueue(new Uint8Array(headerChunk));
          }
          controller.close();
          return;
        }

        const formattedRows = rows.map((row) =>
          table.columns.map((col) =>
            formatCsvCell(
              col,
              sanitizeExportRowValue(table.tableName, col.name, row[col.name], row),
            ),
          ),
        );
        const csvText = stringifyCsvSync(formattedRows, {
          header: !headerWritten,
          columns: columnNames,
          record_delimiter: "\n",
          bom: false,
        });
        headerWritten = true;
        batchIndex += 1;
        totalRows += rows.length;

        const lastRow = rows[rows.length - 1]!;
        cursorCreatedAt = String(lastRow.__cursor_created_at);
        cursorId = String(lastRow.id);

        const chunk = Buffer.from(csvText, "utf8");
        hasher.update(chunk);
        totalBytes += chunk.byteLength;
        controller.enqueue(new Uint8Array(chunk));

        if (rows.length < batchSize) {
          controller.close();
        }
      } catch (err) {
        controller.error(err);
      }
    },
  });

  await zipWriter.add(filename, entryStream, { level: 6 });

  return {
    path: filename,
    sha256: hasher.digest("hex"),
    bytes: totalBytes,
    rows: totalRows,
  };
}

async function streamTableJsonEntry(
  zipWriter: ZipWriter<unknown>,
  client: ScopeClient,
  table: ExportTableDef,
  scopeIds: readonly Id[],
  batchSize: number,
  checkEpoch: () => Promise<void>,
): Promise<ExportManifestFileDto> {
  const filename = assertSafeEntryName(`${table.tableName}.json`);
  const sql = buildSelectSql(table);
  const hasher = crypto.createHash("sha256");
  let totalBytes = 0;
  let totalRows = 0;
  let started = false;
  let finished = false;
  let cursorCreatedAt: string | null = null;
  let cursorId: string | null = null;
  let batchIndex = 0;

  const entryStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (finished) {
          controller.close();
          return;
        }
        if (batchIndex > 0) {
          await checkEpoch();
        }
        const res = await client.query<Record<string, unknown>>(sql, [
          cursorCreatedAt,
          cursorId,
          batchSize,
          [...scopeIds],
        ]);
        const rows = res.rows;

        if (rows.length === 0) {
          const text = started ? "\n]\n" : "[]\n";
          const buf = Buffer.from(text, "utf8");
          hasher.update(buf);
          totalBytes += buf.byteLength;
          finished = true;
          controller.enqueue(new Uint8Array(buf));
          controller.close();
          return;
        }

        const serializedRecords: string[] = [];
        for (const row of rows) {
          const obj: Record<string, unknown> = {};
          for (const col of table.columns) {
            obj[col.name] = formatJsonValue(
              col,
              sanitizeExportRowValue(table.tableName, col.name, row[col.name], row),
            );
          }
          serializedRecords.push(JSON.stringify(obj));
        }

        const prefix = started ? ",\n" : "[\n";
        const suffix = rows.length < batchSize ? "\n]\n" : "";
        const chunkText = `${prefix}${serializedRecords.join(",\n")}${suffix}`;
        started = true;
        batchIndex += 1;
        totalRows += rows.length;

        const lastRow = rows[rows.length - 1]!;
        cursorCreatedAt = String(lastRow.__cursor_created_at);
        cursorId = String(lastRow.id);

        const buf = Buffer.from(chunkText, "utf8");
        hasher.update(buf);
        totalBytes += buf.byteLength;
        controller.enqueue(new Uint8Array(buf));

        if (rows.length < batchSize) {
          finished = true;
          controller.close();
        }
      } catch (err) {
        controller.error(err);
      }
    },
  });

  await zipWriter.add(filename, entryStream, { level: 6 });

  return {
    path: filename,
    sha256: hasher.digest("hex"),
    bytes: totalBytes,
    rows: totalRows,
  };
}

async function streamVerifiedDocumentsIntoZip(params: {
  readonly zipWriter: ZipWriter<unknown>;
  readonly client: ScopeClient;
  readonly scopeIds: readonly Id[];
  readonly checkEpoch: () => Promise<void>;
  readonly keyring?: KekKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly documentBufferDir?: string;
}): Promise<{
  readonly documentsIncluded: boolean;
  readonly files: readonly ExportManifestFileDto[];
}> {
  if (params.scopeIds.length === 0) {
    return { documentsIncluded: false, files: [] };
  }

  const docsRes = await params.client.query<DocumentDbRow>(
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
       status, staging_state, storage_backend, storage_key,
       cipher_size_bytes::text AS cipher_size_bytes,
       plain_sha256,
       wrapped_file_key, wrap_nonce, wrap_tag,
       content_nonce, content_tag,
       key_version, version,
       created_at, updated_at, deleted_at,
       revision::text AS revision
     FROM public.documents
     WHERE scope_id = ANY($1::uuid[])
       AND status = 'ready'
       AND deleted_at IS NULL
       AND staging_state = 'committed'
     ORDER BY created_at ASC, id ASC`,
    [[...params.scopeIds]],
  );

  if (docsRes.rows.length === 0) {
    return { documentsIncluded: false, files: [] };
  }

  const storage = resolveDocumentStorageBackend(params.documentStorage);
  const txLike = Object.assign(
    createDrizzleDb(params.client as unknown as pg.PoolClient),
    { client: params.client },
  ) as unknown as Tx;

  const addedFiles: ExportManifestFileDto[] = [];
  const docManifestItems: ExportDocumentManifestItemDto[] = [];

  for (const row of docsRes.rows) {
    await params.checkEpoch();

    const fileKey = await unwrapDocumentFileKey(txLike, row, {
      ...(params.keyring ? { keyring: params.keyring } : {}),
    });

    let prepared: Awaited<ReturnType<typeof verifyAndPrepareDocumentDecryption>>;
    try {
      prepared = await verifyAndPrepareDocumentDecryption({
        row,
        fileKey,
        storage,
        ...(params.documentBufferDir
          ? { bufferDir: params.documentBufferDir }
          : {}),
        onAfterPass1BeforePass2: params.checkEpoch,
      });
    } finally {
      fileKey.fill(0);
    }

    const ext = row.mime_type === "application/pdf" ? "pdf" : "webp";
    const zipPath = assertSafeEntryName(
      `documents/${row.id.toLowerCase()}.${ext}`,
    );

    const hasher = crypto.createHash("sha256");
    let totalBytes = 0;

    try {
      const iterator = prepared.stream[Symbol.asyncIterator]();
      const webStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await iterator.next();
            if (next.done) {
              controller.close();
              return;
            }
            const chunk = Buffer.isBuffer(next.value)
              ? next.value
              : Buffer.from(next.value as Uint8Array);
            hasher.update(chunk);
            totalBytes += chunk.byteLength;
            controller.enqueue(new Uint8Array(chunk));
          } catch (err) {
            controller.error(err);
          }
        },
        async cancel() {
          prepared.stream.destroy();
          await prepared.cleanup();
        },
      });

      await params.zipWriter.add(zipPath, webStream, { level: 0 });
    } finally {
      await prepared.cleanup();
    }

    const entrySha256 = hasher.digest("hex");
    if (entrySha256 !== prepared.sha256Hex || totalBytes !== prepared.sizeBytes) {
      throw new Error(
        `Decrypted document '${row.id}' digest mismatch while writing export ZIP`,
      );
    }

    addedFiles.push({
      path: zipPath,
      sha256: entrySha256,
      bytes: totalBytes,
      rows: 1,
    });

    const createdAtIso =
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(String(row.created_at)).toISOString();

    docManifestItems.push(
      validateOutput(ExportDocumentManifestItemSchema, {
        id: row.id,
        scopeId: row.scope_id,
        visibility: row.visibility,
        docType: row.doc_type,
        mimeType: row.mime_type,
        plainSizeBytes: Number(row.plain_size_bytes),
        width: row.width !== null ? Number(row.width) : null,
        height: row.height !== null ? Number(row.height) : null,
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
        originalFilename: row.original_filename ?? null,
        assetId: row.asset_id ?? null,
        plainSha256Hex: prepared.sha256Hex,
        createdAt: createdAtIso,
        zipPath,
      }),
    );
  }

  await params.checkEpoch();
  const docsJsonBytes = Buffer.from(
    `${JSON.stringify(docManifestItems, null, 2)}\n`,
    "utf8",
  );
  const docsJsonSha = crypto
    .createHash("sha256")
    .update(docsJsonBytes)
    .digest("hex");
  const docsJsonStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(docsJsonBytes));
      controller.close();
    },
  });
  await params.zipWriter.add(
    assertSafeEntryName("documents.json"),
    docsJsonStream,
    { level: 6 },
  );

  addedFiles.unshift({
    path: "documents.json",
    sha256: docsJsonSha,
    bytes: docsJsonBytes.byteLength,
    rows: docManifestItems.length,
  });

  return { documentsIncluded: true, files: addedFiles };
}

/**
 * Streams a complete, consistent, caller-visible portable ZIP archive under
 * `REPEATABLE READ READ ONLY` + `FORCE RLS` (`tresorium_app`), with live
 * out-of-snapshot membership epoch verification before every table, batch,
 * and decrypted document.
 */
export function exportAll(
  ctx: Ctx,
  options: ExportAllOptions = {},
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      return exportAllGenerator(ctx, options);
    },
  };
}

async function* exportAllGenerator(
  ctx: Ctx,
  options: ExportAllOptions,
): AsyncGenerator<Uint8Array, void, undefined> {
  if (
    !ctx ||
    !isUuid(ctx.workspace_id) ||
    !isUuid(ctx.user_id) ||
    !isRole(ctx.role)
  ) {
    throw new ForbiddenError("Invalid workspace scope context", {
      code: "INVALID_SCOPE_CONTEXT",
    });
  }

  const view: View = parseViewParam(options.view, DEFAULT_VIEW);
  const batchSize = Math.min(
    MAX_BATCH_SIZE,
    Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_BATCH_SIZE)),
  );
  const exportedAt = options.exportedAt ?? new Date();
  const auditAction = options.auditAction ?? AUDIT_ACTIONS.EXPORT_GENERATE;
  const auditIp = sanitizeAuditIp(options.auditIp);
  const auditUserAgent = sanitizeAuditUserAgent(options.auditUserAgent);
  const useBootstrapPool =
    options.bootstrapDb !== undefined ||
    options.useBootstrapPool === true ||
    (options.useBootstrapPool !== false && options.pool === undefined);
  const auditTarget = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    auditEnabled: options.auditEnabled === true,
  };
  const pool = options.pool ?? (await getDefaultScopePool());
  const dedicatedLiveClient =
    !options.bootstrapDb && !useBootstrapPool
      ? await openDedicatedLiveClientIfNeeded(pool)
      : null;

  try {
    // Step 1: Initial live membership & epoch check strictly OUTSIDE REPEATABLE READ
    const initialLive = await resolveLiveMembershipEpoch(ctx, pool, {
      ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
      useBootstrapPool,
      liveClient: dedicatedLiveClient,
    });
    if (!initialLive || initialLive.role !== ctx.role) {
      await safeAuditExport(auditTarget, {
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.EXPORT_ABORTED,
        result: "denied",
        ip: auditIp,
        userAgent: auditUserAgent,
      });
      throw new ForbiddenError(
        "Active workspace membership verification failed before export",
        { code: "FORBIDDEN_SCOPE_CONTEXT" },
      );
    }
    const initialEpoch = initialLive.epoch;
    const initialGuardianFingerprint =
      await resolveLiveAllowanceGuardianFingerprint(ctx, pool, {
        ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
        useBootstrapPool,
        liveClient: dedicatedLiveClient,
      });
  if (initialGuardianFingerprint === null) {
    await safeAuditExport(auditTarget, {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.EXPORT_ABORTED,
      result: "denied",
      ip: auditIp,
      userAgent: auditUserAgent,
    });
    throw new ForbiddenError(
      "Active guardian authorization verification failed before export",
      { code: "FORBIDDEN_SCOPE_CONTEXT" },
    );
  }

  // Step 2: Open consistent REPEATABLE READ READ ONLY transaction under tresorium_app RLS
  const client = await pool.connect();
  let inTransaction = false;
  let destroyClient = false;

  let workspaceRow: WorkspaceMetaRow;
  let scopeIds: Id[];
  try {
    await client.query(
      "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    inTransaction = true;
    await client.query("SET LOCAL ROLE tresorium_app");
    await client.query(
      "SELECT pg_catalog.set_config('app.workspace_id', $1, true), pg_catalog.set_config('app.user_id', $2, true), pg_catalog.set_config('app.role', $3, true), pg_catalog.set_config('app.bypass_rls', 'off', true)",
      [ctx.workspace_id, ctx.user_id, ctx.role],
    );

    const verifyRes = await client.query<{ ok: boolean | null }>(
      "SELECT app_rls.verify_context(ARRAY['owner', 'member', 'viewer']) AS ok",
    );
    if (verifyRes.rows[0]?.ok !== true) {
      throw new ForbiddenError(
        "Active workspace membership and role verification failed",
        { code: "FORBIDDEN_SCOPE_CONTEXT" },
      );
    }

    // Verify REPEATABLE READ snapshot matches initial live guardian authorization
    // so revocation between Step 1 and Step 2 cannot slip into the snapshot (I4).
    const snapGuardianRes = await client.query<{ fp: string | null }>(
      `SELECT CASE
         WHEN pg_catalog.to_regprocedure('app_rls.live_allowance_guardian_fingerprint()') IS NOT NULL
         THEN app_rls.live_allowance_guardian_fingerprint()
         ELSE ''
       END AS fp`,
    );
    if ((snapGuardianRes.rows[0]?.fp ?? null) !== initialGuardianFingerprint) {
      throw new UnauthorizedError(
        "Guardian authorization changed before export snapshot started",
        { code: "GUARDIAN_ACCESS_CHANGED" },
      );
    }

    const wsRes = await client.query<WorkspaceMetaRow>(
      `SELECT id, kind, base_currency, timezone, country, enabled_modules, ui_preferences
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       LIMIT 1`,
    );
    const foundWs = wsRes.rows[0];
    if (!foundWs) {
      throw new ForbiddenError("Workspace not accessible in current scope", {
        code: "FORBIDDEN_SCOPE_CONTEXT",
      });
    }
    workspaceRow = foundWs;
    scopeIds = await visibleScopes(client, view);
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
        inTransaction = false;
      } catch {
        destroyClient = true;
      }
    } else {
      destroyClient = true;
    }
    client.release(destroyClient);
    throw err;
  }

  // Step 3: Bridge ZipWriter into a backpressure-aware ReadableStream without writer lock hazards
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const pullState: { resolve: (() => void) | null } = { resolve: null };
  let cancelled = false;
  let closedOrErrored = false;

  const wakePull = (): void => {
    const resolve = pullState.resolve;
    if (resolve) {
      pullState.resolve = null;
      resolve();
    }
  };

  const outputStream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
      },
      pull() {
        wakePull();
      },
      cancel() {
        cancelled = true;
        wakePull();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 256 * 1024 }),
  );

  const zipWritable = new WritableStream<Uint8Array>({
    async write(chunk) {
      if (cancelled) {
        throw new Error("Export stream cancelled by consumer");
      }
      if (!closedOrErrored) {
        streamController.enqueue(chunk);
        if ((streamController.desiredSize ?? 1) <= 0 && !cancelled) {
          await new Promise<void>((resolve) => {
            pullState.resolve = resolve;
          });
          if (cancelled) {
            throw new Error("Export stream cancelled by consumer");
          }
        }
      }
    },
    close() {
      if (!cancelled && !closedOrErrored) {
        closedOrErrored = true;
        streamController.close();
      }
    },
    abort(reason) {
      if (!closedOrErrored) {
        closedOrErrored = true;
        streamController.error(reason);
      }
    },
  });

  const zipWriter = new ZipWriter(zipWritable, {
    bufferedWrite: false,
    level: 6,
  });

  let epochAbortLogged = false;
  const verifyLiveEpochOrAbort = async (): Promise<void> => {
    if (cancelled) {
      throw new Error("Export stream cancelled by consumer");
    }
    const live = await resolveLiveMembershipEpoch(ctx, pool, {
      ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
      useBootstrapPool,
      liveClient: dedicatedLiveClient,
    });
    const membershipChanged =
      !live || live.role !== ctx.role || live.epoch !== initialEpoch;
    const liveGuardianFingerprint = membershipChanged
      ? null
      : await resolveLiveAllowanceGuardianFingerprint(ctx, pool, {
          ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
          useBootstrapPool,
          liveClient: dedicatedLiveClient,
        });
    const guardianChanged =
      !membershipChanged &&
      (liveGuardianFingerprint === null ||
        liveGuardianFingerprint !== initialGuardianFingerprint);
    if (membershipChanged || guardianChanged) {
      if (!epochAbortLogged) {
        epochAbortLogged = true;
        await safeAuditExport(auditTarget, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.EXPORT_ABORTED,
          result: "denied",
          ip: auditIp,
          userAgent: auditUserAgent,
        });
      }
      throw new UnauthorizedError(
        membershipChanged
          ? "Membership revoked or epoch changed during export"
          : "Guardian authorization changed during export",
        {
          code: membershipChanged
            ? "MEMBERSHIP_EPOCH_CHANGED"
            : "GUARDIAN_ACCESS_CHANGED",
        },
      );
    }
  };

  const producerPromise = (async () => {
    try {
      const manifestFiles: ExportManifestFileDto[] = [];

      for (const table of EXPORTABLE_TABLES) {
        if (options.onBeforeTable) {
          await options.onBeforeTable(table.tableName);
        }
        await verifyLiveEpochOrAbort();

        const csvEntry = await streamTableCsvEntry(
          zipWriter,
          client,
          table,
          scopeIds,
          batchSize,
          verifyLiveEpochOrAbort,
        );
        manifestFiles.push(csvEntry);

        await verifyLiveEpochOrAbort();

        const jsonEntry = await streamTableJsonEntry(
          zipWriter,
          client,
          table,
          scopeIds,
          batchSize,
          verifyLiveEpochOrAbort,
        );
        manifestFiles.push(jsonEntry);
      }

      // Stream verified decrypted visible documents (M2-12) without exposing raw crypto/storage columns
      const docExport = await streamVerifiedDocumentsIntoZip({
        zipWriter,
        client,
        scopeIds,
        checkEpoch: verifyLiveEpochOrAbort,
        ...(options.keyring ? { keyring: options.keyring } : {}),
        ...(options.documentStorage
          ? { documentStorage: options.documentStorage }
          : {}),
        ...(options.documentBufferDir
          ? { documentBufferDir: options.documentBufferDir }
          : {}),
      });
      manifestFiles.push(...docExport.files);

      const wealthManifest = await collectWealthManifestV1(
        client,
        workspaceRow,
        scopeIds,
        view,
        docExport.documentsIncluded,
      );

      // Final live epoch check BEFORE emitting manifest.json and finalizing ZIP central directory
      await verifyLiveEpochOrAbort();

      const manifestObj: ExportManifestDto = validateOutput(
        ExportManifestSchema,
        {
          schemaVersion: EXPORT_SCHEMA_VERSION,
          format: EXPORT_FORMAT,
          view,
          exportedAt: exportedAt.toISOString(),
          workspaceId: workspaceRow.id,
          workspaceKind: workspaceRow.kind,
          baseCurrency: workspaceRow.base_currency,
          timezone: workspaceRow.timezone,
          country: workspaceRow.country,
          enabledModules: normalizeEnabledModules(workspaceRow.enabled_modules),
          documentsIncluded: docExport.documentsIncluded,
          documentsNote: docExport.documentsIncluded
            ? EXPORT_DOCUMENTS_INCLUDED_NOTE
            : EXPORT_DOCUMENTS_NOTE,
          files: manifestFiles,
          wealth: wealthManifest,
        },
      );

      const manifestBytes = Buffer.from(
        `${JSON.stringify(manifestObj, null, 2)}\n`,
        "utf8",
      );
      const manifestStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(manifestBytes));
          controller.close();
        },
      });
      await zipWriter.add(assertSafeEntryName("manifest.json"), manifestStream, {
        level: 6,
      });

      await zipWriter.close();

      await client.query("COMMIT");
      inTransaction = false;

      await safeAuditExport(auditTarget, {
        actor: ctx.user_id,
        action: auditAction,
        result: "success",
        ip: auditIp,
        userAgent: auditUserAgent,
      });
    } catch (err) {
      if (!closedOrErrored) {
        closedOrErrored = true;
        streamController.error(err);
      }
      if (!epochAbortLogged && !cancelled) {
        await safeAuditExport(auditTarget, {
          actor: ctx.user_id,
          action: auditAction,
          result: "error",
          ip: auditIp,
          userAgent: auditUserAgent,
        });
      }
    } finally {
      if (inTransaction) {
        try {
          await client.query("ROLLBACK");
          inTransaction = false;
        } catch {
          destroyClient = true;
        }
      }
      client.release(destroyClient);
    }
  })();

  const reader = outputStream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      yield value;
    }
  } finally {
    cancelled = true;
    wakePull();
    await reader.cancel().catch(() => undefined);
    await producerPromise;
  }
  } finally {
    if (dedicatedLiveClient) {
      await dedicatedLiveClient.end().catch(() => undefined);
    }
  }
}

export function registerExportRoutes(
  app: FastifyInstance,
  options: RegisterExportRoutesOptions = {},
): void {
  const fullPath = `${API_PREFIX}/export`;

  const binaryResponseSchema = z.string().describe("Streaming ZIP binary archive");

  registerV1CustomRouteMetadata(app, {
    method: "GET",
    path: "/export",
    fullPath,
    scope: "read:export",
    capability: "export",
    idempotent: false,
    querySchema: ExportQuerySchema,
    responseSchema: binaryResponseSchema,
    responseContentType: "application/zip",
    summary:
      "Stream a consistent REPEATABLE READ ZIP archive of all caller-visible workspace collections (UTF-8 CSV + lossless JSON + SHA-256 manifest)",
    tags: ["export", "workspace"],
  });

  app.route({
    method: "GET",
    url: fullPath,
    config: {
      v1OpenApi: {
        method: "GET",
        fullPath,
        scope: "read:export",
        capability: "export",
        idempotent: false,
        querySchema: ExportQuerySchema,
        responseContentType: "application/zip",
        summary:
          "Stream a consistent REPEATABLE READ ZIP archive of all caller-visible workspace collections (UTF-8 CSV + lossless JSON + SHA-256 manifest)",
        tags: ["export", "workspace"],
      },
    },
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);

      // Always-available capability: NEVER gated behind any optional moduleKey!
      const ctx = await authorize(request, "read:export");
      rejectForeignScopeOverride(request.query);
      const query = validateInput(ExportQuerySchema, request.query);
      const view: View = parseViewParam(query.view, DEFAULT_VIEW);
      const exportedAt = new Date();
      const filename = buildExportFilename(ctx.workspace_id, exportedAt);
      const rawUa = request.headers["user-agent"];
      const userAgent = Array.isArray(rawUa) ? rawUa[0] : rawUa;

      const iterable = exportAll(ctx, {
        view,
        ...(options.scopePool ? { pool: options.scopePool } : {}),
        ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
        ...(options.useBootstrapPool !== undefined
          ? { useBootstrapPool: options.useBootstrapPool }
          : {}),
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
        ...(options.auditEnabled !== undefined
          ? { auditEnabled: options.auditEnabled }
          : {}),
        ...(options.keyring ? { keyring: options.keyring } : {}),
        ...(options.documentStorage
          ? { documentStorage: options.documentStorage }
          : {}),
        ...(options.documentBufferDir
          ? { documentBufferDir: options.documentBufferDir }
          : {}),
        ...(options.exportOptions?.batchSize !== undefined
          ? { batchSize: options.exportOptions.batchSize }
          : {}),
        ...(options.exportOptions?.onBeforeTable !== undefined
          ? { onBeforeTable: options.exportOptions.onBeforeTable }
          : {}),
        auditAction: AUDIT_ACTIONS.EXPORT_DOWNLOAD,
        auditIp: request.ip,
        auditUserAgent: userAgent ?? null,
        exportedAt,
      });

      // Pull the first chunk BEFORE sending 200 headers so startup auth/epoch errors return clean JSON errors
      const iterator = iterable[Symbol.asyncIterator]();
      let iteratorClosed = false;
      const closeIterator = (): Promise<unknown> => {
        if (iteratorClosed) return Promise.resolve();
        iteratorClosed = true;
        return iterator.return?.().catch(() => undefined) ?? Promise.resolve();
      };

      let first: IteratorResult<Uint8Array>;
      try {
        first = await iterator.next();
      } catch (err) {
        await closeIterator();
        throw err;
      }

      if (
        request.raw.destroyed ||
        reply.raw.destroyed ||
        reply.raw.closed ||
        reply.raw.writableEnded
      ) {
        await closeIterator();
        return reply;
      }

      reply.code(200);
      reply.header("content-type", "application/zip");
      reply.header("content-disposition", `attachment; filename="${filename}"`);
      reply.header("cache-control", "no-store");
      reply.header("x-content-type-options", "nosniff");

      async function* remainingChunks(): AsyncGenerator<Uint8Array> {
        try {
          if (!first.done) {
            yield first.value;
          }
          while (true) {
            const next = await iterator.next();
            if (next.done) break;
            yield next.value;
          }
        } finally {
          await closeIterator();
        }
      }

      const nodeStream = Readable.from(remainingChunks());
      // Ensure iterator cleanup runs even if nodeStream is destroyed while
      // remainingChunks() is still in suspendedStart (before its first pull).
      nodeStream.once("close", () => {
        void closeIterator();
      });
      reply.raw.once("close", () => {
        if (!reply.raw.writableEnded) {
          nodeStream.destroy();
          void closeIterator();
        }
      });

      return reply.send(nodeStream);
    },
  });
}

export interface ReplayWealthDaysOptions {
  readonly from?: Day;
  readonly to?: Day;
  readonly baseCurrency?: SupportedCurrency;
  readonly view?: View;
  readonly country?: string;
  readonly extraQuotes?: readonly WealthMarketQuoteInput[];
  readonly extraFxQuotes?: readonly WealthFxQuoteInput[];
  readonly extraMacroObservations?: readonly Observation[];
}

export interface ReplayWealthDaysResult {
  readonly days: readonly WealthDayDto[];
  readonly pricedAsOfByDay: Readonly<
    Record<string, Readonly<Record<string, Day>>>
  >;
  readonly series: readonly DailyWealthPoint[];
}

function readArchiveEntryText(
  archiveEntries: ReadonlyMap<string, string | Uint8Array>,
  name: string,
): string | undefined {
  const val = archiveEntries.get(name);
  if (val === undefined) return undefined;
  return typeof val === "string"
    ? val
    : new TextDecoder("utf-8", { fatal: true }).decode(val);
}

function parseArchiveRows(
  archiveEntries: ReadonlyMap<string, string | Uint8Array>,
  filename: string,
): Array<Record<string, unknown>> {
  const raw = readArchiveEntryText(archiveEntries, filename);
  if (!raw) return [];
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
}

function resolveWealthManifestFromArchive(
  archiveEntries: ReadonlyMap<string, string | Uint8Array>,
): ExportWealthManifestV1Dto {
  const manifestRaw = readArchiveEntryText(archiveEntries, "manifest.json");
  if (manifestRaw) {
    const parsed = JSON.parse(manifestRaw) as {
      view?: View;
      wealth?: ExportWealthManifestV1Dto;
    };
    if (parsed.wealth?.version === WEALTH_MANIFEST_VERSION) {
      if (parsed.view !== undefined && parsed.view !== parsed.wealth.view) {
        throw new ValidationError(
          `Archive manifest.wealth.view ('${parsed.wealth.view}') does not match manifest.view ('${parsed.view}')`,
          { code: "ARCHIVE_INVALID_MANIFEST" },
        );
      }
      return parsed.wealth;
    }
  }
  const standaloneRaw = readArchiveEntryText(archiveEntries, "wealth.v1.json");
  if (standaloneRaw) {
    const parsed = JSON.parse(standaloneRaw) as ExportWealthManifestV1Dto;
    if (parsed?.version === WEALTH_MANIFEST_VERSION) {
      return parsed;
    }
  }
  throw new Error(
    "Export archive is missing a valid wealth.v1 manifest section",
  );
}

function scopeMatchesViewFilter(visibility: unknown, view: View): boolean {
  if (view === "ours") return visibility === "shared";
  if (view === "mine") return visibility === "private";
  return true;
}

/**
 * Deterministically replays daily net worth (`wealth_days`) offline strictly from
 * an exported ZIP archive (`wealth.v1` reference catalog + RLS-scoped ledger tables
 * + optional user-supplied recovery quotes/macro observations) using the identical
 * M3-11 valuation engine (`reconstructDailyNetWorth` + `aggregateWealthDaysAcrossScopes`).
 */
export function replayWealthDaysFromExport(
  archiveEntries: ReadonlyMap<string, string | Uint8Array>,
  options: ReplayWealthDaysOptions = {},
): ReplayWealthDaysResult {
  registerPlCountryPack();

  const wealth = resolveWealthManifestFromArchive(archiveEntries);
  const view: View = options.view ?? wealth.view;
  const baseCurrency = normalizeCurrency(
    options.baseCurrency ?? wealth.baseCurrency,
  );
  const workspaceCountry = (options.country ?? wealth.country)
    .trim()
    .toUpperCase();

  // Inspect the archive's full unfiltered scope metadata before view filtering
  // so multi-visibility / all-view archives never leak unscoped fallback quotes
  // or hide conflicting scopeId/visibility provenance in permittedQuotes.
  const rawRowsByTable = new Map<string, Array<Record<string, unknown>>>();
  const archiveScopeVisibilityById = new Map<string, "private" | "shared">();
  const archiveVisibilities = new Set<"private" | "shared">();

  const recordArchiveScopeMeta = (
    rawScopeId: unknown,
    rawVisibility: unknown,
  ): void => {
    const vis =
      rawVisibility === "private" || rawVisibility === "shared"
        ? rawVisibility
        : undefined;
    if (vis) {
      archiveVisibilities.add(vis);
    }
    if (typeof rawScopeId === "string" && isUuid(rawScopeId) && vis) {
      const scopeIdLower = rawScopeId.toLowerCase();
      const prev = archiveScopeVisibilityById.get(scopeIdLower);
      if (prev !== undefined && prev !== vis) {
        throw new ValidationError(
          `Archive scope '${rawScopeId}' appears with conflicting visibilities`,
          { code: "ARCHIVE_INVALID_MANIFEST" },
        );
      }
      archiveScopeVisibilityById.set(scopeIdLower, vis);
    }
  };

  for (const table of EXPORTABLE_TABLES) {
    const filename = `${table.tableName}.json`;
    if (!archiveEntries.has(filename)) continue;
    const rows = parseArchiveRows(archiveEntries, filename);
    rawRowsByTable.set(table.tableName, rows);
    for (const r of rows) {
      recordArchiveScopeMeta(r.scope_id, r.visibility);
    }
  }
  for (const doc of parseArchiveRows(archiveEntries, "documents.json")) {
    recordArchiveScopeMeta(doc.scopeId, doc.visibility);
  }

  validatePermittedQuotesProvenance(
    wealth.referenceCatalog.permittedQuotes,
    archiveScopeVisibilityById,
    wealth.view,
  );

  const from = options.from ?? wealth.wealthPeriod.from;
  const to = options.to ?? wealth.wealthPeriod.to;
  if (!from || !to) {
    return { days: [], pricedAsOfByDay: {}, series: [] };
  }

  const readFilteredTable = (
    tableName: string,
    predicate: (r: Record<string, unknown>) => boolean = () => true,
  ): Array<Record<string, unknown>> =>
    (rawRowsByTable.get(tableName) ?? []).filter(
      (r) => scopeMatchesViewFilter(r.visibility, view) && predicate(r),
    );

  const allAccounts = readFilteredTable("accounts");
  const allTransactions = readFilteredTable(
    "transactions",
    (r) =>
      (r.status === undefined || r.status === "posted") && r.voided_at == null,
  );
  const allPortfolios = readFilteredTable("portfolios");
  const allTrades = readFilteredTable("trades", (r) => r.status === "active");
  const allWallets = readFilteredTable("crypto_addresses");
  const allObservations = readFilteredTable("crypto_balance_observations");
  const allManualCrypto = readFilteredTable("crypto_manual_positions");
  const allMetalLots = readFilteredTable("metal_lots");
  const allProperties = readFilteredTable("properties");
  const allAppraisals = readFilteredTable("appraisals");
  const allLoans = readFilteredTable("loans");
  const allInstallments = readFilteredTable("installments");
  const allBondPositions = readFilteredTable("bond_positions");
  const allPersonalLoans = readFilteredTable("personal_loans");
  const allPersonalSettlements = readFilteredTable("personal_settlements");
  const allClaimValuations = readFilteredTable("claim_valuations");
  const allRentalDeposits = readFilteredTable("rental_deposits");
  const allFxSnapshots = readFilteredTable("fx_snapshots");
  const hasByokQuotesEntry = archiveEntries.has("byok_market_quotes.json");
  const allByokQuotes = readFilteredTable("byok_market_quotes");

  const scopeIdSet = new Set<Id>();
  for (const rows of [
    allAccounts,
    allTransactions,
    allPortfolios,
    allTrades,
    allWallets,
    allManualCrypto,
    allMetalLots,
    allProperties,
    allLoans,
    allBondPositions,
    allPersonalLoans,
    allRentalDeposits,
  ]) {
    for (const r of rows) {
      if (typeof r.scope_id === "string" && isUuid(r.scope_id)) {
        scopeIdSet.add(r.scope_id);
      }
    }
  }
  const activeScopeIds = [...scopeIdSet].sort();
  if (activeScopeIds.length === 0) {
    return { days: [], pricedAsOfByDay: {}, series: [] };
  }
  const allowUnscopedLegacyByokFallback =
    !hasByokQuotesEntry &&
    (wealth.view === "mine" || wealth.view === "ours") &&
    archiveVisibilities.size <= 1 &&
    archiveScopeVisibilityById.size <= 1 &&
    activeScopeIds.length === 1;

  const macroObservations: Observation[] = [
    ...wealth.referenceCatalog.macroObservations.map((m) => ({
      kind: m.seriesKind as MacroObservationKind,
      period: m.period,
      publishedAt: assertIsoDay(m.publishedAt),
      effectiveFrom: assertIsoDay(m.effectiveFrom),
      value: assertValidRatio({
        n: BigInt(m.valueN),
        d: BigInt(m.valueD),
      }),
      valueBps: assertPgBigInt(BigInt(m.valueBps), "macro.valueBps"),
      source: m.source,
      ...(m.sourceUrl ? { sourceUrl: m.sourceUrl } : {}),
      revision: m.revision,
    })),
    ...(options.extraMacroObservations ?? []),
  ];

  const publicFxQuotes: WealthFxQuoteInput[] = [
    ...wealth.referenceCatalog.permittedFxQuotes.flatMap((fx) => {
      const effectiveDay = assertIsoDay(fx.effectiveDay);
      if (effectiveDay > to) return [];
      const [fromRaw, toRaw] = fx.instrument.includes("/")
        ? fx.instrument.split("/")
        : [fx.instrument, fx.currency];
      if (!fromRaw || !toRaw || fromRaw === toRaw) return [];
      const fromCcy = normalizeCurrency(fromRaw);
      const toCcy = normalizeCurrency(toRaw);
      const vn = BigInt(fx.valueN);
      const vd = BigInt(fx.valueD);
      if (vn <= 0n || vd <= 0n) return [];
      if (fromCcy === baseCurrency && toCcy !== baseCurrency) {
        return [
          {
            from: toCcy,
            to: baseCurrency,
            effectiveDay,
            value: assertValidRatio({ n: vd, d: vn }),
            source: fx.source,
            basis: fx.basis as QuoteBasis,
            at: fx.quotedAt,
          } satisfies WealthFxQuoteInput,
        ];
      }
      return [
        {
          from: fromCcy,
          to: toCcy,
          effectiveDay,
          value: assertValidRatio({ n: vn, d: vd }),
          source: fx.source,
          basis: fx.basis as QuoteBasis,
          at: fx.quotedAt,
        } satisfies WealthFxQuoteInput,
      ];
    }),
    ...(options.extraFxQuotes ?? []),
  ];

  const publicMarketQuotes: WealthMarketQuoteInput[] = [
    ...wealth.referenceCatalog.permittedQuotes.flatMap((q) => {
      if (q.scope !== "public") return [];
      const effectiveDay = assertIsoDay(q.effectiveDay);
      if (
        q.interval !== "1day" ||
        effectiveDay > to ||
        (q.basis !== "raw" &&
          !(
            q.basis === "fixing" &&
            (q.instrument.startsWith("goldPL:") || q.source === "nbp:gold")
          ))
      ) {
        return [];
      }
      return [
        {
          instrument: q.instrument,
          currency: normalizeCurrency(q.currency),
          effectiveDay,
          value: assertValidRatio({
            n: BigInt(q.valueN),
            d: BigInt(q.valueD),
          }),
          basis: q.basis as QuoteBasis,
          ...(q.mic ? { mic: q.mic } : {}),
          ...(q.unit ? { unit: q.unit } : {}),
          quotedAt: q.quotedAt,
          revision: q.revision,
          source: q.source,
        } satisfies WealthMarketQuoteInput,
      ];
    }),
    ...(options.extraQuotes ?? []),
  ];
  const byokPermittedQuotes = wealth.referenceCatalog.permittedQuotes.filter(
    (q) => q.scope === "byok",
  );

  const instruments: WealthInstrumentInput[] =
    wealth.referenceCatalog.instruments.map((i) => ({
      id: i.id,
      symbol: i.symbol.trim().toUpperCase(),
      mic: i.mic?.trim().toUpperCase() || null,
      isin: i.isin,
      kind: i.kind as InstrumentKind,
      currency: normalizeCurrency(i.currency),
      scale: Number(i.scale ?? 8),
    }));

  const perScopeSeries: Array<readonly DailyWealthPoint[]> = [];

  for (const scopeId of activeScopeIds) {
    const scopeAccounts: WealthAccountInput[] = allAccounts
      .filter((a) => a.scope_id === scopeId)
      .map((a) => ({
        id: String(a.id),
        currency: normalizeCurrency(String(a.currency)),
        openingBalanceMinor: BigInt(String(a.opening_balance_minor ?? "0")),
        openingBalanceOn: assertIsoDay(String(a.opening_balance_on)),
        openingState:
          a.opening_state === "unknown"
            ? ("unknown" as const)
            : ("known" as const),
      }));

    const scopeTransactions: WealthTransactionInput[] = allTransactions
      .filter((t) => t.scope_id === scopeId)
      .map((t) => ({
        id: String(t.id),
        accountId: String(t.account_id),
        bookedOn: assertIsoDay(String(t.booked_on)),
        amountMinor: BigInt(String(t.amount_minor)),
      }));

    const activePortfolioIds = new Set(
      allPortfolios
        .filter((p) => p.scope_id === scopeId)
        .map((p) => String(p.id)),
    );
    const scopeTrades: WealthBrokerTradeInput[] = allTrades
      .filter(
        (t) =>
          t.scope_id === scopeId &&
          activePortfolioIds.has(String(t.portfolio_id)) &&
          t.instrument_id != null,
      )
      .map((t) => {
        const kind = String(t.kind) as "buy" | "sell" | "split";
        return {
          id: String(t.id),
          portfolioId: String(t.portfolio_id),
          instrumentId: String(t.instrument_id),
          kind,
          occurredAt: formatInstantValue(t.occurred_at as string),
          occurredDay: assertIsoDay(
            String(t.tax_day ?? String(t.occurred_at).slice(0, 10)),
          ),
          sequence: Number(t.sequence ?? 0),
          ...(t.qty_atoms != null && t.qty_scale != null
            ? {
                quantity: {
                  atoms: BigInt(String(t.qty_atoms)),
                  scale: Number(t.qty_scale),
                },
              }
            : {}),
          ...(t.split_n != null && t.split_d != null
            ? {
                splitRatio: {
                  n: BigInt(String(t.split_n)),
                  d: BigInt(String(t.split_d)),
                },
              }
            : {}),
        };
      });

    const scopeWallets: WealthObservedWalletInput[] = allWallets
      .filter((w) => w.scope_id === scopeId)
      .map((w) => ({
        id: String(w.id),
        chain: String(w.chain),
        coingeckoId: String(w.coingecko_id),
        observations: allObservations
          .filter((o) => o.scope_id === scopeId && o.address_id === w.id)
          .map((o) => ({
            observedAt: formatInstantValue(o.observed_at as string),
            quantity: {
              atoms: BigInt(String(o.atoms)),
              scale: Number(o.scale),
            },
          })),
      }));

    const scopeManualCrypto: WealthManualCryptoInput[] = allManualCrypto
      .filter((m) => m.scope_id === scopeId)
      .map((m) => ({
        id: String(m.id),
        chain: String(m.chain),
        coingeckoId: String(m.coingecko_id),
        tradeKind: String(
          m.trade_kind,
        ) as WealthManualCryptoInput["tradeKind"],
        quantity: {
          atoms: BigInt(String(m.atoms)),
          scale: Number(m.scale),
        },
        acquiredOn: assertIsoDay(String(m.tax_day)),
        acquiredAt: formatInstantValue(m.acquired_at as string),
      }));

    const scopeMetals: WealthMetalLotInput[] = allMetalLots
      .filter((m) => m.scope_id === scopeId)
      .map((m) => ({
        id: String(m.id),
        metalCode: String(m.metal_code) as PreciousMetalCode,
        units: Number(m.units),
        grossGramsPerUnit: {
          n: BigInt(String(m.gross_grams_n)),
          d: BigInt(String(m.gross_grams_d)),
        },
        purityPerMille: {
          n: BigInt(String(m.purity_per_mille_n)),
          d: BigInt(String(m.purity_per_mille_d)),
        },
        acquiredOn: assertIsoDay(String(m.acquired_on)),
        spreadBps: BigInt(String(m.spread_bps ?? "0")),
      }));

    const scopeProperties: WealthPropertyInput[] = allProperties
      .filter((p) => p.scope_id === scopeId)
      .map((p) => ({
        id: String(p.id),
        currency: normalizeCurrency(String(p.currency)),
        acquiredOn: assertIsoDay(String(p.acquired_on)),
        acquisitionCostMinor: BigInt(String(p.acquisition_cost_minor)),
        disposedOn: p.disposed_on ? assertIsoDay(String(p.disposed_on)) : null,
        appraisals: allAppraisals
          .filter((a) => a.scope_id === scopeId && a.property_id === p.id)
          .map((a) => ({
            id: String(a.id),
            valuedOn: assertIsoDay(String(a.valued_on)),
            valueMinor: BigInt(String(a.value_minor)),
            currency: normalizeCurrency(String(a.currency)),
            createdAt: formatInstantValue(a.created_at as string),
          })),
      }));

    const scopeLoans: WealthLoanInput[] = allLoans
      .filter((l) => l.scope_id === scopeId)
      .map((l) => ({
        id: String(l.id),
        currency: normalizeCurrency(String(l.currency)),
        principalMinor: BigInt(String(l.principal_minor)),
        startedOn: assertIsoDay(String(l.started_on)),
        installments: allInstallments
          .filter((inst) => inst.scope_id === scopeId && inst.loan_id === l.id)
          .map((inst) => ({
            id: String(inst.id),
            paidOn: assertIsoDay(String(inst.paid_on)),
            ...(inst.opening_balance_minor != null
              ? {
                  openingBalanceMinor: BigInt(
                    String(inst.opening_balance_minor),
                  ),
                }
              : {}),
            outstandingMinor: BigInt(String(inst.outstanding_minor)),
            createdAt: formatInstantValue(inst.created_at as string),
          })),
      }));

    const scopeBonds: ScopeLedgerSnapshot["bondPositions"] = allBondPositions
      .filter((b) => b.scope_id === scopeId)
      .map((b) => ({
        id: String(b.id),
        portfolioId: b.portfolio_id ? String(b.portfolio_id) : null,
        series: String(b.series),
        units: Number(b.units),
        boughtOn: assertIsoDay(String(b.bought_on)),
        redeemedOn: b.redeemed_on ? assertIsoDay(String(b.redeemed_on)) : null,
        earlyRedeemed: Boolean(b.early_redeemed),
      }));

    const scopePersonalSettlements = allPersonalSettlements.filter(
      (s) => s.scope_id === scopeId,
    );
    const scopeClaimValuations = allClaimValuations.filter(
      (v) => v.scope_id === scopeId,
    );
    const scopePersonalClaims: WealthPersonalClaimInput[] = allPersonalLoans
      .filter((pl) => pl.scope_id === scopeId)
      .map((pl) => {
        const claimId = String(pl.id);
        const settlements: Array<{
          readonly id: Id;
          readonly settledOn: Day;
          readonly settledClaimMinor: bigint;
        }> = [];
        for (const s of scopePersonalSettlements) {
          const day = assertIsoDay(String(s.settled_on));
          if (String(s.claim_id) === claimId) {
            settlements.push({
              id: String(s.id),
              settledOn: day,
              settledClaimMinor: BigInt(String(s.settled_claim_minor)),
            });
          } else if (
            s.counter_claim_id != null &&
            String(s.counter_claim_id) === claimId
          ) {
            settlements.push({
              id: String(s.id),
              settledOn: day,
              settledClaimMinor: BigInt(String(s.amount_minor)),
            });
          }
        }
        const valuations = scopeClaimValuations
          .filter((v) => String(v.claim_id) === claimId)
          .map((v) => ({
            id: String(v.id),
            asOf: assertIsoDay(String(v.as_of)),
            recoverableMinor: BigInt(String(v.recoverable_minor)),
          }));
        return {
          id: claimId,
          kind: String(pl.kind) as PersonalLoanKind,
          currency: normalizeCurrency(String(pl.currency)),
          principalMinor: BigInt(String(pl.principal_minor)),
          occurredOn: assertIsoDay(String(pl.occurred_on)),
          dueOn: pl.due_on ? assertIsoDay(String(pl.due_on)) : null,
          settlements,
          valuations,
        };
      });

    const scopeRentalDeposits: WealthRentalDepositInput[] = allRentalDeposits
      .filter((r) => r.scope_id === scopeId)
      .map((r) => ({
        id: String(r.id),
        assetId: String(r.asset_id),
        day: assertIsoDay(String(r.day)),
        kind: String(r.kind) as "received" | "refunded" | "forfeited",
        minor: BigInt(String(r.minor)),
        currency: normalizeCurrency(String(r.currency)),
      }));

    const snapshotForClosedDays: ScopeLedgerSnapshot = {
      membershipEpoch: 1n,
      workspaceCurrency: baseCurrency,
      workspaceCountry,
      workspaceTimeZone: wealth.timezone,
      baseCurrency,
      sourceRevision: "0",
      accounts: scopeAccounts,
      transactions: scopeTransactions,
      instruments,
      brokerTrades: scopeTrades,
      observedWallets: scopeWallets,
      manualCryptoPositions: scopeManualCrypto,
      metalLots: scopeMetals,
      properties: scopeProperties,
      loans: scopeLoans,
      personalClaims: scopePersonalClaims,
      rentalDeposits: scopeRentalDeposits,
      bondPositions: scopeBonds,
      macroObservations,
      oki: {
        accounts: [],
        classifications: [],
        instrumentSpecs: [],
        cashEvents: [],
        foreignCurrencies: [],
        taxFxQuotes: [],
        digestPayload: {
          accounts: [],
          classifications: [],
          cashEvents: [],
          taxFxQuotes: [],
          byokMarketQuotes: [],
        },
      },
      foreignCurrencies: [],
      marketCandidateKeys: [],
      instrumentMetaForFetch: [],
    };

    const scopeFxQuotes: WealthFxQuoteInput[] = [
      ...publicFxQuotes,
      ...allFxSnapshots
        .filter((snap) => snap.scope_id === scopeId)
        .flatMap((snap) => {
          if (snap.effective_day == null) return [];
          const effectiveDay = assertIsoDay(String(snap.effective_day));
          if (effectiveDay > to) return [];
          const fromCcy = normalizeCurrency(String(snap.from_currency));
          const toCcy = normalizeCurrency(String(snap.to_currency));
          const rn = BigInt(String(snap.rate_n));
          const rd = BigInt(String(snap.rate_d));
          if (rn <= 0n || rd <= 0n || fromCcy === toCcy) return [];
          const basis = String(snap.basis ?? "fixing") as QuoteBasis;
          const source = String(snap.source ?? "fx_snapshot");
          const at = snap.quoted_at
            ? formatInstantValue(snap.quoted_at as string)
            : `${effectiveDay}T12:00:00.000Z`;
          if (fromCcy === baseCurrency && toCcy !== baseCurrency) {
            return [
              {
                from: toCcy,
                to: baseCurrency,
                effectiveDay,
                value: assertValidRatio({ n: rd, d: rn }),
                source,
                basis,
                at,
              } satisfies WealthFxQuoteInput,
            ];
          }
          return [
            {
              from: fromCcy,
              to: toCcy,
              effectiveDay,
              value: assertValidRatio({ n: rn, d: rd }),
              source,
              basis,
              at,
            } satisfies WealthFxQuoteInput,
          ];
        }),
    ];

    const scopeMarketQuotes: WealthMarketQuoteInput[] = [...publicMarketQuotes];
    const seenScopeQuoteKeys = new Set(
      scopeMarketQuotes.map((q) => buildMarketQuoteDedupKey(q)),
    );
    const scopeVis = archiveScopeVisibilityById.get(scopeId.toLowerCase());
    for (const bq of allByokQuotes) {
      if (bq.scope_id !== scopeId) continue;
      if (
        bq.is_current === false ||
        bq.interval !== "1day" ||
        typeof bq.effective_day !== "string"
      ) {
        continue;
      }
      const source = String(bq.source ?? "");
      if (!isRedistributableMarketSource(source)) continue;
      const effectiveDay = assertIsoDay(bq.effective_day);
      if (effectiveDay > to) continue;
      const basis = String(bq.basis ?? "raw");
      const instrument = String(bq.instrument);
      if (
        basis !== "raw" &&
        !(
          basis === "fixing" &&
          (instrument.startsWith("goldPL:") || source === "nbp:gold")
        )
      ) {
        continue;
      }
      const mic =
        typeof bq.mic === "string" && bq.mic.length > 0 ? bq.mic : undefined;
      const currency = normalizeCurrency(String(bq.currency));
      const revision = Number(bq.quote_revision ?? 1);
      const value = assertValidRatio({
        n: BigInt(String(bq.value_n)),
        d: BigInt(String(bq.value_d)),
      });
      const quotedAt = formatInstantValue(bq.quoted_at as string);
      const unit = inferMarketQuoteUnit({
        instrument,
        source,
        mic: mic ?? "",
      });
      const candidate: WealthMarketQuoteInput = {
        instrument,
        currency,
        effectiveDay,
        value,
        basis: basis as QuoteBasis,
        ...(mic ? { mic } : {}),
        ...(unit ? { unit } : {}),
        quotedAt,
        revision,
        source,
      };
      const key = buildMarketQuoteDedupKey(candidate);
      if (seenScopeQuoteKeys.has(key)) continue;
      seenScopeQuoteKeys.add(key);
      scopeMarketQuotes.push(candidate);
    }
    for (const q of byokPermittedQuotes) {
      const belongsToScope =
        q.scopeId !== undefined
          ? q.scopeId.toLowerCase() === scopeId.toLowerCase() &&
            (q.visibility === undefined || q.visibility === scopeVis)
          : q.visibility !== undefined
            ? q.visibility === scopeVis
            : allowUnscopedLegacyByokFallback &&
              scopeMatchesViewFilter(scopeVis, wealth.view);
      if (!belongsToScope) continue;
      const effectiveDay = assertIsoDay(q.effectiveDay);
      if (
        q.interval !== "1day" ||
        effectiveDay > to ||
        (q.basis !== "raw" &&
          !(
            q.basis === "fixing" &&
            (q.instrument.startsWith("goldPL:") || q.source === "nbp:gold")
          ))
      ) {
        continue;
      }
      const currency = normalizeCurrency(q.currency);
      const value = assertValidRatio({
        n: BigInt(q.valueN),
        d: BigInt(q.valueD),
      });
      const quotedAt = formatInstantValue(q.quotedAt);
      const candidate: WealthMarketQuoteInput = {
        instrument: q.instrument,
        currency,
        effectiveDay,
        value,
        basis: q.basis as QuoteBasis,
        ...(q.mic ? { mic: q.mic } : {}),
        ...(q.unit ? { unit: q.unit } : {}),
        quotedAt,
        revision: q.revision,
        source: q.source,
      };
      const key = buildMarketQuoteDedupKey(candidate);
      if (seenScopeQuoteKeys.has(key)) continue;
      seenScopeQuoteKeys.add(key);
      scopeMarketQuotes.push(candidate);
    }

    const closedDaysByInstrument = buildClosedDaysByInstrument(
      snapshotForClosedDays,
      from,
      to,
    );
    const bondsByDay = buildBondsByDaySeries({
      from,
      to,
      baseCurrency,
      workspaceCountry,
      bondPositions: scopeBonds,
      macroObservations,
      fxQuotes: scopeFxQuotes,
    });

    const reconstructed = reconstructDailyNetWorth({
      from,
      to,
      baseCurrency,
      accounts: scopeAccounts,
      transactions: scopeTransactions,
      instruments,
      brokerTrades: scopeTrades,
      observedWallets: scopeWallets,
      manualCryptoPositions: scopeManualCrypto,
      metalLots: scopeMetals,
      properties: scopeProperties,
      loans: scopeLoans,
      personalClaims: scopePersonalClaims,
      rentalDeposits: scopeRentalDeposits,
      ...(bondsByDay ? { bonds: bondsByDay } : {}),
      quotes: scopeMarketQuotes,
      fxQuotes: scopeFxQuotes,
      closedDaysByInstrument,
    });

    perScopeSeries.push(reconstructed);
  }

  const series = aggregateWealthDaysAcrossScopes(perScopeSeries);
  const pricedAsOfByDay: Record<string, Readonly<Record<string, Day>>> = {};
  const days: WealthDayDto[] = series.map((pt) => {
    pricedAsOfByDay[pt.day] = pt.pricedAsOf;
    return {
      day: pt.day,
      baseCurrency: pt.baseCurrency,
      cashMinor: pt.cash.toString(10),
      brokerMinor: pt.broker.toString(10),
      walletMinor: pt.wallet !== null ? pt.wallet.toString(10) : null,
      manualCryptoMinor: pt.manualCrypto.toString(10),
      metalsMinor: pt.metals.toString(10),
      propertyMinor: pt.property.toString(10),
      bondsMinor: pt.bonds.toString(10),
      receivablesMinor: (pt.receivables ?? 0n).toString(10),
      loansMinor: pt.loans.toString(10),
      payablesMinor: (pt.payables ?? 0n).toString(10),
      assetsMinor: pt.assets.toString(10),
      liabilitiesMinor: pt.liabilities.toString(10),
      totalMinor: pt.total.toString(10),
      isComplete: pt.isComplete,
      missing: pt.missing.map((g) => ({
        kind: g.kind,
        day: g.day,
        instrument: g.instrument,
        currency: g.currency,
        reason: g.reason,
        lastKnownDay: g.lastKnownDay,
      })),
      pricedAsOf: {},
    };
  });

  return { days, pricedAsOfByDay, series };
}
