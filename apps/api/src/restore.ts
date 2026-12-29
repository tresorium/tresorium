import crypto from "node:crypto";
import { Readable } from "node:stream";
import {
  API_PREFIX,
  type ExportDocumentManifestItemDto,
  ExportDocumentManifestItemSchema,
  type ExportInstrumentRefDto,
  type ExportWealthManifestV1Dto,
  RestoreCommitFieldsSchema,
  type RestoreManifestLegacyDto,
  RestoreManifestLegacySchema,
  type RestorePlanDto,
  RestorePlanSchema,
  RestorePreviewFieldsSchema,
  validateInput,
  validateOutput,
} from "@tresorium/contracts";
import {
  addCalendarDays,
  assertIsoDay,
  assertNoForbiddenCardKeys,
  assertPgBigInt,
  assertValidRatio,
  carrierToAssetCostKind,
  computeOpeningEffectDigest,
  computeProposalEffectDigest,
  computeTransactionEffectDigest,
  computeTransactionFingerprint,
  ConflictError,
  convertMoney,
  type Ctx,
  type DailyWealthPoint,
  type Day,
  DomainError,
  ForbiddenError,
  type Id,
  type InstrumentKind,
  isAllowedOkiCashKindGroup,
  isAssetCostKind,
  isContractDecision,
  isContractKind,
  isContractNoticeUnit,
  isContractPaymentCadence,
  isControlledCurrency,
  isEnergyCarrier,
  isModuleKey,
  isOkiCashKind,
  isOkiGroup,
  isPropertyUsage,
  isRole,
  isUuid,
  type MacroObservationKind,
  MAX_ENERGY_QUANTITY_SCALE,
  MODULE_CATALOG,
  type ModuleKey,
  normalizeCurrency,
  type Observation,
  type OpeningState,
  type PersonalLoanKind,
  type PreciousMetalCode,
  type QuoteBasis,
  reconstructDailyNetWorth,
  RELEASED_MODULES,
  type Scope,
  type SupportedCurrency,
  ValidationError,
  validateAssetPartsForTransaction,
  validateModules,
  validateNoticeWindow,
  validateVaultItem,
  type VaultItem,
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
  type WorkspaceKind,
} from "@tresorium/core";
import { registerPlCountryPack } from "@tresorium/country-packs/pl";
import { type ScopeDb, type Tx, withScope } from "@tresorium/db";
import {
  configure as configureZipJs,
  Uint8ArrayReader,
  ZipReader,
} from "@zip.js/zip.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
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
  loadScopeLedgerSnapshot,
  type ScopeLedgerSnapshot,
} from "./backfill.js";
import type { BootstrapDb } from "./bootstrap.js";
import { MAX_DOCUMENT_BYTES } from "./documents/ingest.js";
import {
  type DocumentStorageBackend,
  put as putDocument,
  resolveDocumentStorageBackend,
} from "./documents/store.js";
import {
  buildInstrumentCandidateKeys,
  buildMarketQuoteDedupKey,
  EXPORTABLE_TABLES,
  type ExportColumnKind,
  type ExportTableDef,
  isRedistributableMarketSource,
  validatePermittedQuotesProvenance,
} from "./export.js";
import { computeInboxIngestionDigest } from "./inbox.js";
import {
  syncContractRemindSchedule,
  syncFamilyAllowancesSchedules,
  syncInboxExpireSchedule,
} from "./jobs.js";
import {
  computeOkiDailyValuationForScope,
  stageOkiDayComponents,
  stageOkiDays,
} from "./okiDays.js";
import {
  computeRentalTaxRevenueFingerprint,
  loadTaxpayerRentalYearState,
} from "./rental.js";
import {
  assertWorkspaceWritable,
  type LockedAccountStorageBudget,
  withLockedAccountStorageBudget,
} from "./entitlements.js";
import {
  getV1RuntimeContext,
  registerV1CustomRouteMetadata,
} from "./routes.js";
import {
  requireFreshExport,
  verifyLiveMembershipEpoch,
} from "./sensitiveExport.js";
import type { KekKeyring } from "./vault.js";
import {
  readActiveMembershipEpoch,
  rejectForeignScopeOverride,
} from "./visibility.js";

configureZipJs({ useWebWorkers: false });

export const RESTORE_MAX_ARCHIVE_BYTES = 256 * 1024 * 1024; // 256 MiB
export const RESTORE_MAX_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const RESTORE_MAX_ENTRIES = 20_000;
export const RESTORE_MAX_WEALTH_DAYS_SPAN = 20_000;

const VALID_INSTRUMENT_KINDS: ReadonlySet<string> = new Set([
  "equity",
  "etf",
  "fund",
  "bond",
  "crypto",
  "metal",
  "other",
]);

/**
 * Non-exported RLS-protected tenant tables that still belong to a target
 * workspace's scopes and must be empty before any restore is permitted.
 */
export const NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES = [
  "shared_settlements",
  "settlement_source_links",
  "bank_provider_credentials",
  "market_provider_credentials",
  "bank_connections",
  "bank_account_links",
  "broker_credentials",
  "broker_checkpoints",
  "ai_settings",
  "ai_drafts",
  "ai_proposals",
  "byok_market_gaps",
  "emergency_items",
  "allowance_guardians",
] as const;

const SAFE_SQL_IDENTIFIER_RE = /^[a-z][a-z0-9_]*$/;
const SAFE_ARCHIVE_ENTRY_NAME_RE =
  /^(?:manifest\.json|[a-z0-9_]+\.(?:csv|json)|documents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:webp|pdf))$/;
const STRICT_INT_RE = /^-?\d+$/;
const STRICT_NUMERIC78_RE = /^-?\d{1,78}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Modules that MUST NEVER be auto-enabled during restore (opt-in AI and
 * external sync connections always require explicit post-restore activation).
 */
const NON_AUTO_ENABLED_RESTORE_MODULES: ReadonlySet<ModuleKey> = new Set([
  "ai_assistant",
  "broker_sync",
]);

export interface RestorePlan {
  readonly digest: string;
  readonly counts: Record<string, number>;
  readonly missing: string[];
  readonly modules: ModuleKey[];
}

export type RestoreColumnKind = ExportColumnKind | "numeric78";

export interface RestoreColumnDef {
  readonly name: string;
  readonly kind: RestoreColumnKind;
  readonly remapToActorUserId?: boolean;
}

export interface RestoreFkDef {
  readonly column: string;
  readonly targetTable: string;
  readonly nullable?: boolean;
  readonly sameScope?: boolean;
}

export interface RestoreSectionSpec {
  readonly tableName: string;
  readonly foreignKeys: readonly RestoreFkDef[];
  readonly selfFkColumn?: string;
  readonly derivedProjection?: boolean;
  readonly customRestore?: "documents";
  readonly actorRemapCols?: readonly string[];
  /** Backward-compatible default values for columns introduced in newer migrations (e.g. M3v2) when restoring legacy M3 archives. */
  readonly columnDefaults?: Readonly<Record<string, unknown>>;
}

export interface RestoreSectionDef extends RestoreSectionSpec {
  readonly columns: readonly RestoreColumnDef[];
}

const NUMERIC78_COLUMNS_BY_TABLE: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  fx_snapshots: new Set(["rate_n", "rate_d"]),
  trades: new Set(["qty_atoms", "split_n", "split_d"]),
  lots: new Set([
    "original_qty_atoms",
    "basis_qty_atoms",
    "remaining_qty_atoms",
    "gross_fx_rate_n",
    "gross_fx_rate_d",
    "fee_fx_rate_n",
    "fee_fx_rate_d",
  ]),
  lot_matches: new Set([
    "matched_qty_atoms",
    "fractional_num",
    "fractional_den",
    "gross_fx_rate_n",
    "gross_fx_rate_d",
    "fee_fx_rate_n",
    "fee_fx_rate_d",
  ]),
  dividends: new Set([
    "gross_fx_rate_n",
    "gross_fx_rate_d",
    "withheld_fx_rate_n",
    "withheld_fx_rate_d",
    "fee_fx_rate_n",
    "fee_fx_rate_d",
  ]),
  byok_market_quotes: new Set(["value_n", "value_d"]),
  crypto_addresses: new Set(["latest_atoms"]),
  crypto_balance_observations: new Set(["atoms"]),
  crypto_manual_positions: new Set(["atoms"]),
  crypto_reconciliations: new Set([
    "manual_atoms",
    "observed_atoms",
    "delta_atoms",
  ]),
  project_parts: new Set([
    "project_fx_n",
    "project_fx_d",
    "base_fx_n",
    "base_fx_d",
    "scenario_fx_n",
    "scenario_fx_d",
  ]),
  personal_settlements: new Set(["fx_n", "fx_d"]),
  metal_lots: new Set([
    "gross_grams_n",
    "gross_grams_d",
    "purity_per_mille_n",
    "purity_per_mille_d",
  ]),
  oki_day_components: new Set(["quantity_atoms"]),
  vehicle_energy: new Set(["quantity_atoms"]),
  property_ownership: new Set(["share_n", "share_d"]),
  basket_items: new Set(["pack_atoms"]),
};

/**
 * Extensible topological restore section registry.
 * Every future migration adding an exportable domain table MUST register its
 * section here in valid FK dependency order (parents strictly before children).
 * Column metadata is resolved lazily from EXPORTABLE_TABLES to avoid ESM
 * circular-import initialization races with routes.ts / export.ts.
 */
export const RESTORE_SECTIONS: readonly RestoreSectionSpec[] = Object.freeze([
  // 1. Dictionaries, reference roots, and accounts
  {
    tableName: "categories",
    foreignKeys: [
      {
        column: "parent_category_id",
        targetTable: "categories",
        nullable: true,
        sameScope: true,
      },
    ],
    selfFkColumn: "parent_category_id",
  },
  {
    tableName: "tags",
    foreignKeys: [],
  },
  {
    tableName: "fx_snapshots",
    foreignKeys: [],
  },
  {
    tableName: "mapping_templates",
    foreignKeys: [],
  },
  {
    tableName: "properties",
    foreignKeys: [],
  },
  {
    tableName: "accounts",
    foreignKeys: [
      {
        column: "parent_account_id",
        targetTable: "accounts",
        nullable: true,
        sameScope: true,
      },
    ],
    selfFkColumn: "parent_account_id",
    columnDefaults: {
      opening_state: "known",
    },
  },
  {
    tableName: "rules",
    foreignKeys: [
      {
        column: "category_id",
        targetTable: "categories",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "rule_pack_entries",
    foreignKeys: [
      {
        column: "rule_id",
        targetTable: "rules",
        nullable: true,
        sameScope: true,
      },
    ],
  },

  // 2. Payment methods, subscriptions, scheduled flows, goals & budgets
  {
    tableName: "payment_methods",
    actorRemapCols: ["holder_user_id"],
    foreignKeys: [
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "subscriptions",
    foreignKeys: [
      {
        column: "payment_method_id",
        targetTable: "payment_methods",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "subscription_alerts",
    foreignKeys: [
      {
        column: "subscription_id",
        targetTable: "subscriptions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "payment_method_id",
        targetTable: "payment_methods",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "scheduled_flows",
    foreignKeys: [
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: true,
        sameScope: true,
      },
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: true,
        sameScope: true,
      },
    ],
    columnDefaults: {
      asset_id: null,
    },
  },
  {
    tableName: "goals",
    foreignKeys: [
      {
        column: "dedicated_account_id",
        targetTable: "accounts",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "allocations",
    foreignKeys: [
      {
        column: "goal_id",
        targetTable: "goals",
        nullable: false,
        sameScope: true,
      },
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "budgets",
    foreignKeys: [],
  },
  {
    tableName: "budget_categories",
    foreignKeys: [
      {
        column: "budget_id",
        targetTable: "budgets",
        nullable: false,
        sameScope: true,
      },
      {
        column: "category_id",
        targetTable: "categories",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "budget_alerts",
    foreignKeys: [
      {
        column: "budget_id",
        targetTable: "budgets",
        nullable: false,
        sameScope: true,
      },
    ],
  },

  // 3. Core ledger transactions, splits, transfer pairs, tags, and imports
  {
    tableName: "transactions",
    foreignKeys: [
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: false,
        sameScope: true,
      },
      {
        column: "category_id",
        targetTable: "categories",
        nullable: true,
        sameScope: true,
      },
      {
        column: "fx_snapshot_id",
        targetTable: "fx_snapshots",
        nullable: true,
        sameScope: true,
      },
      {
        column: "payment_method_id",
        targetTable: "payment_methods",
        nullable: true,
        sameScope: true,
      },
    ],
    columnDefaults: {
      posting_kind: "ordinary",
      adjustment_reason: null,
      owner_transfer: false,
    },
  },
  {
    tableName: "category_origins",
    foreignKeys: [
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "rule_id",
        targetTable: "rules",
        nullable: true,
        sameScope: true,
      },
      {
        column: "previous_category_id",
        targetTable: "categories",
        nullable: true,
        sameScope: true,
      },
      {
        column: "category_id",
        targetTable: "categories",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "splits",
    foreignKeys: [
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "category_id",
        targetTable: "categories",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "transfer_pairs",
    foreignKeys: [
      {
        column: "left_transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "right_transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "transaction_tags",
    foreignKeys: [
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "tag_id",
        targetTable: "tags",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "import_batches",
    foreignKeys: [
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "import_rows",
    foreignKeys: [
      {
        column: "batch_id",
        targetTable: "import_batches",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "import_effects",
    foreignKeys: [
      {
        column: "batch_id",
        targetTable: "import_batches",
        nullable: false,
        sameScope: true,
      },
      {
        column: "row_id",
        targetTable: "import_rows",
        nullable: true,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "pair_id",
        targetTable: "transfer_pairs",
        nullable: true,
        sameScope: true,
      },
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "inbox_aliases",
    foreignKeys: [
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "inbox_events",
    foreignKeys: [
      {
        column: "alias_id",
        targetTable: "inbox_aliases",
        nullable: false,
        sameScope: true,
      },
    ],
    columnDefaults: {
      booking_ref: null,
      ingestion_digest: null,
    },
  },
  {
    tableName: "inbox_bookings",
    foreignKeys: [
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "event_id",
        targetTable: "inbox_events",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "booking_confirmations",
    foreignKeys: [
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "batch_id",
        targetTable: "import_batches",
        nullable: true,
        sameScope: true,
      },
      {
        column: "booking_id",
        targetTable: "inbox_bookings",
        nullable: true,
        sameScope: true,
      },
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: true,
        sameScope: true,
      },
      {
        column: "resolves_confirmation_id",
        targetTable: "booking_confirmations",
        nullable: true,
        sameScope: true,
      },
    ],
    selfFkColumn: "resolves_confirmation_id",
    columnDefaults: {
      booking_id: null,
      state: "confirmed",
      account_id: null,
      row_ref: null,
      bank_row_version: null,
      bank_row_payload: null,
      resolves_confirmation_id: null,
    },
  },
  {
    tableName: "booking_review_dismissals",
    foreignKeys: [
      {
        column: "confirmation_id",
        targetTable: "booking_confirmations",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "import_reversals",
    actorRemapCols: ["actor_id"],
    foreignKeys: [
      {
        column: "batch_id",
        targetTable: "import_batches",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "reversal_effects",
    foreignKeys: [
      {
        column: "reversal_id",
        targetTable: "import_reversals",
        nullable: false,
        sameScope: true,
      },
      {
        column: "effect_id",
        targetTable: "import_effects",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "statement_coverage",
    foreignKeys: [
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: false,
        sameScope: true,
      },
      {
        column: "batch_id",
        targetTable: "import_batches",
        nullable: false,
        sameScope: true,
      },
    ],
  },

  // 4. Encrypted documents (re-ingested through documents/store.ts put()) & document relations
  {
    tableName: "documents",
    foreignKeys: [],
    customRestore: "documents",
  },
  {
    tableName: "document_transaction_links",
    foreignKeys: [
      {
        column: "document_id",
        targetTable: "documents",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "receipt_items",
    foreignKeys: [
      {
        column: "document_id",
        targetTable: "documents",
        nullable: false,
        sameScope: true,
      },
      {
        column: "category_id",
        targetTable: "categories",
        nullable: true,
        sameScope: true,
      },
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: true,
        sameScope: true,
      },
    ],
    columnDefaults: {
      asset_id: null,
    },
  },
  {
    tableName: "document_warranty_alerts",
    foreignKeys: [
      {
        column: "document_id",
        targetTable: "documents",
        nullable: false,
        sameScope: true,
      },
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: true,
        sameScope: true,
      },
    ],
    columnDefaults: {
      asset_id: null,
    },
  },

  // 5. Portfolios, trades, contributions, FIFO lots, dividends, BYOK quotes, bonds
  {
    tableName: "portfolios",
    foreignKeys: [
      {
        column: "settlement_account_id",
        targetTable: "accounts",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "trades",
    foreignKeys: [
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
      {
        column: "instrument_id",
        targetTable: "instruments",
        nullable: true,
        sameScope: false,
      },
      {
        column: "settlement_account_id",
        targetTable: "accounts",
        nullable: true,
        sameScope: true,
      },
      {
        column: "linked_transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "supersedes_trade_id",
        targetTable: "trades",
        nullable: true,
        sameScope: true,
      },
    ],
    selfFkColumn: "supersedes_trade_id",
  },
  {
    tableName: "contributions",
    foreignKeys: [
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "lot_runs",
    foreignKeys: [
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
      {
        column: "trigger_trade_id",
        targetTable: "trades",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "lots",
    foreignKeys: [
      {
        column: "run_id",
        targetTable: "lot_runs",
        nullable: false,
        sameScope: true,
      },
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
      {
        column: "instrument_id",
        targetTable: "instruments",
        nullable: false,
        sameScope: false,
      },
      {
        column: "buy_trade_id",
        targetTable: "trades",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "lot_matches",
    foreignKeys: [
      {
        column: "run_id",
        targetTable: "lot_runs",
        nullable: false,
        sameScope: true,
      },
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
      {
        column: "instrument_id",
        targetTable: "instruments",
        nullable: false,
        sameScope: false,
      },
      {
        column: "lot_id",
        targetTable: "lots",
        nullable: false,
        sameScope: true,
      },
      {
        column: "buy_trade_id",
        targetTable: "trades",
        nullable: false,
        sameScope: true,
      },
      {
        column: "sell_trade_id",
        targetTable: "trades",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "dividends",
    foreignKeys: [
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
      {
        column: "instrument_id",
        targetTable: "instruments",
        nullable: false,
        sameScope: false,
      },
      {
        column: "reinvest_trade_id",
        targetTable: "trades",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "byok_market_quotes",
    foreignKeys: [],
  },
  {
    tableName: "bond_positions",
    foreignKeys: [
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "oki_accounts",
    foreignKeys: [
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "oki_classifications",
    columnDefaults: {
      valuation_basis: null,
      issue_price_minor: null,
      nominal_minor: null,
      issue_on: null,
      maturity_on: null,
    },
    foreignKeys: [
      {
        column: "oki_account_id",
        targetTable: "oki_accounts",
        nullable: false,
        sameScope: true,
      },
      {
        column: "instrument_id",
        targetTable: "instruments",
        nullable: true,
        sameScope: false,
      },
      {
        column: "bond_position_id",
        targetTable: "bond_positions",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "oki_cash_events",
    foreignKeys: [
      {
        column: "oki_account_id",
        targetTable: "oki_accounts",
        nullable: false,
        sameScope: true,
      },
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
    ],
  },

  // 6. Crypto, metals, properties, appraisals, loans & installments
  {
    tableName: "crypto_addresses",
    foreignKeys: [],
  },
  {
    tableName: "crypto_balance_observations",
    foreignKeys: [
      {
        column: "address_id",
        targetTable: "crypto_addresses",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "crypto_manual_positions",
    foreignKeys: [],
  },
  {
    tableName: "crypto_reconciliations",
    foreignKeys: [],
  },
  {
    tableName: "metal_lots",
    foreignKeys: [],
  },
  {
    tableName: "appraisals",
    foreignKeys: [
      {
        column: "property_id",
        targetTable: "properties",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "loans",
    foreignKeys: [
      {
        column: "property_id",
        targetTable: "properties",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "installments",
    foreignKeys: [
      {
        column: "loan_id",
        targetTable: "loans",
        nullable: false,
        sameScope: true,
      },
      {
        column: "linked_transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "oki_statements",
    foreignKeys: [
      {
        column: "supersedes_id",
        targetTable: "oki_statements",
        nullable: true,
        sameScope: true,
      },
    ],
    selfFkColumn: "supersedes_id",
  },
  // 6a. Contracts, notice windows, payments & reminders (before flow_occurrences)
  {
    tableName: "contracts",
    foreignKeys: [
      {
        column: "document_id",
        targetTable: "documents",
        nullable: true,
        sameScope: true,
      },
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: true,
        sameScope: true,
      },
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: true,
        sameScope: true,
      },
      {
        column: "subscription_id",
        targetTable: "subscriptions",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "contract_payments",
    foreignKeys: [
      {
        column: "contract_id",
        targetTable: "contracts",
        nullable: false,
        sameScope: true,
      },
      {
        column: "scheduled_flow_id",
        targetTable: "scheduled_flows",
        nullable: true,
        sameScope: true,
      },
      {
        column: "subscription_id",
        targetTable: "subscriptions",
        nullable: true,
        sameScope: true,
      },
    ],
    columnDefaults: {
      inherit_contract_subscription: true,
    },
  },
  {
    tableName: "contract_reminders",
    foreignKeys: [
      {
        column: "contract_id",
        targetTable: "contracts",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "asset_cost_parts",
    foreignKeys: [
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "split_id",
        targetTable: "splits",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "vehicle_energy",
    foreignKeys: [
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "split_id",
        targetTable: "splits",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "property_profiles",
    foreignKeys: [
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "property_usage",
    foreignKeys: [
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "property_ownership",
    foreignKeys: [
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  // M3v2-31: Rent dues must precede flow_occurrences (which references rent_due_id) and rent_receipts
  {
    tableName: "rent_dues",
    foreignKeys: [
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: false,
        sameScope: true,
      },
      {
        column: "usage_id",
        targetTable: "property_usage",
        nullable: false,
        sameScope: true,
      },
      {
        column: "contract_id",
        targetTable: "contracts",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  // M3v2-56: Business profiles & reserves must precede flow_occurrences (which references business_reserve_id)
  {
    tableName: "business_profiles",
    foreignKeys: [],
  },
  {
    tableName: "business_reserves",
    foreignKeys: [
      {
        column: "profile_id",
        targetTable: "business_profiles",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "flow_occurrences",
    foreignKeys: [
      {
        column: "scheduled_flow_id",
        targetTable: "scheduled_flows",
        nullable: true,
        sameScope: true,
      },
      {
        column: "subscription_id",
        targetTable: "subscriptions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "loan_id",
        targetTable: "loans",
        nullable: true,
        sameScope: true,
      },
      {
        column: "oki_statement_id",
        targetTable: "oki_statements",
        nullable: true,
        sameScope: true,
      },
      {
        column: "contract_payment_id",
        targetTable: "contract_payments",
        nullable: true,
        sameScope: true,
      },
      {
        column: "rent_due_id",
        targetTable: "rent_dues",
        nullable: true,
        sameScope: true,
      },
      {
        column: "business_reserve_id",
        targetTable: "business_reserves",
        nullable: true,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
    ],
    columnDefaults: {
      oki_statement_id: null,
      oki_tax_year: null,
      contract_payment_id: null,
      rent_due_id: null,
      business_reserve_id: null,
    },
  },
  {
    tableName: "reserve_payments",
    foreignKeys: [
      {
        column: "reserve_id",
        targetTable: "business_reserves",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "business_invoices",
    foreignKeys: [
      {
        column: "document_id",
        targetTable: "documents",
        nullable: false,
        sameScope: true,
      },
      {
        column: "corrects_id",
        targetTable: "business_invoices",
        nullable: true,
        sameScope: true,
      },
    ],
    selfFkColumn: "corrects_id",
  },
  {
    tableName: "business_cost_allocations",
    foreignKeys: [
      {
        column: "document_id",
        targetTable: "documents",
        nullable: true,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "split_id",
        targetTable: "splits",
        nullable: true,
        sameScope: true,
      },
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "rent_receipts",
    foreignKeys: [
      {
        column: "due_id",
        targetTable: "rent_dues",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "split_id",
        targetTable: "splits",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "rental_deposits",
    foreignKeys: [
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "rental_tax_profiles",
    foreignKeys: [],
    columnDefaults: {
      verified_mixed_excess_split: false,
      verified_related_excess_minor: null,
      verified_revenue_fingerprint: null,
    },
  },
  {
    tableName: "rental_tax_inputs",
    foreignKeys: [],
  },
  {
    tableName: "rental_tax_classifications",
    foreignKeys: [],
  },
  {
    tableName: "inflation_baskets",
    foreignKeys: [],
  },
  {
    tableName: "basket_items",
    foreignKeys: [
      {
        column: "basket_id",
        targetTable: "inflation_baskets",
        nullable: false,
        sameScope: true,
      },
      {
        column: "receipt_item_id",
        targetTable: "receipt_items",
        nullable: false,
        sameScope: false,
      },
    ],
    columnDefaults: {
      confirmed_receipt_revision: null,
      confirmed_label: null,
      confirmed_quantity_milli: null,
      confirmed_amount_minor: null,
    },
  },
  {
    tableName: "portfolio_plans",
    foreignKeys: [],
  },
  {
    tableName: "plan_portfolios",
    foreignKeys: [
      {
        column: "plan_id",
        targetTable: "portfolio_plans",
        nullable: false,
        sameScope: true,
      },
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "plan_targets",
    foreignKeys: [
      {
        column: "plan_id",
        targetTable: "portfolio_plans",
        nullable: false,
        sameScope: true,
      },
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: true,
        sameScope: true,
      },
      {
        column: "instrument_id",
        targetTable: "instruments",
        nullable: true,
        sameScope: false,
      },
    ],
  },
  {
    tableName: "broker_connections",
    foreignKeys: [],
  },
  {
    tableName: "broker_accounts",
    foreignKeys: [
      {
        column: "connection_id",
        targetTable: "broker_connections",
        nullable: false,
        sameScope: true,
      },
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "broker_events",
    foreignKeys: [
      {
        column: "broker_account_id",
        targetTable: "broker_accounts",
        nullable: false,
        sameScope: true,
      },
      {
        column: "trade_id",
        targetTable: "trades",
        nullable: true,
        sameScope: true,
      },
      {
        column: "dividend_id",
        targetTable: "dividends",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "broker_coverage",
    foreignKeys: [
      {
        column: "broker_account_id",
        targetTable: "broker_accounts",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "broker_observations",
    foreignKeys: [
      {
        column: "broker_account_id",
        targetTable: "broker_accounts",
        nullable: false,
        sameScope: true,
      },
      {
        column: "instrument_id",
        targetTable: "instruments",
        nullable: true,
        sameScope: false,
      },
    ],
  },

  // 6b. Multi-currency projects & trip budgets (after properties, documents, categories, transactions, splits)
  {
    tableName: "projects",
    foreignKeys: [
      {
        column: "asset_id",
        targetTable: "properties",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "project_limits",
    foreignKeys: [
      {
        column: "project_id",
        targetTable: "projects",
        nullable: false,
        sameScope: true,
      },
      {
        column: "category_id",
        targetTable: "categories",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "project_parts",
    foreignKeys: [
      {
        column: "project_id",
        targetTable: "projects",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "split_id",
        targetTable: "splits",
        nullable: true,
        sameScope: true,
      },
      {
        column: "category_id",
        targetTable: "categories",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "project_documents",
    foreignKeys: [
      {
        column: "project_id",
        targetTable: "projects",
        nullable: false,
        sameScope: true,
      },
      {
        column: "document_id",
        targetTable: "documents",
        nullable: false,
        sameScope: true,
      },
    ],
  },

  // 6c. Personal loans, shared expenses & local pseudonyms (after transactions, splits)
  {
    tableName: "local_parties",
    foreignKeys: [],
  },
  {
    tableName: "personal_loans",
    foreignKeys: [
      {
        column: "party_id",
        targetTable: "local_parties",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "split_id",
        targetTable: "splits",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "personal_settlements",
    foreignKeys: [
      {
        column: "claim_id",
        targetTable: "personal_loans",
        nullable: false,
        sameScope: true,
      },
      {
        column: "counter_claim_id",
        targetTable: "personal_loans",
        nullable: true,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "fx_snapshot_id",
        targetTable: "fx_snapshots",
        nullable: true,
        sameScope: true,
      },
      {
        column: "category_id",
        targetTable: "categories",
        nullable: true,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "claim_valuations",
    foreignKeys: [
      {
        column: "claim_id",
        targetTable: "personal_loans",
        nullable: false,
        sameScope: true,
      },
    ],
  },

  // 6d. Recurring subscription splits & accruals (after subscriptions, local_parties, personal_loans)
  {
    tableName: "subscription_splits",
    foreignKeys: [
      {
        column: "subscription_id",
        targetTable: "subscriptions",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "subscription_split_participants",
    foreignKeys: [
      {
        column: "split_id",
        targetTable: "subscription_splits",
        nullable: false,
        sameScope: true,
      },
      {
        column: "party_id",
        targetTable: "local_parties",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "subscription_split_accruals",
    foreignKeys: [
      {
        column: "subscription_id",
        targetTable: "subscriptions",
        nullable: false,
        sameScope: true,
      },
      {
        column: "split_id",
        targetTable: "subscription_splits",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "subscription_split_accrual_items",
    foreignKeys: [
      {
        column: "accrual_id",
        targetTable: "subscription_split_accruals",
        nullable: false,
        sameScope: true,
      },
      {
        column: "personal_loan_id",
        targetTable: "personal_loans",
        nullable: false,
        sameScope: true,
      },
    ],
  },

  // 7. Derived wealth projections (validated from archive, recalculated fresh on restore)
  {
    tableName: "valuation_runs",
    foreignKeys: [],
    derivedProjection: true,
  },
  {
    tableName: "wealth_days",
    foreignKeys: [
      {
        column: "run_id",
        targetTable: "valuation_runs",
        nullable: false,
        sameScope: true,
      },
    ],
    derivedProjection: true,
    columnDefaults: {
      receivables_minor: "0",
      payables_minor: "0",
    },
  },
  {
    tableName: "oki_day_components",
    foreignKeys: [
      {
        column: "run_id",
        targetTable: "valuation_runs",
        nullable: false,
        sameScope: true,
      },
      {
        column: "oki_account_id",
        targetTable: "oki_accounts",
        nullable: false,
        sameScope: true,
      },
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
      {
        column: "instrument_id",
        targetTable: "instruments",
        nullable: true,
        sameScope: false,
      },
      {
        column: "bond_position_id",
        targetTable: "bond_positions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "account_id",
        targetTable: "accounts",
        nullable: true,
        sameScope: true,
      },
      {
        column: "cash_event_id",
        targetTable: "oki_cash_events",
        nullable: true,
        sameScope: true,
      },
    ],
    derivedProjection: true,
  },
  {
    tableName: "oki_days",
    foreignKeys: [
      {
        column: "run_id",
        targetTable: "valuation_runs",
        nullable: false,
        sameScope: true,
      },
      {
        column: "portfolio_id",
        targetTable: "portfolios",
        nullable: false,
        sameScope: true,
      },
    ],
    derivedProjection: true,
  },
  // M3v2-53: Guardian-managed virtual family allowances (restoring user becomes active guardian atomically via AFTER INSERT trigger)
  {
    tableName: "allowance_programs",
    actorRemapCols: ["guardian_id"],
    foreignKeys: [],
  },
  {
    tableName: "allowance_jars",
    foreignKeys: [
      {
        column: "program_id",
        targetTable: "allowance_programs",
        nullable: false,
        sameScope: true,
      },
    ],
  },
  {
    tableName: "allowance_entries",
    foreignKeys: [
      {
        column: "program_id",
        targetTable: "allowance_programs",
        nullable: false,
        sameScope: true,
      },
      {
        column: "jar_id",
        targetTable: "allowance_jars",
        nullable: false,
        sameScope: true,
      },
      {
        column: "transaction_id",
        targetTable: "transactions",
        nullable: true,
        sameScope: true,
      },
      {
        column: "split_id",
        targetTable: "splits",
        nullable: true,
        sameScope: true,
      },
    ],
  },
]);

let cachedResolvedSections: readonly RestoreSectionDef[] | null = null;
let cachedSectionByName: ReadonlyMap<string, RestoreSectionDef> | null = null;

/**
 * Lazily resolves RESTORE_SECTIONS against EXPORTABLE_TABLES and validates that
 * every exportable domain table is registered in valid topological FK order.
 */
export function getRestoreSections(): readonly RestoreSectionDef[] {
  if (cachedResolvedSections) {
    return cachedResolvedSections;
  }

  const exportByName = new Map<string, ExportTableDef>(
    EXPORTABLE_TABLES.map((t) => [t.tableName, t]),
  );

  const resolved: RestoreSectionDef[] = [];
  const seenOrder = new Set<string>();
  const restoreTableNames = new Set<string>();

  for (const spec of RESTORE_SECTIONS) {
    if (!SAFE_SQL_IDENTIFIER_RE.test(spec.tableName)) {
      throw new Error(`Invalid restore section name: ${spec.tableName}`);
    }
    if (restoreTableNames.has(spec.tableName)) {
      throw new Error(`Duplicate restore section name: ${spec.tableName}`);
    }
    restoreTableNames.add(spec.tableName);

    let columns: readonly RestoreColumnDef[];
    if (spec.customRestore === "documents") {
      columns = [];
    } else {
      const def = exportByName.get(spec.tableName);
      if (!def) {
        throw new Error(
          `Restore section '${spec.tableName}' is missing from EXPORTABLE_TABLES`,
        );
      }
      const numeric78Cols = NUMERIC78_COLUMNS_BY_TABLE[spec.tableName];
      const actorCols = new Set(spec.actorRemapCols ?? []);
      columns = def.columns.map((col) => ({
        name: col.name,
        kind: numeric78Cols?.has(col.name) ? "numeric78" : col.kind,
        ...(actorCols.has(col.name) ? { remapToActorUserId: true } : {}),
      }));
    }

    for (const col of columns) {
      if (!SAFE_SQL_IDENTIFIER_RE.test(col.name)) {
        throw new Error(
          `Invalid restore column identifier: ${spec.tableName}.${col.name}`,
        );
      }
    }

    for (const fk of spec.foreignKeys) {
      if (
        fk.targetTable !== "instruments" &&
        fk.targetTable !== spec.tableName &&
        !seenOrder.has(fk.targetTable)
      ) {
        throw new Error(
          `Restore section '${spec.tableName}' references '${fk.targetTable}' before it is restored`,
        );
      }
    }

    seenOrder.add(spec.tableName);
    resolved.push(Object.freeze({ ...spec, columns: Object.freeze(columns) }));
  }

  for (const expTable of EXPORTABLE_TABLES) {
    if (!restoreTableNames.has(expTable.tableName)) {
      throw new Error(
        `EXPORTABLE_TABLES entry '${expTable.tableName}' is missing from RESTORE_SECTIONS`,
      );
    }
  }

  cachedResolvedSections = Object.freeze(resolved);
  cachedSectionByName = new Map(resolved.map((s) => [s.tableName, s]));
  return cachedResolvedSections;
}

function getRestoreSectionByName(): ReadonlyMap<string, RestoreSectionDef> {
  if (!cachedSectionByName) {
    getRestoreSections();
  }
  return cachedSectionByName!;
}

export interface RestoreOptions {
  readonly pool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly useBootstrapPool?: boolean;
  readonly expectedEpoch?: bigint;
  readonly includePrivate?: boolean;
  readonly includeShared?: boolean;
  readonly keyring?: KekKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly maxArchiveBytes?: number;
  readonly maxUncompressedBytes?: number;
  readonly maxEntries?: number;
  readonly storageQuotaBudget?: LockedAccountStorageBudget | null;
  readonly onIdMap?: (idMap: ReadonlyMap<string, Id>) => void;
  readonly onBeforeCommit?: () => Promise<void> | void;
}

export interface RegisterRestoreRoutesOptions {
  readonly scopePool?: ScopeDb;
  readonly bootstrapDb?: BootstrapDb;
  readonly useBootstrapPool?: boolean;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly keyring?: KekKeyring;
  readonly documentStorage?: DocumentStorageBackend;
  readonly restoreOptions?: Pick<
    RestoreOptions,
    "maxArchiveBytes" | "maxUncompressedBytes" | "maxEntries" | "onBeforeCommit"
  >;
}

interface ParsedArchive {
  readonly digest: string;
  readonly manifest: RestoreManifestLegacyDto;
  readonly rowsByTable: ReadonlyMap<string, Array<Record<string, unknown>>>;
  readonly documents: readonly ExportDocumentManifestItemDto[];
  readonly documentFilesByPath: ReadonlyMap<string, Buffer>;
  readonly referencedInstrumentIds: ReadonlySet<string>;
  readonly sourceScopeIdByVisibility: ReadonlyMap<"private" | "shared", string>;
  readonly missingTables: readonly string[];
  readonly unknownSections: readonly string[];
}

type TableScopedIdMap = Map<string, Map<string, Id>>;
type ReadonlyTableScopedIdMap = ReadonlyMap<string, ReadonlyMap<string, Id>>;

function setRemappedId(
  idMapByTable: TableScopedIdMap,
  tableName: string,
  oldId: string,
  newId: Id,
): void {
  let tableMap = idMapByTable.get(tableName);
  if (!tableMap) {
    tableMap = new Map<string, Id>();
    idMapByTable.set(tableName, tableMap);
  }
  tableMap.set(oldId.toLowerCase(), newId);
}

function getRemappedId(
  idMapByTable: ReadonlyTableScopedIdMap,
  tableName: string,
  oldId: string,
): Id | undefined {
  return idMapByTable.get(tableName)?.get(oldId.toLowerCase());
}

function computeRestoreConfirmationDigest(
  archiveSha256Hex: string,
  approved: { readonly allowPrivate: boolean; readonly allowShared: boolean },
): string {
  return crypto
    .createHash("sha256")
    .update(
      `tresorium-restore-plan-v1:${archiveSha256Hex.toLowerCase()}:private=${approved.allowPrivate ? "1" : "0"}:shared=${approved.allowShared ? "1" : "0"}`,
    )
    .digest("hex");
}

interface TargetWorkspaceInfo {
  readonly id: Id;
  readonly kind: WorkspaceKind;
  readonly baseCurrency: string;
  readonly timezone: string;
  readonly country: string;
  readonly uiPreferences: unknown;
  readonly privateScope: Scope | null;
  readonly sharedScope: Scope | null;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), "utf8");
  const bufB = Buffer.from(b.toLowerCase(), "utf8");
  return bufA.byteLength === bufB.byteLength && crypto.timingSafeEqual(bufA, bufB);
}

function resolveLimits(options: RestoreOptions): {
  readonly maxArchiveBytes: number;
  readonly maxUncompressedBytes: number;
  readonly maxEntries: number;
} {
  const maxArchiveBytes = Math.min(
    RESTORE_MAX_ARCHIVE_BYTES,
    Math.max(1, Math.trunc(options.maxArchiveBytes ?? RESTORE_MAX_ARCHIVE_BYTES)),
  );
  const maxUncompressedBytes = Math.min(
    RESTORE_MAX_UNCOMPRESSED_BYTES,
    Math.max(
      1,
      Math.trunc(options.maxUncompressedBytes ?? RESTORE_MAX_UNCOMPRESSED_BYTES),
    ),
  );
  const maxEntries = Math.min(
    RESTORE_MAX_ENTRIES,
    Math.max(1, Math.trunc(options.maxEntries ?? RESTORE_MAX_ENTRIES)),
  );
  return { maxArchiveBytes, maxUncompressedBytes, maxEntries };
}

function decodeStrictUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (err) {
    throw new ValidationError(`Archive entry '${label}' is not valid UTF-8`, {
      code: "ARCHIVE_INVALID_ENCODING",
      cause: err,
    });
  }
}

function parseStrictJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ValidationError(`Archive entry '${label}' is not valid JSON`, {
      code: "ARCHIVE_INVALID_JSON",
      cause: err,
    });
  }
}

function assertValidColumnValue(
  tableName: string,
  col: RestoreColumnDef,
  raw: unknown,
): unknown {
  if (raw === null || raw === undefined) {
    return null;
  }
  const label = `${tableName}.${col.name}`;
  switch (col.kind) {
    case "uuid": {
      if (typeof raw !== "string" || !isUuid(raw)) {
        throw new ValidationError(`Invalid UUID at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      return raw.toLowerCase();
    }
    case "text": {
      if (typeof raw !== "string") {
        throw new ValidationError(`Invalid string at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      return raw;
    }
    case "integer": {
      if (typeof raw === "number") {
        if (!Number.isInteger(raw) || raw < -2147483648 || raw > 2147483647) {
          throw new ValidationError(`Invalid 32-bit integer at ${label}`, {
            code: "ARCHIVE_INVALID_VALUE",
          });
        }
        return raw;
      }
      if (typeof raw === "string" && STRICT_INT_RE.test(raw)) {
        const parsed = Number(raw);
        if (
          Number.isInteger(parsed) &&
          parsed >= -2147483648 &&
          parsed <= 2147483647
        ) {
          return parsed;
        }
      }
      throw new ValidationError(`Invalid integer at ${label}`, {
        code: "ARCHIVE_INVALID_VALUE",
      });
    }
    case "bigint": {
      const str =
        typeof raw === "string"
          ? raw
          : typeof raw === "number" && Number.isSafeInteger(raw)
            ? String(raw)
            : null;
      if (str === null || !STRICT_INT_RE.test(str)) {
        throw new ValidationError(`Invalid bigint at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      try {
        return assertPgBigInt(BigInt(str), label).toString(10);
      } catch (err) {
        throw new ValidationError(`Bigint out of range at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
          cause: err,
        });
      }
    }
    case "numeric78": {
      const str =
        typeof raw === "string"
          ? raw
          : typeof raw === "number" && Number.isSafeInteger(raw)
            ? String(raw)
            : null;
      if (str === null || !STRICT_NUMERIC78_RE.test(str)) {
        throw new ValidationError(`Invalid numeric(78,0) at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      return str;
    }
    case "date": {
      if (typeof raw !== "string") {
        throw new ValidationError(`Invalid ISO date at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      try {
        return assertIsoDay(raw);
      } catch (err) {
        throw new ValidationError(`Invalid ISO date at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
          cause: err,
        });
      }
    }
    case "timestamp": {
      if (typeof raw !== "string") {
        throw new ValidationError(`Invalid timestamp at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      const dt = new Date(raw);
      if (Number.isNaN(dt.getTime())) {
        throw new ValidationError(`Invalid timestamp at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      return dt.toISOString();
    }
    case "boolean": {
      if (typeof raw !== "boolean") {
        throw new ValidationError(`Invalid boolean at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      return raw;
    }
    case "intArray": {
      if (!Array.isArray(raw)) {
        throw new ValidationError(`Invalid integer array at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      const out: number[] = [];
      for (const item of raw) {
        if (
          typeof item !== "number" ||
          !Number.isInteger(item) ||
          item < -2147483648 ||
          item > 2147483647
        ) {
          throw new ValidationError(`Invalid integer array item at ${label}`, {
            code: "ARCHIVE_INVALID_VALUE",
          });
        }
        out.push(item);
      }
      return out;
    }
    case "textArray": {
      if (!Array.isArray(raw)) {
        throw new ValidationError(`Invalid text array at ${label}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      const out: string[] = [];
      for (const item of raw) {
        if (typeof item !== "string") {
          throw new ValidationError(`Invalid text array item at ${label}`, {
            code: "ARCHIVE_INVALID_VALUE",
          });
        }
        out.push(item);
      }
      return out;
    }
    case "json": {
      return raw;
    }
  }
}

function sqlCastForColumn(kind: RestoreColumnKind): string {
  switch (kind) {
    case "uuid":
      return "uuid";
    case "text":
      return "text";
    case "integer":
      return "integer";
    case "bigint":
      return "bigint";
    case "numeric78":
      return "numeric(78,0)";
    case "date":
      return "date";
    case "timestamp":
      return "timestamptz";
    case "boolean":
      return "boolean";
    case "json":
      return "jsonb";
    case "intArray":
      return "integer[]";
    case "textArray":
      return "text[]";
  }
}

const ALLOWED_BANK_ROW_PAYLOAD_KEYS = new Set([
  "booked",
  "occurred",
  "amountMinor",
  "currency",
  "payee",
  "title",
  "sourceId",
  "fingerprint",
]);

function validateArchiveBookingConfirmationPayload(
  row: Record<string, unknown>,
  jsonFilename: string,
): void {
  const rowId = String(row.id ?? "unknown");
  const state = String(row.state ?? "confirmed");
  if (
    state !== "confirmed" &&
    state !== "review_required" &&
    state !== "dismissed"
  ) {
    throw new ValidationError(
      `Invalid booking_confirmations.state '${state}' on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }

  const version = row.bank_row_version ?? null;
  const payload = row.bank_row_payload ?? null;
  if (version === null && payload === null) {
    if (state === "review_required") {
      throw new ValidationError(
        `review_required booking_confirmations row '${rowId}' in ${jsonFilename} is missing bank_row_payload`,
        { code: "ARCHIVE_INVALID_VALUE" },
      );
    }
    return;
  }

  if (
    version !== 1 ||
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    throw new ValidationError(
      `Malformed bank_row_version / bank_row_payload pair on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }

  const obj = payload as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_BANK_ROW_PAYLOAD_KEYS.has(key)) {
      throw new ValidationError(
        `Disallowed key '${key}' in booking_confirmations.bank_row_payload on row '${rowId}' in ${jsonFilename}`,
        { code: "ARCHIVE_INVALID_VALUE" },
      );
    }
  }

  if (typeof obj.booked !== "string") {
    throw new ValidationError(
      `Missing or invalid booked date in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }
  try {
    assertIsoDay(obj.booked);
  } catch {
    throw new ValidationError(
      `Invalid booked calendar date in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }

  if (obj.occurred !== undefined && obj.occurred !== null) {
    if (typeof obj.occurred !== "string") {
      throw new ValidationError(
        `Invalid occurred date type in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
        { code: "ARCHIVE_INVALID_VALUE" },
      );
    }
    try {
      assertIsoDay(obj.occurred);
    } catch {
      throw new ValidationError(
        `Invalid occurred calendar date in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
        { code: "ARCHIVE_INVALID_VALUE" },
      );
    }
  }

  if (
    typeof obj.amountMinor !== "string" ||
    !/^-?[1-9][0-9]{0,18}$/.test(obj.amountMinor)
  ) {
    throw new ValidationError(
      `Invalid amountMinor in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }
  try {
    const parsedMinor = assertPgBigInt(
      BigInt(obj.amountMinor),
      "bank_row_payload.amountMinor",
    );
    if (parsedMinor === 0n) {
      throw new Error("zero");
    }
  } catch {
    throw new ValidationError(
      `amountMinor out of signed 64-bit integer range in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }

  if (typeof obj.currency !== "string" || !/^[A-Z]{3}$/.test(obj.currency)) {
    throw new ValidationError(
      `Invalid currency in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }
  try {
    normalizeCurrency(obj.currency);
  } catch {
    throw new ValidationError(
      `Unsupported currency in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }

  if (typeof obj.payee !== "string" || obj.payee.length > 240) {
    throw new ValidationError(
      `Invalid payee in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }
  if (typeof obj.title !== "string" || obj.title.length > 512) {
    throw new ValidationError(
      `Invalid title in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }

  if (obj.sourceId !== undefined && obj.sourceId !== null) {
    if (
      typeof obj.sourceId !== "string" ||
      obj.sourceId.trim().length < 1 ||
      obj.sourceId.trim().length > 256 ||
      obj.sourceId !== obj.sourceId.trim()
    ) {
      throw new ValidationError(
        `Invalid sourceId in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
        { code: "ARCHIVE_INVALID_VALUE" },
      );
    }
  }

  if (obj.fingerprint !== undefined && obj.fingerprint !== null) {
    if (
      typeof obj.fingerprint !== "string" ||
      !SHA256_HEX_RE.test(obj.fingerprint)
    ) {
      throw new ValidationError(
        `Invalid fingerprint in bank_row_payload on row '${rowId}' in ${jsonFilename}`,
        { code: "ARCHIVE_INVALID_VALUE" },
      );
    }
  }
}

function rowVisibilityMatchesManifestView(
  visibility: string,
  view: "mine" | "ours" | "all",
): boolean {
  if (view === "mine") return visibility === "private";
  if (view === "ours") return visibility === "shared";
  return visibility === "private" || visibility === "shared";
}

function sortSelfFkRowsTopologically(
  tableName: string,
  rows: readonly Record<string, unknown>[],
  selfFkColumn: string,
): Array<Record<string, unknown>> {
  const rowById = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    rowById.set(String(row.id), row);
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: Array<Record<string, unknown>> = [];

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new ValidationError(
        `Cyclic self-reference detected in ${tableName}.${selfFkColumn}`,
        { code: "ARCHIVE_FOREIGN_KEY_CYCLE" },
      );
    }
    visiting.add(id);
    const row = rowById.get(id)!;
    const parentId = row[selfFkColumn];
    if (typeof parentId === "string" && parentId.length > 0) {
      if (parentId === id) {
        throw new ValidationError(
          `Direct self-cycle detected in ${tableName}.${selfFkColumn}`,
          { code: "ARCHIVE_FOREIGN_KEY_CYCLE" },
        );
      }
      if (!rowById.has(parentId)) {
        throw new ValidationError(
          `Missing parent ${tableName}.${selfFkColumn} reference '${parentId}'`,
          { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
        );
      }
      visit(parentId);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(row);
  };

  for (const row of rows) {
    visit(String(row.id));
  }
  return ordered;
}

async function parseAndValidateArchive(
  zip: Uint8Array,
  options: RestoreOptions = {},
): Promise<ParsedArchive> {
  if (!(zip instanceof Uint8Array)) {
    throw new ValidationError("Archive payload must be a Uint8Array", {
      code: "ARCHIVE_INVALID",
    });
  }
  const limits = resolveLimits(options);
  if (zip.byteLength === 0) {
    throw new ValidationError("Archive payload is empty", {
      code: "ARCHIVE_EMPTY",
    });
  }
  if (zip.byteLength > limits.maxArchiveBytes) {
    throw new DomainError(
      `Archive exceeds maximum allowed size (${limits.maxArchiveBytes} bytes)`,
      { statusCode: 413, code: "PAYLOAD_TOO_LARGE" },
    );
  }

  const digest = crypto.createHash("sha256").update(zip).digest("hex");

  let reader: ZipReader<Uint8Array>;
  try {
    reader = new ZipReader(new Uint8ArrayReader(zip), { checkSignature: true });
  } catch (err) {
    throw new ValidationError("Unable to open ZIP archive", {
      code: "ARCHIVE_CORRUPT",
      cause: err,
    });
  }

  const entryHashAndSize = new Map<
    string,
    { readonly sha256: string; readonly bytes: number }
  >();
  const jsonBuffers = new Map<string, Buffer>();
  const documentBuffers = new Map<string, Buffer>();

  try {
    let entries: Awaited<ReturnType<typeof reader.getEntries>>;
    try {
      entries = await reader.getEntries();
    } catch (err) {
      throw new ValidationError("Archive is not a valid ZIP file", {
        code: "ARCHIVE_CORRUPT",
        cause: err,
      });
    }

    if (entries.length === 0) {
      throw new ValidationError("ZIP archive contains no files", {
        code: "ARCHIVE_EMPTY",
      });
    }
    if (entries.length > limits.maxEntries) {
      throw new ValidationError(
        `ZIP archive exceeds maximum entry limit (${limits.maxEntries})`,
        { code: "ARCHIVE_TOO_MANY_ENTRIES" },
      );
    }

    const seenExact = new Set<string>();
    const seenLower = new Set<string>();
    let totalUncompressedBytes = 0;

    for (const entry of entries) {
      const name = entry.filename;
      if (
        entry.directory ||
        !entry.getData ||
        typeof name !== "string" ||
        name.length === 0 ||
        name.includes("\\") ||
        name.includes("..") ||
        name.startsWith("/") ||
        !SAFE_ARCHIVE_ENTRY_NAME_RE.test(name)
      ) {
        throw new ValidationError(`Unsafe or disallowed archive path: '${name}'`, {
          code: "ARCHIVE_INVALID_PATH",
        });
      }

      if (entry.encrypted) {
        throw new ValidationError(
          `Encrypted ZIP entry '${name}' is not supported`,
          { code: "ARCHIVE_ENCRYPTED_FORBIDDEN" },
        );
      }

      const lowerName = name.toLowerCase();
      if (seenExact.has(name) || seenLower.has(lowerName)) {
        throw new ValidationError(`Duplicate archive path detected: '${name}'`, {
          code: "ARCHIVE_DUPLICATE_PATH",
        });
      }
      seenExact.add(name);
      seenLower.add(lowerName);

      const isCsv = name.endsWith(".csv");
      const isDocument = name.startsWith("documents/");
      const chunks: Buffer[] = [];
      const hasher = crypto.createHash("sha256");
      let entryBytes = 0;
      const abortController = new AbortController();

      const sink = new WritableStream<Uint8Array>({
        write(chunk) {
          const buf = Buffer.from(
            chunk.buffer,
            chunk.byteOffset,
            chunk.byteLength,
          );
          entryBytes += buf.byteLength;
          totalUncompressedBytes += buf.byteLength;

          if (totalUncompressedBytes > limits.maxUncompressedBytes) {
            abortController.abort();
            throw new ValidationError(
              `Uncompressed archive size exceeds limit (${limits.maxUncompressedBytes} bytes)`,
              { code: "ARCHIVE_UNCOMPRESSED_LIMIT_EXCEEDED" },
            );
          }
          if (isDocument && entryBytes > MAX_DOCUMENT_BYTES) {
            abortController.abort();
            throw new ValidationError(
              `Document entry '${name}' exceeds maximum document size (${MAX_DOCUMENT_BYTES} bytes)`,
              { code: "ARCHIVE_DOCUMENT_TOO_LARGE" },
            );
          }

          hasher.update(buf);
          // JSON is the sole source of truth; CSV entries are hash-verified only and never buffered
          if (!isCsv) {
            chunks.push(Buffer.from(buf));
          }
        },
      });

      try {
        await entry.getData(sink, {
          checkSignature: true,
          signal: abortController.signal,
        });
      } catch (err) {
        if (err instanceof DomainError) throw err;
        throw new ValidationError(`Failed to decompress archive entry '${name}'`, {
          code: "ARCHIVE_CORRUPT",
          cause: err,
        });
      }

      entryHashAndSize.set(name, {
        sha256: hasher.digest("hex"),
        bytes: entryBytes,
      });

      if (!isCsv) {
        const joined = Buffer.concat(chunks);
        if (isDocument) {
          documentBuffers.set(name, joined);
        } else {
          jsonBuffers.set(name, joined);
        }
      }
    }
  } finally {
    await reader.close().catch(() => undefined);
  }

  const manifestBuf = jsonBuffers.get("manifest.json");
  if (!manifestBuf) {
    throw new ValidationError("Archive is missing manifest.json", {
      code: "ARCHIVE_MISSING_MANIFEST",
    });
  }

  const manifestParsedRaw = parseStrictJson(
    decodeStrictUtf8(manifestBuf, "manifest.json"),
    "manifest.json",
  );
  const manifest = validateInput(
    RestoreManifestLegacySchema,
    manifestParsedRaw,
    {
      code: "ARCHIVE_INVALID_MANIFEST",
      message: "Archive manifest.json failed strict schema validation",
    },
  );

  // Verify manifest country (ISO-3166 alpha-2) and IANA timezone strictly
  if (!/^[A-Z]{2}$/i.test(manifest.country.trim())) {
    throw new ValidationError(
      `Invalid archive country code '${manifest.country}'`,
      { code: "ARCHIVE_INVALID_MANIFEST" },
    );
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: manifest.timezone });
  } catch {
    throw new ValidationError(
      `Invalid archive IANA timezone '${manifest.timezone}'`,
      { code: "ARCHIVE_INVALID_MANIFEST" },
    );
  }

  // Verify manifest.wealth consistency, bounded wealthPeriod span, and catalog instruments
  if (manifest.wealth) {
    if (manifest.wealth.view !== manifest.view) {
      throw new ValidationError(
        `Archive manifest.wealth.view ('${manifest.wealth.view}') does not match manifest.view ('${manifest.view}')`,
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    if (
      manifest.wealth.baseCurrency.trim().toUpperCase() !==
      manifest.baseCurrency.trim().toUpperCase()
    ) {
      throw new ValidationError(
        `Archive manifest.wealth.baseCurrency ('${manifest.wealth.baseCurrency}') does not match manifest.baseCurrency ('${manifest.baseCurrency}')`,
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    if (
      manifest.wealth.country.trim().toUpperCase() !==
      manifest.country.trim().toUpperCase()
    ) {
      throw new ValidationError(
        `Archive manifest.wealth.country ('${manifest.wealth.country}') does not match manifest.country ('${manifest.country}')`,
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    if (manifest.wealth.timezone !== manifest.timezone) {
      throw new ValidationError(
        `Archive manifest.wealth.timezone ('${manifest.wealth.timezone}') does not match manifest.timezone ('${manifest.timezone}')`,
        { code: "ARCHIVE_INVALID_MANIFEST" },
      );
    }
    validateWealthDaySpan(
      manifest.wealth.wealthPeriod.from,
      manifest.wealth.wealthPeriod.to,
      "manifest.wealth.wealthPeriod",
    );
    for (const inst of manifest.wealth.referenceCatalog.instruments) {
      normalizeAndValidateCatalogInstrument(inst);
    }
  }

  // Verify manifest.files completeness, uniqueness, exact byte sizes, and SHA-256 checksums
  const declaredPaths = new Set<string>();
  const fileMetaByPath = new Map<
    string,
    { readonly sha256: string; readonly bytes: number; readonly rows: number }
  >();
  for (const fileMeta of manifest.files) {
    if (declaredPaths.has(fileMeta.path)) {
      throw new ValidationError(
        `Duplicate file path in manifest.json: '${fileMeta.path}'`,
        { code: "ARCHIVE_DUPLICATE_PATH" },
      );
    }
    declaredPaths.add(fileMeta.path);
    fileMetaByPath.set(fileMeta.path, fileMeta);

    const actual = entryHashAndSize.get(fileMeta.path);
    if (!actual) {
      throw new ValidationError(
        `Manifest declares missing archive entry '${fileMeta.path}'`,
        { code: "ARCHIVE_MISSING_ENTRY" },
      );
    }
    if (
      actual.bytes !== fileMeta.bytes ||
      !timingSafeHexEqual(actual.sha256, fileMeta.sha256)
    ) {
      throw new ValidationError(
        `Integrity hash mismatch for archive entry '${fileMeta.path}'`,
        { code: "ARCHIVE_HASH_MISMATCH" },
      );
    }
  }

  for (const zipPath of entryHashAndSize.keys()) {
    if (zipPath === "manifest.json") continue;
    if (!declaredPaths.has(zipPath)) {
      throw new ValidationError(
        `Archive contains undeclared entry '${zipPath}' not listed in manifest.json`,
        { code: "ARCHIVE_UNDECLARED_ENTRY" },
      );
    }
  }

  const unknownSections: string[] = [];
  const restoreSectionByName = getRestoreSectionByName();
  for (const fileMeta of manifest.files) {
    if (!fileMeta.path.endsWith(".json")) continue;
    if (fileMeta.path === "documents.json") continue;
    const tableName = fileMeta.path.slice(0, -".json".length);
    if (!restoreSectionByName.has(tableName)) {
      const listedInM3v2 =
        manifest.wealth?.extensions?.m3v2?.sections.includes(tableName) ?? false;
      if (listedInM3v2) {
        unknownSections.push(tableName);
      } else {
        throw new ValidationError(
          `Archive contains unrecognized data table '${fileMeta.path}'`,
          { code: "ARCHIVE_UNKNOWN_TABLE" },
        );
      }
    }
  }

  // Parse & validate documents.json + verify binary blobs match declared plain SHA-256
  const documents: ExportDocumentManifestItemDto[] = [];
  const docScopeById = new Map<string, string>();
  const seenDocZipPaths = new Set<string>();
  const documentsJsonBuf = jsonBuffers.get("documents.json");
  if (!manifest.documentsIncluded && (documentsJsonBuf || documentBuffers.size > 0)) {
    throw new ValidationError(
      "Archive declares documentsIncluded=false but contains documents.json or document binaries",
      { code: "ARCHIVE_INVALID_MANIFEST" },
    );
  }
  if (manifest.documentsIncluded && !documentsJsonBuf) {
    throw new ValidationError(
      "Manifest declares documentsIncluded=true but documents.json is missing",
      { code: "ARCHIVE_MISSING_ENTRY" },
    );
  }
  if (documentsJsonBuf) {
    const rawDocs = parseStrictJson(
      decodeStrictUtf8(documentsJsonBuf, "documents.json"),
      "documents.json",
    );
    if (!Array.isArray(rawDocs)) {
      throw new ValidationError("documents.json must be a JSON array", {
        code: "ARCHIVE_INVALID_JSON",
      });
    }
    const docsMeta = fileMetaByPath.get("documents.json");
    if (docsMeta && rawDocs.length !== docsMeta.rows) {
      throw new ValidationError("documents.json row count mismatch", {
        code: "ARCHIVE_ROW_COUNT_MISMATCH",
      });
    }
    for (const rawDoc of rawDocs) {
      const doc = validateInput(ExportDocumentManifestItemSchema, rawDoc, {
        code: "ARCHIVE_INVALID_VALUE",
        message: "Invalid document metadata entry in documents.json",
      });
      if (!rowVisibilityMatchesManifestView(doc.visibility, manifest.view)) {
        throw new ValidationError(
          `Document '${doc.id}' visibility '${doc.visibility}' violates manifest view '${manifest.view}'`,
          { code: "ARCHIVE_VIEW_MISMATCH" },
        );
      }
      const docIdLower = doc.id.toLowerCase();
      if (docScopeById.has(docIdLower)) {
        throw new ValidationError(`Duplicate document id '${doc.id}'`, {
          code: "ARCHIVE_DUPLICATE_ID",
        });
      }
      if (seenDocZipPaths.has(doc.zipPath)) {
        throw new ValidationError(
          `Duplicate document zipPath '${doc.zipPath}' in documents.json`,
          { code: "ARCHIVE_DUPLICATE_PATH" },
        );
      }
      const blob = documentBuffers.get(doc.zipPath);
      const blobCheck = entryHashAndSize.get(doc.zipPath);
      if (!blob || !blobCheck) {
        throw new ValidationError(
          `Document binary '${doc.zipPath}' referenced in documents.json is missing`,
          { code: "ARCHIVE_MISSING_ENTRY" },
        );
      }
      if (
        blob.byteLength !== doc.plainSizeBytes ||
        !timingSafeHexEqual(blobCheck.sha256, doc.plainSha256Hex)
      ) {
        throw new ValidationError(
          `Document binary '${doc.zipPath}' fails plain SHA-256 or size verification`,
          { code: "ARCHIVE_HASH_MISMATCH" },
        );
      }
      seenDocZipPaths.add(doc.zipPath);
      docScopeById.set(docIdLower, doc.scopeId.toLowerCase());
      documents.push(doc);
    }
  }
  for (const docZipPath of documentBuffers.keys()) {
    if (!seenDocZipPaths.has(docZipPath)) {
      throw new ValidationError(
        `Archive document entry '${docZipPath}' is not referenced by documents.json`,
        { code: "ARCHIVE_UNDECLARED_ENTRY" },
      );
    }
  }

  // Parse & validate all domain tables from JSON (source of truth)
  const rowsByTable = new Map<string, Array<Record<string, unknown>>>();
  const rowScopeByTableAndId = new Map<string, Map<string, string>>();
  rowScopeByTableAndId.set("documents", docScopeById);

  const missingTables: string[] = [];
  const sourcePrivateScopes = new Set<string>();
  const sourcePrivateOwners = new Set<string>();
  const sourceSharedScopes = new Set<string>();

  const registerSourceScope = (
    scopeId: string,
    visibility: string,
    ownerUserId: string | null,
  ): void => {
    if (visibility === "private") {
      sourcePrivateScopes.add(scopeId);
      if (ownerUserId) sourcePrivateOwners.add(ownerUserId);
      if (sourcePrivateScopes.size > 1 || sourcePrivateOwners.size > 1) {
        throw new ValidationError(
          "Archive cannot contain rows from multiple distinct private scopes",
          { code: "ARCHIVE_INVALID_SCOPES" },
        );
      }
    } else if (visibility === "shared") {
      sourceSharedScopes.add(scopeId);
      if (sourceSharedScopes.size > 1) {
        throw new ValidationError(
          "Archive cannot contain rows from multiple distinct shared scopes",
          { code: "ARCHIVE_INVALID_SCOPES" },
        );
      }
    } else {
      throw new ValidationError(`Invalid visibility value '${visibility}'`, {
        code: "ARCHIVE_INVALID_VALUE",
      });
    }
    if (sourcePrivateScopes.has(scopeId) && sourceSharedScopes.has(scopeId)) {
      throw new ValidationError(
        `Archive scope '${scopeId}' appears with conflicting visibilities`,
        { code: "ARCHIVE_INVALID_SCOPES" },
      );
    }
  };

  for (const doc of documents) {
    registerSourceScope(doc.scopeId.toLowerCase(), doc.visibility, null);
  }

  const manifestWorkspaceIdLower = manifest.workspaceId.toLowerCase();

  const restoreSections = getRestoreSections();
  for (const section of restoreSections) {
    if (section.customRestore === "documents") {
      continue;
    }
    const jsonFilename = `${section.tableName}.json`;
    const fileBuf = jsonBuffers.get(jsonFilename);
    if (!fileBuf) {
      missingTables.push(section.tableName);
      rowsByTable.set(section.tableName, []);
      rowScopeByTableAndId.set(section.tableName, new Map());
      continue;
    }

    const parsedRaw = parseStrictJson(
      decodeStrictUtf8(fileBuf, jsonFilename),
      jsonFilename,
    );
    if (!Array.isArray(parsedRaw)) {
      throw new ValidationError(`${jsonFilename} must contain a JSON array`, {
        code: "ARCHIVE_INVALID_JSON",
      });
    }
    const fileMeta = fileMetaByPath.get(jsonFilename);
    if (fileMeta && parsedRaw.length !== fileMeta.rows) {
      throw new ValidationError(
        `${jsonFilename} row count (${parsedRaw.length}) does not match manifest (${fileMeta.rows})`,
        { code: "ARCHIVE_ROW_COUNT_MISMATCH" },
      );
    }

    const idToScope = new Map<string, string>();
    const normalizedRows: Array<Record<string, unknown>> = [];

    for (const rawRow of parsedRaw) {
      if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) {
        throw new ValidationError(`Invalid row object in ${jsonFilename}`, {
          code: "ARCHIVE_INVALID_VALUE",
        });
      }
      const rawObj = rawRow as Record<string, unknown>;
      const normalized: Record<string, unknown> = {};
      for (const col of section.columns) {
        let rawValue: unknown;
        if (
          rawObj[col.name] === undefined &&
          section.columnDefaults &&
          Object.hasOwn(section.columnDefaults, col.name)
        ) {
          if (
            section.tableName === "contract_payments" &&
            col.name === "inherit_contract_subscription" &&
            rawObj.scheduled_flow_id !== null &&
            rawObj.scheduled_flow_id !== undefined
          ) {
            rawValue = false;
          } else {
            rawValue = section.columnDefaults[col.name];
          }
        } else {
          rawValue = rawObj[col.name];
        }
        normalized[col.name] = assertValidColumnValue(
          section.tableName,
          col,
          rawValue,
        );
      }

      const rowId = normalized.id;
      const rowWsId = normalized.workspace_id;
      const rowScopeId = normalized.scope_id;
      const rowOwnerId = normalized.owner_user_id;
      const rowVisibility = normalized.visibility;

      if (
        typeof rowId !== "string" ||
        typeof rowWsId !== "string" ||
        typeof rowScopeId !== "string" ||
        typeof rowOwnerId !== "string" ||
        (rowVisibility !== "private" && rowVisibility !== "shared")
      ) {
        throw new ValidationError(
          `Row in ${jsonFilename} is missing required scope identity columns`,
          { code: "ARCHIVE_INVALID_VALUE" },
        );
      }

      if (rowWsId !== manifestWorkspaceIdLower) {
        throw new ValidationError(
          `Row '${rowId}' in ${jsonFilename} belongs to foreign workspace '${rowWsId}'`,
          { code: "ARCHIVE_WORKSPACE_MISMATCH" },
        );
      }

      if (!rowVisibilityMatchesManifestView(rowVisibility, manifest.view)) {
        throw new ValidationError(
          `Row '${rowId}' in ${jsonFilename} has visibility '${rowVisibility}' outside manifest view '${manifest.view}'`,
          { code: "ARCHIVE_VIEW_MISMATCH" },
        );
      }

      if (idToScope.has(rowId)) {
        throw new ValidationError(
          `Duplicate row id '${rowId}' in ${jsonFilename}`,
          { code: "ARCHIVE_DUPLICATE_ID" },
        );
      }

      if (section.tableName === "booking_confirmations") {
        validateArchiveBookingConfirmationPayload(normalized, jsonFilename);
      } else if (
        section.tableName === "inbox_events" &&
        normalized.ingestion_digest !== null &&
        normalized.ingestion_digest !== undefined &&
        (typeof normalized.ingestion_digest !== "string" ||
          !SHA256_HEX_RE.test(normalized.ingestion_digest))
      ) {
        throw new ValidationError(
          `Invalid inbox_events.ingestion_digest on row '${rowId}' in ${jsonFilename}`,
          { code: "ARCHIVE_INVALID_VALUE" },
        );
      }

      registerSourceScope(rowScopeId, rowVisibility, rowOwnerId);
      idToScope.set(rowId, rowScopeId);
      normalizedRows.push(normalized);
    }

    rowsByTable.set(section.tableName, normalizedRows);
    rowScopeByTableAndId.set(section.tableName, idToScope);
  }

  // Full FK integrity & same-scope validation across ALL sections + self-FK cycle checks
  const referencedInstrumentIds = new Set<string>();
  const catalogInstrumentIds = new Set(
    (manifest.wealth?.referenceCatalog.instruments ?? []).map((i) =>
      i.id.toLowerCase(),
    ),
  );

  for (const section of restoreSections) {
    if (section.customRestore === "documents") continue;
    const rows = rowsByTable.get(section.tableName) ?? [];
    for (const row of rows) {
      const rowScopeId = String(row.scope_id);
      for (const fk of section.foreignKeys) {
        const fkVal = row[fk.column];
        if (fkVal === null || fkVal === undefined) {
          if (!fk.nullable) {
            throw new ValidationError(
              `Missing required foreign key ${section.tableName}.${fk.column} on row '${String(row.id)}'`,
              { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
            );
          }
          continue;
        }
        if (typeof fkVal !== "string" || !isUuid(fkVal)) {
          throw new ValidationError(
            `Malformed foreign key UUID at ${section.tableName}.${fk.column}`,
            { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
          );
        }
        if (fk.targetTable === "instruments") {
          referencedInstrumentIds.add(fkVal);
          if (manifest.wealth && !catalogInstrumentIds.has(fkVal)) {
            throw new ValidationError(
              `Instrument '${fkVal}' referenced by ${section.tableName}.${fk.column} is absent from manifest reference catalog`,
              { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
            );
          }
          continue;
        }
        const targetMap = rowScopeByTableAndId.get(fk.targetTable);
        const targetScopeId = targetMap?.get(fkVal);
        if (!targetScopeId) {
          throw new ValidationError(
            `Dangling foreign key ${section.tableName}.${fk.column} -> ${fk.targetTable}('${fkVal}')`,
            { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
          );
        }
        if (fk.sameScope !== false && targetScopeId !== rowScopeId) {
          throw new ValidationError(
            `Cross-scope foreign key violation at ${section.tableName}.${fk.column} -> ${fk.targetTable}('${fkVal}')`,
            { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
          );
        }
      }

      if (
        section.tableName === "rules" &&
        row.filters !== null &&
        typeof row.filters === "object" &&
        !Array.isArray(row.filters)
      ) {
        const filtersObj = row.filters as Record<string, unknown>;
        if (
          filtersObj.accountId !== undefined &&
          filtersObj.accountId !== null
        ) {
          if (
            typeof filtersObj.accountId !== "string" ||
            !isUuid(filtersObj.accountId)
          ) {
            throw new ValidationError(
              `Malformed foreign key UUID at rules.filters.accountId on row '${String(row.id)}'`,
              { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
            );
          }
          const accIdLower = filtersObj.accountId.toLowerCase();
          const targetScopeId = rowScopeByTableAndId
            .get("accounts")
            ?.get(accIdLower);
          if (!targetScopeId) {
            throw new ValidationError(
              `Dangling foreign key rules.filters.accountId -> accounts('${accIdLower}')`,
              { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
            );
          }
          if (targetScopeId !== rowScopeId) {
            throw new ValidationError(
              `Cross-scope foreign key violation at rules.filters.accountId -> accounts('${accIdLower}')`,
              { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
            );
          }
        }
      }
    }

    if (section.selfFkColumn && rows.length > 0) {
      const sorted = sortSelfFkRowsTopologically(
        section.tableName,
        rows,
        section.selfFkColumn,
      );
      rowsByTable.set(section.tableName, sorted);
    }
  }

  // Validate active valuation_runs day spans when present so unbounded spans fail at preview time
  let activeRunFrom: Day | null = null;
  let activeRunTo: Day | null = null;
  for (const run of rowsByTable.get("valuation_runs") ?? []) {
    if (run.is_active !== true) continue;
    const f = typeof run.from_day === "string" ? (run.from_day as Day) : null;
    const t = typeof run.to_day === "string" ? (run.to_day as Day) : null;
    validateWealthDaySpan(f, t, "valuation_runs");
    if (f && (!activeRunFrom || f < activeRunFrom)) activeRunFrom = f;
    if (t && (!activeRunTo || t > activeRunTo)) activeRunTo = t;
  }
  if (activeRunFrom !== null || activeRunTo !== null) {
    validateWealthDaySpan(activeRunFrom, activeRunTo, "valuation_runs");
  }

  const sourceScopeIdByVisibility = new Map<"private" | "shared", string>();
  const archiveScopeVisibilityById = new Map<string, "private" | "shared">();
  const singlePrivateScope = [...sourcePrivateScopes][0];
  if (singlePrivateScope) {
    sourceScopeIdByVisibility.set("private", singlePrivateScope);
    archiveScopeVisibilityById.set(singlePrivateScope, "private");
  }
  const singleSharedScope = [...sourceSharedScopes][0];
  if (singleSharedScope) {
    sourceScopeIdByVisibility.set("shared", singleSharedScope);
    archiveScopeVisibilityById.set(singleSharedScope, "shared");
  }

  if (manifest.wealth) {
    validatePermittedQuotesProvenance(
      manifest.wealth.referenceCatalog.permittedQuotes,
      archiveScopeVisibilityById,
      manifest.view,
    );
  }

  return {
    digest,
    manifest,
    rowsByTable,
    documents,
    documentFilesByPath: documentBuffers,
    referencedInstrumentIds,
    sourceScopeIdByVisibility,
    missingTables,
    unknownSections,
  };
}

export function pruneRestorableModuleCandidates(
  rawModules: readonly string[],
  targetKind: WorkspaceKind,
  options: { readonly releasedModules?: ReadonlySet<ModuleKey> } = {},
): { readonly modules: ModuleKey[]; readonly omittedModules: string[] } {
  const released = options.releasedModules ?? RELEASED_MODULES;
  const omittedModules: string[] = [];
  const candidateSet = new Set<ModuleKey>();

  for (const rawKey of rawModules) {
    if (!isModuleKey(rawKey)) {
      omittedModules.push(`module:${rawKey}`);
      continue;
    }
    if (
      NON_AUTO_ENABLED_RESTORE_MODULES.has(rawKey) ||
      !released.has(rawKey)
    ) {
      omittedModules.push(`module:${rawKey}`);
      continue;
    }
    candidateSet.add(rawKey);
  }

  // Iteratively prune any candidate violating requiredWorkspaceKind or missing
  // a required parent dependency until fixed point so valid modules survive
  // even when 2+ invalid modules are present simultaneously.
  let changed = true;
  while (changed) {
    changed = false;
    for (const mod of [...candidateSet]) {
      const def = MODULE_CATALOG[mod];
      const kindMismatch =
        def.requiredWorkspaceKind !== null &&
        def.requiredWorkspaceKind !== targetKind;
      const missingDependency = def.requires.some(
        (req) => !candidateSet.has(req),
      );
      if (kindMismatch || missingDependency) {
        candidateSet.delete(mod);
        omittedModules.push(`module:${mod}`);
        changed = true;
      }
    }
  }

  const validated = validateModules([...candidateSet], targetKind);
  return { modules: validated, omittedModules };
}

function resolveRestorableModules(
  manifest: RestoreManifestLegacyDto,
  targetKind: WorkspaceKind,
): { readonly modules: ModuleKey[]; readonly omittedModules: string[] } {
  const rawModules = manifest.wealth?.enabledModules ?? manifest.enabledModules;
  return pruneRestorableModuleCandidates(rawModules, targetKind);
}

function resolveApprovedVisibilities(options: RestoreOptions): {
  readonly allowPrivate: boolean;
  readonly allowShared: boolean;
} {
  const allowPrivate = options.includePrivate !== false;
  const allowShared = options.includeShared === true;
  if (!allowPrivate && !allowShared) {
    throw new ValidationError(
      "At least one target scope (private or shared) must be selected for restore",
      { code: "NO_RESTORE_SCOPES_SELECTED" },
    );
  }
  return { allowPrivate, allowShared };
}

function isApprovedVisibility(
  visibility: unknown,
  approved: { readonly allowPrivate: boolean; readonly allowShared: boolean },
): visibility is "private" | "shared" {
  return (
    (visibility === "private" && approved.allowPrivate) ||
    (visibility === "shared" && approved.allowShared)
  );
}

async function loadAndValidateTargetWorkspace(
  tx: Tx,
  ctx: Ctx,
  parsed: ParsedArchive,
  approved: { readonly allowPrivate: boolean; readonly allowShared: boolean },
  options: { readonly forUpdate: boolean },
): Promise<{
  readonly workspace: TargetWorkspaceInfo;
  readonly targetScopesByVisibility: ReadonlyMap<"private" | "shared", Scope>;
}> {
  if (ctx.role !== "owner") {
    throw new ForbiddenError("Only workspace owners may restore archives", {
      code: "INSUFFICIENT_SCOPE",
    });
  }

  if (options.forUpdate) {
    await tx.client.query(
      "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0))",
      [`tresorium:restore:${ctx.workspace_id}`],
    );
  }

  const wsRes = await tx.client.query<{
    id: string;
    kind: WorkspaceKind;
    base_currency: string;
    timezone: string;
    country: string;
    ui_preferences: unknown;
  }>(
    `SELECT id, kind, base_currency, timezone, country, ui_preferences
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1${options.forUpdate ? " FOR UPDATE" : ""}`,
  );
  const wsRow = wsRes.rows[0];
  if (!wsRow) {
    throw new ForbiddenError("Target workspace is not accessible", {
      code: "FORBIDDEN_SCOPE_CONTEXT",
    });
  }

  if (wsRow.kind !== parsed.manifest.workspaceKind) {
    throw new ConflictError(
      `Target workspace kind '${wsRow.kind}' does not match archive kind '${parsed.manifest.workspaceKind}'`,
      { code: "RESTORE_WORKSPACE_KIND_MISMATCH" },
    );
  }

  const scopesRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    owner_user_id: string;
    visibility: "private" | "shared";
  }>(
    `SELECT id, workspace_id, owner_user_id, visibility
     FROM public.scopes
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND (
         visibility = 'shared'
         OR (visibility = 'private' AND owner_user_id = app_rls.ctx_user_id())
       )
     ORDER BY visibility ASC, id ASC`,
  );

  let privateScope: Scope | null = null;
  let sharedScope: Scope | null = null;
  for (const row of scopesRes.rows) {
    const scopeObj: Scope = {
      workspace_id: row.workspace_id,
      scope_id: row.id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    };
    if (row.visibility === "private" && privateScope === null) {
      privateScope = scopeObj;
    } else if (row.visibility === "shared" && sharedScope === null) {
      sharedScope = scopeObj;
    }
  }

  const targetScopesByVisibility = new Map<"private" | "shared", Scope>();
  if (approved.allowPrivate && privateScope) {
    targetScopesByVisibility.set("private", privateScope);
  }
  if (approved.allowShared && sharedScope) {
    targetScopesByVisibility.set("shared", sharedScope);
  }

  // Ensure every visibility actually present among approved rows has a target scope
  let needsPrivate = false;
  let needsShared = false;
  for (const rows of parsed.rowsByTable.values()) {
    for (const r of rows) {
      if (r.visibility === "private" && approved.allowPrivate) {
        needsPrivate = true;
      } else if (r.visibility === "shared" && approved.allowShared) {
        needsShared = true;
      }
    }
  }
  for (const doc of parsed.documents) {
    if (doc.visibility === "private" && approved.allowPrivate) {
      needsPrivate = true;
    } else if (doc.visibility === "shared" && approved.allowShared) {
      needsShared = true;
    }
  }

  if (
    (needsPrivate && !targetScopesByVisibility.has("private")) ||
    (needsShared && !targetScopesByVisibility.has("shared"))
  ) {
    throw new ConflictError(
      "Target workspace is missing a required private or shared scope",
      { code: "RESTORE_TARGET_SCOPE_MISSING" },
    );
  }

  const targetScopeIds = [...targetScopesByVisibility.values()].map(
    (s) => s.scope_id,
  );
  if (targetScopeIds.length === 0) {
    throw new ConflictError("No eligible target scopes available for restore", {
      code: "RESTORE_TARGET_SCOPE_MISSING",
    });
  }

  // Check emptiness across ALL caller-visible workspace scopes (private + shared)
  // and across ALL exportable domain tables, documents, and non-exported tenant
  // tables in a single round-trip so single-scope selection cannot bypass the
  // empty-workspace gate or overwrite config of an active workspace.
  const allVisibleScopeIds = [privateScope, sharedScope]
    .filter((s): s is Scope => s !== null)
    .map((s) => s.scope_id);
  const checkTableNames = [
    ...EXPORTABLE_TABLES.map((t) => t.tableName),
    "documents",
    ...NON_EXPORTED_SCOPED_EMPTY_CHECK_TABLES,
  ];
  const existsClauses = checkTableNames.map(
    (t) =>
      `SELECT '${t}' AS table_name WHERE EXISTS (SELECT 1 FROM public.${t} WHERE scope_id = ANY($1::uuid[]) LIMIT 1)`,
  );
  const nonEmptyRes = await tx.client.query<{ table_name: string }>(
    `SELECT table_name FROM (${existsClauses.join(" UNION ALL ")}) AS non_empty LIMIT 1`,
    [allVisibleScopeIds],
  );
  if (nonEmptyRes.rows.length > 0) {
    throw new ConflictError(
      `Target workspace is not empty (existing rows in '${nonEmptyRes.rows[0]!.table_name}')`,
      { code: "RESTORE_TARGET_NOT_EMPTY" },
    );
  }

  // Also check guardian-hidden shared allowance programs via narrow boolean-only
  // definer helper so an unassigned owner cannot restore over another guardian's program (I11).
  const hiddenAllowanceRes = await tx.client.query<{ has_data: boolean }>(
    `SELECT CASE
       WHEN pg_catalog.to_regprocedure('app_rls.workspace_has_hidden_allowance_data()') IS NOT NULL
       THEN app_rls.workspace_has_hidden_allowance_data()
       ELSE false
     END AS has_data`,
  );
  if (hiddenAllowanceRes.rows[0]?.has_data === true) {
    throw new ConflictError("Target workspace is not empty", {
      code: "RESTORE_TARGET_NOT_EMPTY",
    });
  }

  return {
    workspace: {
      id: wsRow.id,
      kind: wsRow.kind,
      baseCurrency: wsRow.base_currency,
      timezone: wsRow.timezone,
      country: wsRow.country,
      uiPreferences: wsRow.ui_preferences,
      privateScope,
      sharedScope,
    },
    targetScopesByVisibility,
  };
}

function buildRestorePlan(
  parsed: ParsedArchive,
  targetKind: WorkspaceKind,
  approved: { readonly allowPrivate: boolean; readonly allowShared: boolean },
): RestorePlan {
  const counts: Record<string, number> = {};
  for (const section of getRestoreSections()) {
    if (section.customRestore === "documents") {
      const approvedDocs = parsed.documents.filter((d) =>
        isApprovedVisibility(d.visibility, approved),
      );
      if (parsed.manifest.documentsIncluded || approvedDocs.length > 0) {
        counts.documents = approvedDocs.length;
      }
      continue;
    }
    if (parsed.missingTables.includes(section.tableName)) {
      continue;
    }
    const rows = parsed.rowsByTable.get(section.tableName) ?? [];
    const approvedCount = rows.filter((r) =>
      isApprovedVisibility(r.visibility, approved),
    ).length;
    counts[section.tableName] = approvedCount;
  }

  const { modules, omittedModules } = resolveRestorableModules(
    parsed.manifest,
    targetKind,
  );

  const missing: string[] = [];
  if (!parsed.manifest.wealth) {
    missing.push("manifest.wealth");
  } else if (!parsed.manifest.wealth.extensions?.m3v2) {
    missing.push("manifest.wealth.extensions.m3v2");
  }
  for (const tbl of parsed.missingTables) {
    missing.push(`section:${tbl}`);
  }
  for (const sec of parsed.unknownSections) {
    missing.push(`unsupported_section:${sec}`);
  }
  for (const mod of omittedModules) {
    missing.push(mod);
  }
  for (const nr of parsed.manifest.wealth?.nonRedistributableSeries ?? []) {
    missing.push(`non_redistributable:${nr.source}:${nr.instrumentKey}`);
  }

  return {
    digest: computeRestoreConfirmationDigest(parsed.digest, approved),
    counts,
    missing,
    modules,
  };
}

/**
 * Validates and resolves OKI account taxpayer attribution for BOTH `planRestore`
 * and `restoreArchive`.
 *
 * Guarantees:
 * - Tracks ALL distinct source `taxpayer_user_id` values across BOTH private and
 *   shared `oki_accounts` rows in the archive.
 * - Never collapses two distinct source taxpayers onto one target workspace member
 *   and never splits one source taxpayer across two target members.
 * - For every `shared` OKI row, requires an active matching target workspace member
 *   unless strict single-user disaster recovery applies (every private & shared OKI
 *   row in the archive shares one single source taxpayer equal to the archive's sole
 *   private scope owner, and zero other source taxpayers exist in the archive).
 */
async function resolveRestoredOkiTaxpayers(
  tx: Tx,
  ctx: Ctx,
  parsed: ParsedArchive,
  approved: { readonly allowPrivate: boolean; readonly allowShared: boolean },
  targetScopesByVisibility: ReadonlyMap<"private" | "shared", Scope>,
): Promise<Map<string, Id>> {
  const resolvedByRowId = new Map<string, Id>();
  const allArchiveOkiRows = parsed.rowsByTable.get("oki_accounts") ?? [];
  const approvedOkiRows = allArchiveOkiRows.filter((r) =>
    isApprovedVisibility(r.visibility, approved),
  );
  if (approvedOkiRows.length === 0) {
    return resolvedByRowId;
  }

  const allArchiveSourceTaxpayers = new Set<string>();
  for (const r of allArchiveOkiRows) {
    const rawTp = r.taxpayer_user_id;
    if (typeof rawTp !== "string" || !isUuid(rawTp)) {
      throw new ValidationError(
        "Archive contains an OKI account row with an invalid or missing taxpayer_user_id",
        { code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" },
      );
    }
    allArchiveSourceTaxpayers.add(rawTp.toLowerCase());
  }

  const archivePrivateOwners = new Set<string>();
  for (const rows of parsed.rowsByTable.values()) {
    for (const r of rows) {
      if (
        r.visibility === "private" &&
        typeof r.owner_user_id === "string" &&
        isUuid(r.owner_user_id)
      ) {
        archivePrivateOwners.add(r.owner_user_id.toLowerCase());
      }
    }
  }

  const memRes = await tx.client.query<{ user_id: string }>(
    `SELECT user_id
     FROM public.memberships
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND status = 'active'`,
  );
  const activeTargetMemberIds = new Set(
    memRes.rows.map((r) => r.user_id.toLowerCase()),
  );

  const soleSourceTaxpayer =
    allArchiveSourceTaxpayers.size === 1
      ? [...allArchiveSourceTaxpayers][0]!
      : null;
  const solePrivateOwner =
    archivePrivateOwners.size === 1 ? [...archivePrivateOwners][0]! : null;
  const allowSingleUserDisasterRecoveryRemap =
    soleSourceTaxpayer !== null &&
    solePrivateOwner !== null &&
    soleSourceTaxpayer === solePrivateOwner &&
    !activeTargetMemberIds.has(soleSourceTaxpayer);

  const targetBySourceTaxpayer = new Map<string, string>();
  const sourceByTargetTaxpayer = new Map<string, string>();

  for (const row of approvedOkiRows) {
    const vis = row.visibility as "private" | "shared";
    const targetScope = targetScopesByVisibility.get(vis);
    if (!targetScope) {
      throw new ValidationError(
        `Missing target scope for OKI account visibility '${vis}'`,
        { code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" },
      );
    }

    const oldTpLower = String(row.taxpayer_user_id).toLowerCase();
    let resolvedTargetLower: string;

    if (vis === "private") {
      const targetPrivateOwnerLower = targetScope.owner_user_id.toLowerCase();
      if (!activeTargetMemberIds.has(targetPrivateOwnerLower)) {
        throw new ValidationError(
          "Target private scope owner is not an active workspace member for OKI restore",
          { code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" },
        );
      }
      resolvedTargetLower = targetPrivateOwnerLower;
    } else {
      if (activeTargetMemberIds.has(oldTpLower)) {
        resolvedTargetLower = oldTpLower;
      } else if (allowSingleUserDisasterRecoveryRemap) {
        const actorLower = ctx.user_id.toLowerCase();
        if (!activeTargetMemberIds.has(actorLower)) {
          throw new ValidationError(
            "Restoring actor is not an active workspace member for OKI restore",
            { code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" },
          );
        }
        resolvedTargetLower = actorLower;
      } else {
        throw new ValidationError(
          `Shared OKI taxpayer '${oldTpLower}' is not an active member of the target workspace and cannot be reassigned`,
          { code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" },
        );
      }
    }

    const existingTarget = targetBySourceTaxpayer.get(oldTpLower);
    if (existingTarget !== undefined && existingTarget !== resolvedTargetLower) {
      throw new ValidationError(
        `OKI taxpayer '${oldTpLower}' would split across multiple target members during restore`,
        { code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" },
      );
    }
    const existingSource = sourceByTargetTaxpayer.get(resolvedTargetLower);
    if (existingSource !== undefined && existingSource !== oldTpLower) {
      throw new ValidationError(
        "Cannot collapse multiple distinct OKI taxpayers into a single target workspace member during restore",
        { code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" },
      );
    }

    targetBySourceTaxpayer.set(oldTpLower, resolvedTargetLower);
    sourceByTargetTaxpayer.set(resolvedTargetLower, oldTpLower);
    resolvedByRowId.set(String(row.id).toLowerCase(), resolvedTargetLower);
  }

  return resolvedByRowId;
}

/**
 * Validates archive-level OKI domain and transaction-link invariants before any
 * rows are inserted:
 * - C3: No restored `oki_cash_events` or `flow_occurrences` may reference a `voided` transaction.
 * - C4: No two restored OKI portfolios in the same scope may share a `settlement_account_id`,
 *       and no two `oki_cash_events` may link to the same `transaction_id`.
 * - I7: Art. 23 ust. 5 `fund_exception` requires `account_form = 'investment_fund'` with
 *       documented basis and source; Art. 26 cash-kind classifications must be statutorily valid.
 */
function validateRestoredAllowanceInvariants(
  parsed: ParsedArchive,
  approved: { readonly allowPrivate: boolean; readonly allowShared: boolean },
): void {
  const programs = (parsed.rowsByTable.get("allowance_programs") ?? []).filter(
    (r) => isApprovedVisibility(r.visibility, approved),
  );
  const jars = (parsed.rowsByTable.get("allowance_jars") ?? []).filter((r) =>
    isApprovedVisibility(r.visibility, approved),
  );
  const entries = (parsed.rowsByTable.get("allowance_entries") ?? []).filter(
    (r) => isApprovedVisibility(r.visibility, approved),
  );
  if (programs.length === 0 && jars.length === 0 && entries.length === 0) {
    return;
  }

  const programById = new Map<string, Record<string, unknown>>();
  for (const prog of programs) {
    programById.set(String(prog.id).toLowerCase(), prog);
  }

  // 1. Validate every non-archived restored allowance program has active jars summing to exactly 10000 bps
  const activeJarsByProgram = new Map<string, bigint[]>();
  const jarProgramById = new Map<string, string>();
  for (const jar of jars) {
    const progKey = String(jar.program_id).toLowerCase();
    const prog = programById.get(progKey);
    if (!prog) {
      throw new ValidationError(
        "Allowance jar references missing allowance program in archive",
        { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
      );
    }
    jarProgramById.set(String(jar.id).toLowerCase(), progKey);
    if (jar.archived_at === null || jar.archived_at === undefined) {
      const bpsVal = BigInt(String(jar.bps));
      if (bpsVal <= 0n || bpsVal > 10_000n) {
        throw new ValidationError("Allowance jar bps out of valid range (1..10000)", {
          code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR",
        });
      }
      const list = activeJarsByProgram.get(progKey) ?? [];
      list.push(bpsVal);
      activeJarsByProgram.set(progKey, list);
    }
  }

  for (const prog of programs) {
    if (prog.archived_at !== null && prog.archived_at !== undefined) continue;
    const progKey = String(prog.id).toLowerCase();
    const bpsList = activeJarsByProgram.get(progKey) ?? [];
    const totalBps = bpsList.reduce((acc, v) => acc + v, 0n);
    if (bpsList.length === 0 || totalBps !== 10_000n) {
      throw new ValidationError(
        `Restored allowance program active jars must sum to 10000 bps (got ${totalBps.toString(10)})`,
        { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
      );
    }
  }

  // 2. Validate reconciled entries: posted tx, currency match, split ownership, direction, coverage, exclusivity
  const txById = new Map<string, Record<string, unknown>>();
  for (const txRow of parsed.rowsByTable.get("transactions") ?? []) {
    if (isApprovedVisibility(txRow.visibility, approved)) {
      txById.set(String(txRow.id).toLowerCase(), txRow);
    }
  }
  const splitById = new Map<string, Record<string, unknown>>();
  for (const splitRow of parsed.rowsByTable.get("splits") ?? []) {
    if (isApprovedVisibility(splitRow.visibility, approved)) {
      splitById.set(String(splitRow.id).toLowerCase(), splitRow);
    }
  }

  const wholeTxReconciled = new Set<string>();
  const txWithSplitReconciled = new Set<string>();
  const splitReconciled = new Set<string>();

  for (const entry of entries) {
    const progKey = String(entry.program_id).toLowerCase();
    const jarKey = String(entry.jar_id).toLowerCase();
    const prog = programById.get(progKey);
    if (!prog || jarProgramById.get(jarKey) !== progKey) {
      throw new ValidationError(
        "Allowance entry references mismatched program or jar in archive",
        { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
      );
    }

    if (entry.state !== "reconciled") continue;

    if (typeof entry.transaction_id !== "string") {
      throw new ValidationError(
        "Reconciled allowance entry is missing transaction_id in archive",
        { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
      );
    }
    const txKey = entry.transaction_id.toLowerCase();
    const txRow = txById.get(txKey);
    if (!txRow || txRow.visibility !== entry.visibility) {
      throw new ValidationError(
        "Reconciled allowance entry references missing or cross-scope transaction in archive",
        { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
      );
    }
    if (txRow.status !== "posted") {
      throw new ValidationError(
        "Reconciled allowance entry cannot reference a non-posted transaction in archive",
        { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
      );
    }
    if (String(txRow.currency) !== String(prog.currency)) {
      throw new ValidationError(
        "Reconciled allowance entry currency does not match referenced transaction currency",
        { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
      );
    }

    const entryMinor = BigInt(String(entry.minor));
    let sourceMinor: bigint;

    if (entry.split_id !== null && entry.split_id !== undefined) {
      const splitKey = String(entry.split_id).toLowerCase();
      const splitRow = splitById.get(splitKey);
      if (
        !splitRow ||
        splitRow.visibility !== entry.visibility ||
        String(splitRow.transaction_id).toLowerCase() !== txKey
      ) {
        throw new ValidationError(
          "Reconciled allowance entry split does not belong to referenced transaction in archive",
          { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
        );
      }
      if (wholeTxReconciled.has(txKey) || splitReconciled.has(splitKey)) {
        throw new ValidationError(
          "Archive contains overlapping reconciled allowance entries for the same transaction/split",
          { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
        );
      }
      txWithSplitReconciled.add(txKey);
      splitReconciled.add(splitKey);
      sourceMinor = BigInt(String(splitRow.amount_minor));
    } else {
      if (wholeTxReconciled.has(txKey) || txWithSplitReconciled.has(txKey)) {
        throw new ValidationError(
          "Archive contains overlapping reconciled allowance entries for the same transaction",
          { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
        );
      }
      wholeTxReconciled.add(txKey);
      sourceMinor = BigInt(String(txRow.amount_minor));
    }

    if (
      !((entryMinor < 0n && sourceMinor < 0n) || (entryMinor > 0n && sourceMinor > 0n))
    ) {
      throw new ValidationError(
        "Reconciled allowance entry direction does not match source transaction/split direction",
        { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
      );
    }
    const entryAbs = entryMinor < 0n ? -entryMinor : entryMinor;
    const sourceAbs = sourceMinor < 0n ? -sourceMinor : sourceMinor;
    if (entryAbs > sourceAbs) {
      throw new ValidationError(
        "Reconciled allowance entry amount exceeds source transaction/split amount",
        { code: "ARCHIVE_ALLOWANCE_INTEGRITY_ERROR" },
      );
    }
  }
}

function validateRestoredOkiAndLinkInvariants(
  parsed: ParsedArchive,
  approved: { readonly allowPrivate: boolean; readonly allowShared: boolean },
): void {
  const approvedRows = (tableName: string): Array<Record<string, unknown>> =>
    (parsed.rowsByTable.get(tableName) ?? []).filter((row) =>
      isApprovedVisibility(row.visibility, approved),
    );

  // C3: reject voided transactions referenced by oki_cash_events or flow_occurrences
  const voidedTxIds = new Set<string>();
  for (const row of approvedRows("transactions")) {
    if (row.status === "voided" && typeof row.id === "string") {
      voidedTxIds.add(row.id.toLowerCase());
    }
  }
  for (const row of approvedRows("oki_cash_events")) {
    if (
      typeof row.transaction_id === "string" &&
      voidedTxIds.has(row.transaction_id.toLowerCase())
    ) {
      throw new ValidationError(
        "Archive contains an OKI cash event linked to a voided transaction",
        {
          code: "ARCHIVE_VOIDED_LINKED_TRANSACTION",
          details: {
            table: "oki_cash_events",
            rowId: row.id,
            transactionId: row.transaction_id,
          },
        },
      );
    }
  }
  for (const row of approvedRows("flow_occurrences")) {
    const hasSource =
      row.scheduled_flow_id != null ||
      row.subscription_id != null ||
      row.loan_id != null ||
      row.oki_statement_id != null ||
      row.oki_tax_year != null ||
      row.contract_payment_id != null ||
      row.rent_due_id != null ||
      row.business_reserve_id != null;
    if (!hasSource) {
      throw new ValidationError(
        "Archive contains a flow occurrence with no linked source",
        {
          code: "ARCHIVE_INVALID_FLOW_OCCURRENCE",
          details: {
            table: "flow_occurrences",
            rowId: row.id,
          },
        },
      );
    }
    if (
      typeof row.transaction_id === "string" &&
      voidedTxIds.has(row.transaction_id.toLowerCase())
    ) {
      throw new ValidationError(
        "Archive contains a flow occurrence linked to a voided transaction",
        {
          code: "ARCHIVE_VOIDED_LINKED_TRANSACTION",
          details: {
            table: "flow_occurrences",
            rowId: row.id,
            transactionId: row.transaction_id,
          },
        },
      );
    }
  }
  for (const row of approvedRows("inbox_bookings")) {
    if (
      typeof row.transaction_id === "string" &&
      voidedTxIds.has(row.transaction_id.toLowerCase())
    ) {
      throw new ValidationError(
        "Archive contains an inbox booking linked to a voided transaction",
        {
          code: "ARCHIVE_VOIDED_LINKED_TRANSACTION",
          details: {
            table: "inbox_bookings",
            rowId: row.id,
            transactionId: row.transaction_id,
          },
        },
      );
    }
  }
  for (const row of approvedRows("project_parts")) {
    if (
      typeof row.transaction_id === "string" &&
      voidedTxIds.has(row.transaction_id.toLowerCase())
    ) {
      throw new ValidationError(
        "Archive contains a project part linked to a voided transaction",
        {
          code: "ARCHIVE_VOIDED_LINKED_TRANSACTION",
          details: {
            table: "project_parts",
            rowId: row.id,
            transactionId: row.transaction_id,
          },
        },
      );
    }
  }
  for (const row of approvedRows("personal_loans")) {
    if (
      typeof row.transaction_id === "string" &&
      voidedTxIds.has(row.transaction_id.toLowerCase())
    ) {
      throw new ValidationError(
        "Archive contains a personal loan linked to a voided transaction",
        {
          code: "ARCHIVE_VOIDED_LINKED_TRANSACTION",
          details: {
            table: "personal_loans",
            rowId: row.id,
            transactionId: row.transaction_id,
          },
        },
      );
    }
  }
  for (const row of approvedRows("personal_settlements")) {
    if (
      typeof row.transaction_id === "string" &&
      voidedTxIds.has(row.transaction_id.toLowerCase())
    ) {
      throw new ValidationError(
        "Archive contains a personal settlement linked to a voided transaction",
        {
          code: "ARCHIVE_VOIDED_LINKED_TRANSACTION",
          details: {
            table: "personal_settlements",
            rowId: row.id,
            transactionId: row.transaction_id,
          },
        },
      );
    }
  }

  // C4: reject shared settlement_account_id across multiple OKI portfolios in the same scope
  const okiSettlementKeys = new Set<string>();
  const portfoliosByVisAndId = new Map<string, Record<string, unknown>>();
  for (const row of approvedRows("portfolios")) {
    if (typeof row.id === "string") {
      portfoliosByVisAndId.set(
        `${String(row.visibility)}|${row.id.trim().toLowerCase()}`,
        row,
      );
    }
    if (
      row.tax_wrapper === "oki" &&
      typeof row.settlement_account_id === "string" &&
      row.settlement_account_id.trim().length > 0
    ) {
      const key = `${String(row.visibility)}|${row.settlement_account_id.trim().toLowerCase()}`;
      if (okiSettlementKeys.has(key)) {
        throw new ValidationError(
          "Archive binds multiple OKI portfolios in the same scope to the same settlement account",
          {
            code: "OKI_SETTLEMENT_ACCOUNT_SHARED",
            details: {
              portfolioId: row.id,
              settlementAccountId: row.settlement_account_id,
            },
          },
        );
      }
      okiSettlementKeys.add(key);
    }
  }

  const txsByVisAndId = new Map<string, Record<string, unknown>>();
  for (const row of approvedRows("transactions")) {
    if (typeof row.id === "string") {
      txsByVisAndId.set(
        `${String(row.visibility)}|${row.id.trim().toLowerCase()}`,
        row,
      );
    }
  }

  // M3v2-22: enforce 37-currency constraint on restored projects & all project_parts (including planned!)
  for (const row of approvedRows("projects")) {
    const projCcy = String(row.currency ?? "").trim().toUpperCase();
    if (!isControlledCurrency(projCcy)) {
      throw new ValidationError(
        "Archive contains a project with unsupported currency",
        {
          code: "ARCHIVE_INVALID_PROJECT",
          details: { table: "projects", rowId: row.id, currency: row.currency },
        },
      );
    }
  }

  // M3v2-22: enforce creation-time transaction/split invariants on restored project_parts
  const splitsByVisAndId = new Map<string, Record<string, unknown>>();
  for (const row of approvedRows("splits")) {
    if (typeof row.id === "string") {
      splitsByVisAndId.set(
        `${String(row.visibility)}|${row.id.trim().toLowerCase()}`,
        row,
      );
    }
  }
  const projectPartSplitSums = new Map<string, bigint>();
  const projectPartTxWholeKindSums = new Map<string, bigint>();
  const projectPartTxKindSums = new Map<string, bigint>();
  const projectPartTxKindMeta = new Map<string, { absTx: bigint; rowId: unknown }>();

  for (const row of approvedRows("project_parts")) {
    const origCurrency = String(row.original_currency ?? "").trim().toUpperCase();
    if (!isControlledCurrency(origCurrency)) {
      throw new ValidationError(
        "Archive project part has unsupported original_currency",
        {
          code: "ARCHIVE_INVALID_PROJECT_PART",
          details: { table: "project_parts", rowId: row.id, currency: row.original_currency },
        },
      );
    }
    if (row.base_currency != null && String(row.base_currency).trim().length > 0) {
      const baseCurrency = String(row.base_currency).trim().toUpperCase();
      if (!isControlledCurrency(baseCurrency)) {
        throw new ValidationError(
          "Archive project part has unsupported base_currency",
          {
            code: "ARCHIVE_INVALID_PROJECT_PART",
            details: { table: "project_parts", rowId: row.id, currency: row.base_currency },
          },
        );
      }
    }
    if (typeof row.transaction_id !== "string") continue;
    const vis = String(row.visibility);
    const txIdLower = row.transaction_id.trim().toLowerCase();
    const txRow = txsByVisAndId.get(`${vis}|${txIdLower}`);
    if (!txRow) continue;
    if (txRow.posting_kind === "balance_adjustment") {
      throw new ValidationError(
        "Archive contains a project part linked to a balance_adjustment transaction",
        {
          code: "ARCHIVE_INVALID_PROJECT_PART",
          details: { table: "project_parts", rowId: row.id, transactionId: row.transaction_id },
        },
      );
    }
    const origMinor = BigInt(String(row.original_minor ?? "0"));
    const partKind = String(row.part_kind ?? "");
    const txCurrency = String(txRow.currency ?? "").trim().toUpperCase();
    if (origCurrency !== txCurrency) {
      throw new ValidationError(
        "Archive project part currency does not match linked transaction currency",
        {
          code: "ARCHIVE_INVALID_PROJECT_PART",
          details: { table: "project_parts", rowId: row.id },
        },
      );
    }
    const txAmount = BigInt(String(txRow.amount_minor ?? "0"));
    const absTx = txAmount < 0n ? -txAmount : txAmount;
    const txKindKey = `${vis}|${txIdLower}|${partKind}`;
    const nextTxKindSum = (projectPartTxKindSums.get(txKindKey) ?? 0n) + origMinor;
    projectPartTxKindSums.set(txKindKey, nextTxKindSum);
    projectPartTxKindMeta.set(txKindKey, { absTx, rowId: row.id });

    if (typeof row.split_id === "string" && row.split_id.trim().length > 0) {
      const splitIdLower = row.split_id.trim().toLowerCase();
      const spRow = splitsByVisAndId.get(`${vis}|${splitIdLower}`);
      if (!spRow || String(spRow.transaction_id ?? "").trim().toLowerCase() !== txIdLower) {
        throw new ValidationError(
          "Archive project part split_id does not belong to transaction_id",
          {
            code: "ARCHIVE_INVALID_PROJECT_PART",
            details: { table: "project_parts", rowId: row.id },
          },
        );
      }
      const spAmount = BigInt(String(spRow.amount_minor ?? "0"));
      if ((partKind === "expense" && spAmount >= 0n) || (partKind === "refund" && spAmount <= 0n)) {
        throw new ValidationError(
          "Archive project part sign is incompatible with split amount",
          {
            code: "ARCHIVE_INVALID_PROJECT_PART",
            details: { table: "project_parts", rowId: row.id },
          },
        );
      }
      const splitKey = `${vis}|${splitIdLower}`;
      const nextSplitSum = (projectPartSplitSums.get(splitKey) ?? 0n) + origMinor;
      projectPartSplitSums.set(splitKey, nextSplitSum);
      const absSplit = spAmount < 0n ? -spAmount : spAmount;
      if (nextSplitSum > absSplit) {
        throw new ValidationError(
          "Archive project parts exceed source split amount",
          {
            code: "ARCHIVE_INVALID_PROJECT_PART",
            details: { table: "project_parts", rowId: row.id },
          },
        );
      }
    } else {
      if ((partKind === "expense" && txAmount >= 0n) || (partKind === "refund" && txAmount <= 0n)) {
        throw new ValidationError(
          "Archive project part sign is incompatible with transaction amount",
          {
            code: "ARCHIVE_INVALID_PROJECT_PART",
            details: { table: "project_parts", rowId: row.id },
          },
        );
      }
      projectPartTxWholeKindSums.set(
        txKindKey,
        (projectPartTxWholeKindSums.get(txKindKey) ?? 0n) + origMinor,
      );
    }
  }

  for (const [txKindKey, wholeSum] of projectPartTxWholeKindSums.entries()) {
    if (wholeSum <= 0n) continue;
    const totalSameKind = projectPartTxKindSums.get(txKindKey) ?? 0n;
    const meta = projectPartTxKindMeta.get(txKindKey);
    if (meta && totalSameKind > meta.absTx) {
      throw new ValidationError(
        "Archive project parts exceed source transaction amount",
        {
          code: "ARCHIVE_INVALID_PROJECT_PART",
          details: { table: "project_parts", rowId: meta.rowId },
        },
      );
    }
  }

  // M3v2-23: enforce local_parties alias uniqueness and personal_loans invariants on restored archives
  const localPartyAliasesByVis = new Set<string>();
  for (const row of approvedRows("local_parties")) {
    const vis = String(row.visibility ?? "");
    const normAlias = String(row.alias ?? "").trim().toLowerCase();
    if (normAlias.length === 0 || normAlias.length > 120) {
      throw new ValidationError(
        "Archive contains a local_parties row with invalid alias",
        {
          code: "ARCHIVE_INVALID_LOCAL_PARTY",
          details: { table: "local_parties", rowId: row.id },
        },
      );
    }
    const aliasKey = `${vis}|${normAlias}`;
    if (localPartyAliasesByVis.has(aliasKey)) {
      throw new ValidationError(
        "Archive contains duplicate local_parties aliases in the same scope",
        {
          code: "ARCHIVE_INVALID_LOCAL_PARTY",
          details: { table: "local_parties", rowId: row.id },
        },
      );
    }
    localPartyAliasesByVis.add(aliasKey);
  }

  const plSplitSums = new Map<string, bigint>();
  const plSplitOutflowKind = new Map<string, string>();
  const plTxWholeDirSums = new Map<string, bigint>();
  const plTxAllDirSums = new Map<string, bigint>();
  const plTxWholeOutflowKind = new Map<string, string>();
  const plTxSplitOutflowKinds = new Map<string, Set<string>>();

  for (const row of approvedRows("personal_loans")) {
    const vis = String(row.visibility ?? "");
    const kind = String(row.kind ?? "");
    if (kind !== "expense" && kind !== "lent" && kind !== "borrowed") {
      throw new ValidationError(
        "Archive personal_loans row has invalid kind",
        {
          code: "ARCHIVE_INVALID_PERSONAL_LOAN",
          details: { table: "personal_loans", rowId: row.id },
        },
      );
    }
    const loanCurrency = String(row.currency ?? "").trim().toUpperCase();
    if (!isControlledCurrency(loanCurrency)) {
      throw new ValidationError(
        "Archive personal_loans row has unsupported currency",
        {
          code: "ARCHIVE_INVALID_PERSONAL_LOAN",
          details: { table: "personal_loans", rowId: row.id, currency: row.currency },
        },
      );
    }
    const principalMinor = BigInt(String(row.principal_minor ?? "0"));
    const ownMinor = BigInt(String(row.own_minor ?? "0"));
    if (principalMinor <= 0n || ownMinor < 0n) {
      throw new ValidationError(
        "Archive personal_loans row has invalid principal_minor or own_minor",
        {
          code: "ARCHIVE_INVALID_PERSONAL_LOAN",
          details: { table: "personal_loans", rowId: row.id },
        },
      );
    }
    if (kind !== "expense" && ownMinor !== 0n) {
      throw new ValidationError(
        "Archive personal_loans row has non-zero own_minor for lent/borrowed claim",
        {
          code: "ARCHIVE_INVALID_PERSONAL_LOAN",
          details: { table: "personal_loans", rowId: row.id },
        },
      );
    }

    const hasTx =
      typeof row.transaction_id === "string" &&
      row.transaction_id.trim().length > 0;
    const hasSplit =
      typeof row.split_id === "string" && row.split_id.trim().length > 0;
    if (hasSplit && !hasTx) {
      throw new ValidationError(
        "Archive personal_loans row sets split_id without transaction_id",
        {
          code: "ARCHIVE_INVALID_PERSONAL_LOAN",
          details: { table: "personal_loans", rowId: row.id },
        },
      );
    }
    if (!hasTx) continue;

    const txIdLower = String(row.transaction_id).trim().toLowerCase();
    const txRow = txsByVisAndId.get(`${vis}|${txIdLower}`);
    if (!txRow) continue;
    if (txRow.posting_kind === "balance_adjustment") {
      throw new ValidationError(
        "Archive contains a personal loan linked to a balance_adjustment transaction",
        {
          code: "ARCHIVE_INVALID_PERSONAL_LOAN",
          details: {
            table: "personal_loans",
            rowId: row.id,
            transactionId: row.transaction_id,
          },
        },
      );
    }
    const txCurrency = String(txRow.currency ?? "").trim().toUpperCase();
    if (loanCurrency !== txCurrency) {
      throw new ValidationError(
        "Archive personal_loans currency does not match linked transaction currency",
        {
          code: "ARCHIVE_INVALID_PERSONAL_LOAN",
          details: { table: "personal_loans", rowId: row.id },
        },
      );
    }

    const txAmount = BigInt(String(txRow.amount_minor ?? "0"));
    const absTx = txAmount < 0n ? -txAmount : txAmount;
    const dir = kind === "borrowed" ? "inflow" : "outflow";
    const rowAllocated = principalMinor + ownMinor;
    const txDirKey = `${vis}|${txIdLower}|${dir}`;
    const txOutKey = `${vis}|${txIdLower}`;
    const nextTxAllDirSum = (plTxAllDirSums.get(txDirKey) ?? 0n) + rowAllocated;
    plTxAllDirSums.set(txDirKey, nextTxAllDirSum);

    if (hasSplit) {
      const splitIdLower = String(row.split_id).trim().toLowerCase();
      const spRow = splitsByVisAndId.get(`${vis}|${splitIdLower}`);
      if (
        !spRow ||
        String(spRow.transaction_id ?? "").trim().toLowerCase() !== txIdLower
      ) {
        throw new ValidationError(
          "Archive personal_loans split_id does not belong to transaction_id",
          {
            code: "ARCHIVE_INVALID_PERSONAL_LOAN",
            details: { table: "personal_loans", rowId: row.id },
          },
        );
      }
      const spAmount = BigInt(String(spRow.amount_minor ?? "0"));
      if (
        ((kind === "expense" || kind === "lent") && spAmount >= 0n) ||
        (kind === "borrowed" && spAmount <= 0n)
      ) {
        throw new ValidationError(
          "Archive personal_loans sign is incompatible with split amount",
          {
            code: "ARCHIVE_INVALID_PERSONAL_LOAN",
            details: { table: "personal_loans", rowId: row.id },
          },
        );
      }
      const splitKey = `${vis}|${splitIdLower}`;
      if (dir === "outflow") {
        const existingSpKind = plSplitOutflowKind.get(splitKey);
        const existingWholeKind = plTxWholeOutflowKind.get(txOutKey);
        if (
          (existingSpKind && existingSpKind !== kind) ||
          (existingWholeKind && existingWholeKind !== kind)
        ) {
          throw new ValidationError(
            "Archive personal_loans mixes expense and lent claims on the same source part",
            {
              code: "ARCHIVE_INVALID_PERSONAL_LOAN",
              details: { table: "personal_loans", rowId: row.id },
            },
          );
        }
        plSplitOutflowKind.set(splitKey, kind);
        let spKinds = plTxSplitOutflowKinds.get(txOutKey);
        if (!spKinds) {
          spKinds = new Set<string>();
          plTxSplitOutflowKinds.set(txOutKey, spKinds);
        }
        spKinds.add(kind);
      }
      const nextSplitSum = (plSplitSums.get(splitKey) ?? 0n) + rowAllocated;
      plSplitSums.set(splitKey, nextSplitSum);
      const absSplit = spAmount < 0n ? -spAmount : spAmount;
      if (nextSplitSum > absSplit) {
        throw new ValidationError(
          "Archive personal_loans claims exceed source split amount",
          {
            code: "ARCHIVE_INVALID_PERSONAL_LOAN",
            details: { table: "personal_loans", rowId: row.id },
          },
        );
      }
    } else {
      if (
        ((kind === "expense" || kind === "lent") && txAmount >= 0n) ||
        (kind === "borrowed" && txAmount <= 0n)
      ) {
        throw new ValidationError(
          "Archive personal_loans sign is incompatible with transaction amount",
          {
            code: "ARCHIVE_INVALID_PERSONAL_LOAN",
            details: { table: "personal_loans", rowId: row.id },
          },
        );
      }
      if (dir === "outflow") {
        const existingTxKind = plTxWholeOutflowKind.get(txOutKey);
        const existingSplitKinds = plTxSplitOutflowKinds.get(txOutKey);
        const mixesWithSplit =
          existingSplitKinds !== undefined &&
          [...existingSplitKinds].some((k) => k !== kind);
        if ((existingTxKind && existingTxKind !== kind) || mixesWithSplit) {
          throw new ValidationError(
            "Archive personal_loans mixes expense and lent claims on the same transaction",
            {
              code: "ARCHIVE_INVALID_PERSONAL_LOAN",
              details: { table: "personal_loans", rowId: row.id },
            },
          );
        }
        plTxWholeOutflowKind.set(txOutKey, kind);
      }
      plTxWholeDirSums.set(
        txDirKey,
        (plTxWholeDirSums.get(txDirKey) ?? 0n) + rowAllocated,
      );
    }

    if (
      (plTxWholeDirSums.get(txDirKey) ?? 0n) > 0n &&
      nextTxAllDirSum > absTx
    ) {
      throw new ValidationError(
        "Archive personal_loans claims exceed source transaction amount",
        {
          code: "ARCHIVE_INVALID_PERSONAL_LOAN",
          details: { table: "personal_loans", rowId: row.id },
        },
      );
    }
  }

  // M3v2-24: enforce personal_settlements and claim_valuations invariants on restored archives
  const personalLoansByVisAndId = new Map<string, Record<string, unknown>>();
  const personalLoanTxUsage = new Map<string, bigint>();
  for (const row of approvedRows("personal_loans")) {
    const vis = String(row.visibility ?? "");
    if (typeof row.id === "string") {
      personalLoansByVisAndId.set(`${vis}|${row.id.trim().toLowerCase()}`, row);
    }
    if (typeof row.transaction_id === "string" && row.transaction_id.trim().length > 0) {
      const txKey = `${vis}|${row.transaction_id.trim().toLowerCase()}`;
      const used = BigInt(String(row.principal_minor ?? "0")) + BigInt(String(row.own_minor ?? "0"));
      personalLoanTxUsage.set(txKey, (personalLoanTxUsage.get(txKey) ?? 0n) + used);
    }
  }
  const categoriesByVisAndId = new Map<string, Record<string, unknown>>();
  for (const row of approvedRows("categories")) {
    if (typeof row.id === "string") {
      categoriesByVisAndId.set(
        `${String(row.visibility ?? "")}|${row.id.trim().toLowerCase()}`,
        row,
      );
    }
  }
  const fxSnapshotsByVisAndId = new Map<string, Record<string, unknown>>();
  for (const row of approvedRows("fx_snapshots")) {
    if (typeof row.id === "string") {
      fxSnapshotsByVisAndId.set(
        `${String(row.visibility ?? "")}|${row.id.trim().toLowerCase()}`,
        row,
      );
    }
  }

  const psClaimSettledSums = new Map<string, bigint>();
  const psTxAllocSums = new Map<string, bigint>();

  for (const row of approvedRows("personal_settlements")) {
    const vis = String(row.visibility ?? "");
    const kind = String(row.kind ?? "");
    if (kind !== "bank" && kind !== "cash" && kind !== "offset" && kind !== "write_off") {
      throw new ValidationError(
        "Archive personal_settlements row has invalid kind",
        {
          code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
          details: { table: "personal_settlements", rowId: row.id },
        },
      );
    }
    const ccy = String(row.currency ?? "").trim().toUpperCase();
    if (!isControlledCurrency(ccy)) {
      throw new ValidationError(
        "Archive personal_settlements row has unsupported currency",
        {
          code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
          details: { table: "personal_settlements", rowId: row.id, currency: row.currency },
        },
      );
    }
    const amountMinor = BigInt(String(row.amount_minor ?? "0"));
    const settledClaimMinor = BigInt(String(row.settled_claim_minor ?? "0"));
    if (amountMinor <= 0n || settledClaimMinor <= 0n) {
      throw new ValidationError(
        "Archive personal_settlements row has non-positive amount_minor or settled_claim_minor",
        {
          code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
          details: { table: "personal_settlements", rowId: row.id },
        },
      );
    }

    const claimIdLower = String(row.claim_id ?? "").trim().toLowerCase();
    const claimRow = personalLoansByVisAndId.get(`${vis}|${claimIdLower}`);
    const hasCounter =
      typeof row.counter_claim_id === "string" &&
      row.counter_claim_id.trim().length > 0;
    const hasTx =
      typeof row.transaction_id === "string" &&
      row.transaction_id.trim().length > 0;
    const hasCat =
      typeof row.category_id === "string" && row.category_id.trim().length > 0;
    const hasFx = row.fx_n != null || row.fx_d != null || row.fx_source != null || row.fx_as_of != null || row.fx_snapshot_id != null;

    if (
      ((kind === "bank" || kind === "cash") && (!hasTx || hasCounter)) ||
      (kind === "offset" && (!hasCounter || hasTx || String(row.counter_claim_id).trim().toLowerCase() === claimIdLower)) ||
      (kind === "write_off" && (hasTx || hasCounter))
    ) {
      throw new ValidationError(
        "Archive personal_settlements row violates kind link constraints",
        {
          code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
          details: { table: "personal_settlements", rowId: row.id },
        },
      );
    }
    if (hasCat && kind !== "write_off") {
      throw new ValidationError(
        "Archive personal_settlements sets category_id on non-write_off settlement",
        {
          code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
          details: { table: "personal_settlements", rowId: row.id },
        },
      );
    }
    if (
      row.surplus_action != null &&
      !(
        (kind === "bank" || kind === "cash") &&
        (row.surplus_action === "separate" || row.surplus_action === "return")
      )
    ) {
      throw new ValidationError(
        "Archive personal_settlements row has invalid surplus_action",
        {
          code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
          details: { table: "personal_settlements", rowId: row.id },
        },
      );
    }

    if (claimRow) {
      const claimKind = String(claimRow.kind ?? "");
      const claimIsRec = claimKind === "expense" || claimKind === "lent";
      const claimCcy = String(claimRow.currency ?? "").trim().toUpperCase();
      const claimPrincipal = BigInt(String(claimRow.principal_minor ?? "0"));
      const settledOnDay = assertIsoDay(String(row.settled_on ?? "").slice(0, 10));
      const claimOccurredDay = assertIsoDay(
        String(claimRow.occurred_on ?? "").slice(0, 10),
      );

      if (settledOnDay < claimOccurredDay) {
        throw new ValidationError(
          "Archive personal_settlements settled_on precedes claim occurred_on",
          {
            code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
            details: { table: "personal_settlements", rowId: row.id },
          },
        );
      }

      if (kind === "write_off") {
        if (!claimIsRec || ccy !== claimCcy || amountMinor !== settledClaimMinor || hasFx) {
          throw new ValidationError(
            "Archive personal_settlements write_off violates receivable/currency/FX constraints",
            {
              code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
              details: { table: "personal_settlements", rowId: row.id },
            },
          );
        }
        if (row.base_minor == null || BigInt(String(row.base_minor)) <= 0n) {
          throw new ValidationError(
            "Archive personal_settlements write_off requires positive frozen base_minor",
            {
              code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
              details: { table: "personal_settlements", rowId: row.id },
            },
          );
        }
        const archiveBaseCcy = String(parsed.manifest.baseCurrency ?? "").trim().toUpperCase();
        if (ccy === archiveBaseCcy && BigInt(String(row.base_minor)) !== settledClaimMinor) {
          throw new ValidationError(
            "Archive base-currency write_off requires base_minor === settled_claim_minor",
            {
              code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
              details: { table: "personal_settlements", rowId: row.id },
            },
          );
        }
        if (hasCat) {
          const catRow = categoriesByVisAndId.get(
            `${vis}|${String(row.category_id).trim().toLowerCase()}`,
          );
          if (catRow && String(catRow.kind ?? "") !== "expense") {
            throw new ValidationError(
              "Archive personal_settlements write_off category must have kind = expense",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
        }
      } else {
        if (row.base_minor != null) {
          throw new ValidationError(
            "Archive personal_settlements sets base_minor on non-write_off settlement",
            {
              code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
              details: { table: "personal_settlements", rowId: row.id },
            },
          );
        }
        if (ccy === claimCcy) {
          if (amountMinor !== settledClaimMinor) {
            throw new ValidationError(
              "Archive same-currency personal_settlements requires amount_minor === settled_claim_minor",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          if (row.fx_n != null && row.fx_d != null && BigInt(String(row.fx_n)) !== BigInt(String(row.fx_d))) {
            throw new ValidationError(
              "Archive same-currency personal_settlements with FX requires 1:1 ratio",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
        } else {
          if (row.fx_n == null || row.fx_d == null) {
            throw new ValidationError(
              "Archive cross-currency personal_settlements requires fx_n and fx_d",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          const fxN = BigInt(String(row.fx_n));
          const fxD = BigInt(String(row.fx_d));
          if (fxN <= 0n || fxD <= 0n) {
            throw new ValidationError(
              "Archive cross-currency personal_settlements requires strictly positive fx_n and fx_d",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          const expectedClaimMinor = convertMoney(
            { minor: amountMinor, currency: normalizeCurrency(ccy) },
            {
              instrument: `${ccy}/${claimCcy}`,
              currency: normalizeCurrency(claimCcy),
              value: { n: fxN, d: fxD },
              at: `${settledOnDay}T00:00:00.000Z`,
              source: "archive",
              basis: "fixing",
            },
          ).minor;
          if (settledClaimMinor !== expectedClaimMinor) {
            throw new ValidationError(
              "Archive cross-currency personal_settlements settled_claim_minor does not match exact FX conversion",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
        }
      }

      if (typeof row.fx_snapshot_id === "string" && row.fx_snapshot_id.trim().length > 0) {
        const snap = fxSnapshotsByVisAndId.get(
          `${vis}|${row.fx_snapshot_id.trim().toLowerCase()}`,
        );
        if (snap) {
          const snapFrom = String(snap.from_currency ?? "").trim().toUpperCase();
          const snapTo = String(snap.to_currency ?? "").trim().toUpperCase();
          const snapN = BigInt(String(snap.rate_n ?? "0"));
          const snapD = BigInt(String(snap.rate_d ?? "0"));
          const rowFxN = row.fx_n != null ? BigInt(String(row.fx_n)) : 0n;
          const rowFxD = row.fx_d != null ? BigInt(String(row.fx_d)) : 0n;
          if (
            snapFrom !== ccy ||
            snapTo !== claimCcy ||
            rowFxN <= 0n ||
            rowFxD <= 0n ||
            snapN * rowFxD !== rowFxN * snapD
          ) {
            throw new ValidationError(
              "Archive personal_settlements fx_snapshot_id currency pair or ratio mismatch",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
        }
      }

      const claimSumKey = `${vis}|${claimIdLower}`;
      const nextClaimSettled = (psClaimSettledSums.get(claimSumKey) ?? 0n) + settledClaimMinor;
      psClaimSettledSums.set(claimSumKey, nextClaimSettled);
      if (nextClaimSettled > claimPrincipal) {
        throw new ValidationError(
          "Archive personal_settlements exceeds claim principal_minor",
          {
            code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
            details: { table: "personal_settlements", rowId: row.id },
          },
        );
      }

      if (hasCounter) {
        const counterIdLower = String(row.counter_claim_id).trim().toLowerCase();
        const counterRow = personalLoansByVisAndId.get(`${vis}|${counterIdLower}`);
        if (counterRow) {
          if (
            String(counterRow.party_id ?? "").trim().toLowerCase() !==
            String(claimRow.party_id ?? "").trim().toLowerCase()
          ) {
            throw new ValidationError(
              "Archive offset settlement requires matching party_id on claim and counter_claim",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          const counterOccurredDay = assertIsoDay(
            String(counterRow.occurred_on ?? "").slice(0, 10),
          );
          if (settledOnDay < counterOccurredDay) {
            throw new ValidationError(
              "Archive offset settlement settled_on precedes counter_claim occurred_on",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          const counterIsRec =
            String(counterRow.kind ?? "") === "expense" ||
            String(counterRow.kind ?? "") === "lent";
          if (claimIsRec === counterIsRec) {
            throw new ValidationError(
              "Archive offset settlement requires opposite claim directions",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          if (ccy !== String(counterRow.currency ?? "").trim().toUpperCase()) {
            throw new ValidationError(
              "Archive offset settlement currency must match counter_claim currency",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          const counterPrincipal = BigInt(String(counterRow.principal_minor ?? "0"));
          const counterSumKey = `${vis}|${counterIdLower}`;
          const nextCounterSettled = (psClaimSettledSums.get(counterSumKey) ?? 0n) + amountMinor;
          psClaimSettledSums.set(counterSumKey, nextCounterSettled);
          if (nextCounterSettled > counterPrincipal) {
            throw new ValidationError(
              "Archive offset settlement exceeds counter claim principal_minor",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
        }
      }

      if (hasTx) {
        const txIdLower = String(row.transaction_id).trim().toLowerCase();
        const txKey = `${vis}|${txIdLower}`;
        const txRow = txsByVisAndId.get(txKey);
        if (txRow) {
          if (txRow.posting_kind === "balance_adjustment") {
            throw new ValidationError(
              "Archive contains personal_settlements linked to balance_adjustment transaction",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          const txBookedDay = assertIsoDay(
            String(txRow.booked_on ?? "").slice(0, 10),
          );
          if (settledOnDay !== txBookedDay) {
            throw new ValidationError(
              "Archive personal_settlements settled_on must match linked transaction booked_on",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          const txCcy = String(txRow.currency ?? "").trim().toUpperCase();
          const txAmt = BigInt(String(txRow.amount_minor ?? "0"));
          const absTx = txAmt < 0n ? -txAmt : txAmt;
          if (ccy !== txCcy) {
            throw new ValidationError(
              "Archive personal_settlements currency does not match transaction currency",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          if ((claimIsRec && txAmt <= 0n) || (!claimIsRec && txAmt >= 0n)) {
            throw new ValidationError(
              "Archive personal_settlements transaction sign is incompatible with claim direction",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
          const nextTxSettled = (psTxAllocSums.get(txKey) ?? 0n) + amountMinor;
          psTxAllocSums.set(txKey, nextTxSettled);
          const txLoanUsed = personalLoanTxUsage.get(txKey) ?? 0n;
          if (nextTxSettled + txLoanUsed > absTx) {
            throw new ValidationError(
              "Archive personal_settlements total exceeds linked transaction amount",
              {
                code: "ARCHIVE_INVALID_PERSONAL_SETTLEMENT",
                details: { table: "personal_settlements", rowId: row.id },
              },
            );
          }
        }
      }
    }
  }

  const claimValUniqueKeys = new Set<string>();
  for (const row of approvedRows("claim_valuations")) {
    const vis = String(row.visibility ?? "");
    const claimIdLower = String(row.claim_id ?? "").trim().toLowerCase();
    const asOfDay = String(row.as_of ?? "").slice(0, 10);
    const recMinor = BigInt(String(row.recoverable_minor ?? "-1"));
    if (recMinor < 0n) {
      throw new ValidationError(
        "Archive claim_valuations has negative recoverable_minor",
        {
          code: "ARCHIVE_INVALID_CLAIM_VALUATION",
          details: { table: "claim_valuations", rowId: row.id },
        },
      );
    }
    const uniqKey = `${vis}|${claimIdLower}|${asOfDay}`;
    if (claimValUniqueKeys.has(uniqKey)) {
      throw new ValidationError(
        "Archive claim_valuations has duplicate (claim_id, as_of) entry",
        {
          code: "ARCHIVE_INVALID_CLAIM_VALUATION",
          details: { table: "claim_valuations", rowId: row.id },
        },
      );
    }
    claimValUniqueKeys.add(uniqKey);
    const claimRow = personalLoansByVisAndId.get(`${vis}|${claimIdLower}`);
    if (claimRow) {
      const claimKind = String(claimRow.kind ?? "");
      if (claimKind !== "expense" && claimKind !== "lent") {
        throw new ValidationError(
          "Archive claim_valuations references non-receivable claim",
          {
            code: "ARCHIVE_INVALID_CLAIM_VALUATION",
            details: { table: "claim_valuations", rowId: row.id },
          },
        );
      }
      const principalMinor = BigInt(String(claimRow.principal_minor ?? "0"));
      if (recMinor > principalMinor) {
        throw new ValidationError(
          "Archive claim_valuations recoverable_minor exceeds claim principal_minor",
          {
            code: "ARCHIVE_INVALID_CLAIM_VALUATION",
            details: { table: "claim_valuations", rowId: row.id },
          },
        );
      }
    }
  }

  // M3v2-25: enforce contracts, contract_payments, and contract_reminders invariants
  const isExactCanonicalCurrency = (value: unknown): boolean =>
    typeof value === "string" &&
    value === value.trim() &&
    value === value.toUpperCase() &&
    isControlledCurrency(value);

  const isTrimmedBoundedText = (
    value: unknown,
    minLen: number,
    maxLen: number,
  ): boolean => {
    if (typeof value !== "string") return false;
    const trimmed = value.trim();
    return trimmed.length >= minLen && trimmed.length <= maxLen;
  };

  for (const row of approvedRows("contracts")) {
    if (!isTrimmedBoundedText(row.name, 1, 160)) {
      throw new ValidationError("Archive contracts row has invalid name", {
        code: "ARCHIVE_INVALID_CONTRACT",
        details: { table: "contracts", rowId: row.id },
      });
    }
    if (
      row.provider !== null &&
      row.provider !== undefined &&
      !isTrimmedBoundedText(row.provider, 1, 160)
    ) {
      throw new ValidationError("Archive contracts row has invalid provider", {
        code: "ARCHIVE_INVALID_CONTRACT",
        details: { table: "contracts", rowId: row.id },
      });
    }
    if (
      row.policy_number !== null &&
      row.policy_number !== undefined &&
      !isTrimmedBoundedText(row.policy_number, 1, 80)
    ) {
      throw new ValidationError(
        "Archive contracts row has invalid policy_number",
        {
          code: "ARCHIVE_INVALID_CONTRACT",
          details: { table: "contracts", rowId: row.id },
        },
      );
    }
    if (
      row.notes !== null &&
      row.notes !== undefined &&
      !isTrimmedBoundedText(row.notes, 1, 1000)
    ) {
      throw new ValidationError("Archive contracts row has invalid notes", {
        code: "ARCHIVE_INVALID_CONTRACT",
        details: { table: "contracts", rowId: row.id },
      });
    }
    const revision = BigInt(String(row.revision ?? "0"));
    if (revision < 1n) {
      throw new ValidationError("Archive contracts row has invalid revision", {
        code: "ARCHIVE_INVALID_CONTRACT",
        details: { table: "contracts", rowId: row.id },
      });
    }
    const kind = typeof row.kind === "string" ? row.kind : "";
    const noticeUnit = typeof row.notice_unit === "string" ? row.notice_unit : "";
    const decision = typeof row.decision === "string" ? row.decision : "";
    if (!isContractKind(kind)) {
      throw new ValidationError("Archive contracts row has invalid kind", {
        code: "ARCHIVE_INVALID_CONTRACT",
        details: { table: "contracts", rowId: row.id, kind },
      });
    }
    if (!isContractNoticeUnit(noticeUnit)) {
      throw new ValidationError(
        "Archive contracts row has invalid notice_unit",
        {
          code: "ARCHIVE_INVALID_CONTRACT",
          details: { table: "contracts", rowId: row.id, noticeUnit },
        },
      );
    }
    if (!isContractDecision(decision)) {
      throw new ValidationError("Archive contracts row has invalid decision", {
        code: "ARCHIVE_INVALID_CONTRACT",
        details: { table: "contracts", rowId: row.id, decision },
      });
    }
    const hasRenewalMinor =
      row.renewal_minor !== null && row.renewal_minor !== undefined;
    const hasRenewalCcy =
      row.renewal_currency !== null && row.renewal_currency !== undefined;
    if (hasRenewalMinor !== hasRenewalCcy) {
      throw new ValidationError(
        "Archive contracts row has mismatched renewal_minor and renewal_currency",
        {
          code: "ARCHIVE_INVALID_CONTRACT",
          details: { table: "contracts", rowId: row.id },
        },
      );
    }
    if (hasRenewalMinor && hasRenewalCcy) {
      const renewalMinor = BigInt(String(row.renewal_minor));
      if (renewalMinor <= 0n || !isExactCanonicalCurrency(row.renewal_currency)) {
        throw new ValidationError(
          "Archive contracts row has invalid renewal amount or non-canonical currency",
          {
            code: "ARCHIVE_INVALID_CONTRACT",
            details: {
              table: "contracts",
              rowId: row.id,
              currency: row.renewal_currency,
            },
          },
        );
      }
    }
    const startsOn = assertIsoDay(String(row.starts_on ?? "").slice(0, 10));
    const endsOn =
      row.ends_on !== null && row.ends_on !== undefined
        ? assertIsoDay(String(row.ends_on).slice(0, 10))
        : null;
    const noticeOpens =
      row.notice_opens !== null && row.notice_opens !== undefined
        ? assertIsoDay(String(row.notice_opens).slice(0, 10))
        : null;
    const noticeOverride =
      row.notice_override !== null && row.notice_override !== undefined
        ? assertIsoDay(String(row.notice_override).slice(0, 10))
        : null;
    const noticeCount =
      row.notice_count !== null && row.notice_count !== undefined
        ? Number(row.notice_count)
        : null;
    if (noticeUnit === "manual" && noticeCount !== null) {
      throw new ValidationError(
        "Archive contracts row sets non-null notice_count with notice_unit = 'manual'",
        {
          code: "ARCHIVE_INVALID_CONTRACT",
          details: { table: "contracts", rowId: row.id, noticeCount },
        },
      );
    }
    if (
      row.suggestion_source !== null &&
      row.suggestion_source !== undefined &&
      row.suggestion_source !== "ocr" &&
      row.suggestion_source !== "ai"
    ) {
      throw new ValidationError(
        "Archive contracts row has invalid suggestion_source",
        {
          code: "ARCHIVE_INVALID_CONTRACT",
          details: {
            table: "contracts",
            rowId: row.id,
            suggestionSource: row.suggestion_source,
          },
        },
      );
    }
    const noticeSentOn =
      row.notice_sent_on !== null && row.notice_sent_on !== undefined
        ? assertIsoDay(String(row.notice_sent_on).slice(0, 10))
        : null;
    const noticeConfirmedOn =
      row.notice_confirmed_on !== null && row.notice_confirmed_on !== undefined
        ? assertIsoDay(String(row.notice_confirmed_on).slice(0, 10))
        : null;
    validateNoticeWindow({
      startsOn,
      endsOn,
      noticeOpens,
      noticeCount,
      noticeUnit,
      noticeOverride,
      noticeSentOn,
      noticeConfirmedOn,
    });

    for (const colName of [
      "reminder_open_offsets",
      "reminder_last_offsets",
    ] as const) {
      const arr = row[colName];
      if (!Array.isArray(arr) || arr.length > 12) {
        throw new ValidationError(
          `Archive contracts row has invalid ${colName}`,
          {
            code: "ARCHIVE_INVALID_CONTRACT",
            details: { table: "contracts", rowId: row.id },
          },
        );
      }
      for (const offset of arr) {
        if (
          offset === null ||
          typeof offset !== "number" ||
          !Number.isInteger(offset) ||
          offset < 0 ||
          offset > 365
        ) {
          throw new ValidationError(
            `Archive contracts row has out-of-range offset in ${colName}`,
            {
              code: "ARCHIVE_INVALID_CONTRACT",
              details: { table: "contracts", rowId: row.id },
            },
          );
        }
      }
    }
  }

  for (const row of approvedRows("contract_payments")) {
    if (!isTrimmedBoundedText(row.label, 1, 160)) {
      throw new ValidationError(
        "Archive contract_payments row has invalid label",
        {
          code: "ARCHIVE_INVALID_CONTRACT_PAYMENT",
          details: { table: "contract_payments", rowId: row.id },
        },
      );
    }
    const revision = BigInt(String(row.revision ?? "0"));
    if (revision < 1n) {
      throw new ValidationError(
        "Archive contract_payments row has invalid revision",
        {
          code: "ARCHIVE_INVALID_CONTRACT_PAYMENT",
          details: { table: "contract_payments", rowId: row.id },
        },
      );
    }
    const cadence = typeof row.cadence === "string" ? row.cadence : "";
    if (!isContractPaymentCadence(cadence)) {
      throw new ValidationError(
        "Archive contract_payments row has invalid cadence",
        {
          code: "ARCHIVE_INVALID_CONTRACT_PAYMENT",
          details: { table: "contract_payments", rowId: row.id, cadence },
        },
      );
    }
    if (!isExactCanonicalCurrency(row.currency)) {
      throw new ValidationError(
        "Archive contract_payments row has unsupported or non-canonical currency",
        {
          code: "ARCHIVE_INVALID_CONTRACT_PAYMENT",
          details: {
            table: "contract_payments",
            rowId: row.id,
            currency: row.currency,
          },
        },
      );
    }
    const amt = BigInt(String(row.amount_minor ?? "0"));
    if (amt <= 0n) {
      throw new ValidationError(
        "Archive contract_payments row has non-positive amount_minor",
        {
          code: "ARCHIVE_INVALID_CONTRACT_PAYMENT",
          details: { table: "contract_payments", rowId: row.id },
        },
      );
    }
    if (row.scheduled_flow_id != null && row.subscription_id != null) {
      throw new ValidationError(
        "Archive contract_payments row links both scheduled_flow_id and subscription_id",
        {
          code: "ARCHIVE_INVALID_CONTRACT_PAYMENT",
          details: { table: "contract_payments", rowId: row.id },
        },
      );
    }
    if (
      row.scheduled_flow_id != null &&
      row.inherit_contract_subscription === true
    ) {
      throw new ValidationError(
        "Archive contract_payments row sets inherit_contract_subscription = true with scheduled_flow_id",
        {
          code: "ARCHIVE_INVALID_CONTRACT_PAYMENT",
          details: { table: "contract_payments", rowId: row.id },
        },
      );
    }
    const startsOn = assertIsoDay(String(row.starts_on ?? "").slice(0, 10));
    const endsOn =
      row.ends_on !== null && row.ends_on !== undefined
        ? assertIsoDay(String(row.ends_on).slice(0, 10))
        : null;
    const nextDueOn = assertIsoDay(String(row.next_due_on ?? "").slice(0, 10));
    const obligationEndsOn =
      row.obligation_ends_on !== null && row.obligation_ends_on !== undefined
        ? assertIsoDay(String(row.obligation_ends_on).slice(0, 10))
        : null;
    if (
      (endsOn !== null && endsOn < startsOn) ||
      nextDueOn < startsOn ||
      (obligationEndsOn !== null && obligationEndsOn < startsOn)
    ) {
      throw new ValidationError(
        "Archive contract_payments row violates date ordering",
        {
          code: "ARCHIVE_INVALID_CONTRACT_PAYMENT",
          details: { table: "contract_payments", rowId: row.id },
        },
      );
    }
  }

  const activeContractReminderKeys = new Set<string>();
  const revContractReminderKeys = new Set<string>();
  for (const row of approvedRows("contract_reminders")) {
    const vis = String(row.visibility ?? "");
    const contractIdLower = String(row.contract_id ?? "").trim().toLowerCase();
    const kind = typeof row.kind === "string" ? row.kind : "";
    const status = typeof row.status === "string" ? row.status : "";
    const offsetDays =
      typeof row.offset_days === "number" ? row.offset_days : Number.NaN;
    const targetDay = assertIsoDay(String(row.target_day ?? "").slice(0, 10));
    const remindOn = assertIsoDay(String(row.remind_on ?? "").slice(0, 10));
    const windowKey = typeof row.window_key === "string" ? row.window_key : "";
    const trimmedWindowKey = windowKey.trim();
    const contractRevision = BigInt(String(row.contract_revision ?? "0"));
    const reminderRevision = BigInt(String(row.revision ?? "0"));
    const hasSentAt = row.sent_at !== null && row.sent_at !== undefined;
    const hasCancelledAt =
      row.cancelled_at !== null && row.cancelled_at !== undefined;

    const statusTimestampsValid =
      (status === "scheduled" && !hasSentAt && !hasCancelledAt) ||
      (status === "sent" && hasSentAt && !hasCancelledAt) ||
      (status === "cancelled" && hasCancelledAt) ||
      (status === "dismissed" && hasSentAt && !hasCancelledAt);

    if (
      (kind !== "open" && kind !== "last") ||
      !statusTimestampsValid ||
      !Number.isInteger(offsetDays) ||
      offsetDays < 0 ||
      offsetDays > 365 ||
      remindOn > targetDay ||
      trimmedWindowKey.length < 1 ||
      trimmedWindowKey.length > 120 ||
      windowKey !== trimmedWindowKey ||
      contractRevision < 1n ||
      reminderRevision < 1n
    ) {
      throw new ValidationError(
        "Archive contract_reminders row violates reminder constraints",
        {
          code: "ARCHIVE_INVALID_CONTRACT_REMINDER",
          details: { table: "contract_reminders", rowId: row.id },
        },
      );
    }

    const revKey = `${vis}|${contractIdLower}|${windowKey}|${remindOn}|${contractRevision.toString(10)}`;
    if (revContractReminderKeys.has(revKey)) {
      throw new ValidationError(
        "Archive contract_reminders has duplicate (contract_id, window_key, remind_on, contract_revision) key",
        {
          code: "ARCHIVE_INVALID_CONTRACT_REMINDER",
          details: { table: "contract_reminders", rowId: row.id },
        },
      );
    }
    revContractReminderKeys.add(revKey);

    if (status !== "cancelled") {
      const activeKey = `${vis}|${contractIdLower}|${windowKey}|${remindOn}`;
      if (activeContractReminderKeys.has(activeKey)) {
        throw new ValidationError(
          "Archive contract_reminders has duplicate active (non-cancelled) alert key",
          {
            code: "ARCHIVE_INVALID_CONTRACT_REMINDER",
            details: { table: "contract_reminders", rowId: row.id },
          },
        );
      }
      activeContractReminderKeys.add(activeKey);
    }
  }

  // Validate document manifest asset_id references same-scope approved property
  const approvedPropertyScopeById = new Map<string, string>();
  for (const propRow of approvedRows("properties")) {
    approvedPropertyScopeById.set(
      String(propRow.id ?? "").toLowerCase(),
      String(propRow.scope_id ?? "").toLowerCase(),
    );
  }
  for (const doc of parsed.documents) {
    if (!isApprovedVisibility(doc.visibility, approved)) continue;
    if (doc.assetId !== undefined && doc.assetId !== null) {
      const targetPropScope = approvedPropertyScopeById.get(
        doc.assetId.toLowerCase(),
      );
      if (!targetPropScope || targetPropScope !== doc.scopeId.toLowerCase()) {
        throw new ValidationError(
          `Archive document '${doc.id}' references missing or cross-scope asset '${doc.assetId}'`,
          {
            code: "ARCHIVE_DANGLING_FOREIGN_KEY",
            details: { table: "documents", rowId: doc.id, assetId: doc.assetId },
          },
        );
      }
    }
  }

  // Validate asset_cost_parts invariants (kind, minor > 0, disjointness, sign, sum <= source)
  const assetCostPartsByTxId = new Map<
    string,
    Array<{
      readonly id: string;
      readonly assetId: string;
      readonly transactionId: string;
      readonly splitId: string | null;
      readonly minor: bigint;
      readonly kind: string;
    }>
  >();
  for (const row of approvedRows("asset_cost_parts")) {
    const txId = String(row.transaction_id ?? "").toLowerCase();
    const assetId = String(row.asset_id ?? "").toLowerCase();
    const splitId =
      row.split_id !== null && row.split_id !== undefined
        ? String(row.split_id).toLowerCase()
        : null;
    const kind = String(row.kind ?? "");
    const minorVal = assertPgBigInt(
      BigInt(String(row.minor ?? "0")),
      "asset_cost_parts.minor",
    );
    if (!isAssetCostKind(kind) || minorVal <= 0n) {
      throw new ValidationError(
        "Archive asset_cost_parts row violates kind or minor > 0 constraint",
        {
          code: "ARCHIVE_INVALID_ASSET_COST_PART",
          details: { table: "asset_cost_parts", rowId: row.id },
        },
      );
    }
    const list = assetCostPartsByTxId.get(txId) ?? [];
    list.push({
      id: String(row.id ?? ""),
      assetId,
      transactionId: txId,
      splitId,
      minor: minorVal,
      kind,
    });
    assetCostPartsByTxId.set(txId, list);
  }

  if (assetCostPartsByTxId.size > 0) {
    const approvedTxByIdLower = new Map<
      string,
      { readonly amountMinor: bigint; readonly status: string; readonly postingKind: string }
    >();
    for (const txRow of approvedRows("transactions")) {
      approvedTxByIdLower.set(String(txRow.id ?? "").toLowerCase(), {
        amountMinor: BigInt(String(txRow.amount_minor ?? "0")),
        status: String(txRow.status ?? "posted"),
        postingKind: String(txRow.posting_kind ?? "ordinary"),
      });
    }
    const splitsByTxIdLower = new Map<string, Map<string, bigint>>();
    for (const spRow of approvedRows("splits")) {
      const txId = String(spRow.transaction_id ?? "").toLowerCase();
      const map = splitsByTxIdLower.get(txId) ?? new Map<string, bigint>();
      map.set(
        String(spRow.id ?? "").toLowerCase(),
        BigInt(String(spRow.amount_minor ?? "0")),
      );
      splitsByTxIdLower.set(txId, map);
    }

    for (const [txIdLower, parts] of assetCostPartsByTxId.entries()) {
      const txMeta = approvedTxByIdLower.get(txIdLower);
      if (
        !txMeta ||
        txMeta.status !== "posted" ||
        txMeta.postingKind !== "ordinary"
      ) {
        throw new ValidationError(
          `Archive asset_cost_parts references non-posted or non-ordinary transaction '${txIdLower}'`,
          { code: "ARCHIVE_INVALID_ASSET_COST_PART", details: { transactionId: txIdLower } },
        );
      }
      try {
        validateAssetPartsForTransaction({
          transactionId: txIdLower,
          transactionAmountMinor: txMeta.amountMinor,
          splits: splitsByTxIdLower.get(txIdLower) ?? new Map(),
          parts: parts.map((p) => ({
            assetId: p.assetId,
            transactionId: p.transactionId,
            splitId: p.splitId,
            minor: p.minor,
            kind: p.kind as Parameters<typeof validateAssetPartsForTransaction>[0]["parts"][number]["kind"],
          })),
        });
      } catch (err) {
        throw new ValidationError(
          `Archive asset_cost_parts violates allocation invariants on transaction '${txIdLower}'`,
          {
            code: "ARCHIVE_INVALID_ASSET_COST_PART",
            details: { transactionId: txIdLower },
            cause: err,
          },
        );
      }
    }
  }

  // Validate vehicle_energy invariants (vehicle-only, ownership window, carrier/qty/cost/currency, unique source+carrier, matching asset_cost_parts)
  const vehicleEnergyRows = approvedRows("vehicle_energy");
  if (vehicleEnergyRows.length > 0) {
    const propByIdLower = new Map<
      string,
      {
        readonly assetKind: string;
        readonly acquiredOn: string;
        readonly disposedOn: string | null;
      }
    >();
    for (const pRow of approvedRows("properties")) {
      propByIdLower.set(String(pRow.id ?? "").toLowerCase(), {
        assetKind: String(pRow.asset_kind ?? ""),
        acquiredOn: assertIsoDay(String(pRow.acquired_on ?? "").slice(0, 10)),
        disposedOn:
          pRow.disposed_on !== null && pRow.disposed_on !== undefined
            ? assertIsoDay(String(pRow.disposed_on).slice(0, 10))
            : null,
      });
    }

    const txByIdLower = new Map<
      string,
      {
        readonly status: string;
        readonly postingKind: string;
        readonly currency: string;
      }
    >();
    for (const txRow of approvedRows("transactions")) {
      txByIdLower.set(String(txRow.id ?? "").toLowerCase(), {
        status: String(txRow.status ?? "posted"),
        postingKind: String(txRow.posting_kind ?? "ordinary"),
        currency: normalizeCurrency(String(txRow.currency ?? "")),
      });
    }

    const allocatedPartSumByKey = new Map<string, bigint>();
    for (const acpRow of approvedRows("asset_cost_parts")) {
      const key = `${String(acpRow.asset_id ?? "").toLowerCase()}\u0000${String(acpRow.transaction_id ?? "").toLowerCase()}\u0000${acpRow.split_id ? String(acpRow.split_id).toLowerCase() : ""}\u0000${String(acpRow.kind ?? "")}`;
      const minorVal = assertPgBigInt(
        BigInt(String(acpRow.minor ?? "0")),
        "asset_cost_parts.minor",
      );
      allocatedPartSumByKey.set(
        key,
        (allocatedPartSumByKey.get(key) ?? 0n) + minorVal,
      );
    }

    const seenSourceCarrier = new Set<string>();
    for (const row of vehicleEnergyRows) {
      const assetId = String(row.asset_id ?? "").toLowerCase();
      const txId = String(row.transaction_id ?? "").toLowerCase();
      const splitId =
        row.split_id !== null && row.split_id !== undefined
          ? String(row.split_id).toLowerCase()
          : null;
      const scopeId = String(row.scope_id ?? "").toLowerCase();
      const carrier = String(row.carrier ?? "");
      const day = assertIsoDay(String(row.day ?? "").slice(0, 10));
      const odometerKm = assertPgBigInt(
        BigInt(String(row.odometer_km ?? "-1")),
        "vehicle_energy.odometer_km",
      );
      const quantityAtomsRaw = String(row.quantity_atoms ?? "0");
      const quantityAtoms = /^\d+$/.test(quantityAtomsRaw)
        ? BigInt(quantityAtomsRaw)
        : -1n;
      const quantityScale = Number(row.quantity_scale ?? -1);
      const costMinor = assertPgBigInt(
        BigInt(String(row.cost_minor ?? "0")),
        "vehicle_energy.cost_minor",
      );
      const rawCurrency = String(row.currency ?? "");

      if (
        !isEnergyCarrier(carrier) ||
        odometerKm < 0n ||
        quantityAtoms <= 0n ||
        quantityAtoms >= 10n ** 78n ||
        !Number.isInteger(quantityScale) ||
        quantityScale < 0 ||
        quantityScale > MAX_ENERGY_QUANTITY_SCALE ||
        costMinor <= 0n ||
        !isControlledCurrency(rawCurrency)
      ) {
        throw new ValidationError(
          "Archive vehicle_energy row violates carrier, quantity, odometer, cost, or currency constraint",
          {
            code: "ARCHIVE_INVALID_VEHICLE_ENERGY",
            details: { table: "vehicle_energy", rowId: row.id },
          },
        );
      }

      const propMeta = propByIdLower.get(assetId);
      if (
        !propMeta ||
        propMeta.assetKind !== "vehicle" ||
        day < propMeta.acquiredOn ||
        (propMeta.disposedOn !== null && day > propMeta.disposedOn)
      ) {
        throw new ValidationError(
          "Archive vehicle_energy row references non-vehicle asset or day outside ownership window",
          {
            code: "ARCHIVE_INVALID_VEHICLE_ENERGY",
            details: { table: "vehicle_energy", rowId: row.id, assetId, day },
          },
        );
      }

      const txMeta = txByIdLower.get(txId);
      const currency = normalizeCurrency(rawCurrency);
      if (
        !txMeta ||
        txMeta.status !== "posted" ||
        txMeta.postingKind !== "ordinary" ||
        txMeta.currency !== currency
      ) {
        throw new ValidationError(
          "Archive vehicle_energy row references invalid transaction or mismatched currency",
          {
            code: "ARCHIVE_INVALID_VEHICLE_ENERGY",
            details: { table: "vehicle_energy", rowId: row.id, transactionId: txId },
          },
        );
      }

      const uniqKey = `${scopeId}\u0000${txId}\u0000${splitId ?? ""}\u0000${carrier}`;
      if (seenSourceCarrier.has(uniqKey)) {
        throw new ValidationError(
          "Archive contains duplicate vehicle_energy entry for the same transaction/split and carrier",
          {
            code: "ARCHIVE_INVALID_VEHICLE_ENERGY",
            details: { table: "vehicle_energy", rowId: row.id },
          },
        );
      }
      seenSourceCarrier.add(uniqKey);

      const expectedKind = carrierToAssetCostKind(carrier);
      const partKey = `${assetId}\u0000${txId}\u0000${splitId ?? ""}\u0000${expectedKind}`;
      const allocatedMinor = allocatedPartSumByKey.get(partKey) ?? 0n;
      if (allocatedMinor < costMinor) {
        throw new ValidationError(
          "Archive vehicle_energy row lacks matching asset_cost_parts allocation covering cost_minor",
          {
            code: "ARCHIVE_INVALID_VEHICLE_ENERGY",
            details: { table: "vehicle_energy", rowId: row.id, expectedKind },
          },
        );
      }
    }
  }

  // Validate M3v2-30 property_profiles, property_usage, and property_ownership invariants
  const propertyProfileRows = approvedRows("property_profiles");
  const propertyUsageRows = approvedRows("property_usage");
  const propertyOwnershipRows = approvedRows("property_ownership");
  if (
    propertyProfileRows.length > 0 ||
    propertyUsageRows.length > 0 ||
    propertyOwnershipRows.length > 0
  ) {
    const propMetaById = new Map<
      string,
      {
        readonly assetKind: string;
        readonly acquiredOn: Day;
        readonly disposedOn: Day | null;
      }
    >();
    for (const pRow of approvedRows("properties")) {
      propMetaById.set(String(pRow.id ?? "").toLowerCase(), {
        assetKind: String(pRow.asset_kind ?? ""),
        acquiredOn: assertIsoDay(String(pRow.acquired_on ?? "").slice(0, 10)),
        disposedOn:
          pRow.disposed_on !== null && pRow.disposed_on !== undefined
            ? assertIsoDay(String(pRow.disposed_on).slice(0, 10))
            : null,
      });
    }

    const seenProfileAssets = new Set<string>();
    for (const row of propertyProfileRows) {
      const assetId = String(row.asset_id ?? "").toLowerCase();
      const scopeId = String(row.scope_id ?? "").toLowerCase();
      const propMeta = propMetaById.get(assetId);
      if (!propMeta || propMeta.assetKind !== "real_estate") {
        throw new ValidationError(
          "Archive property_profiles row references missing or non-real_estate property",
          {
            code: "ARCHIVE_INVALID_PROPERTY_PROFILE",
            details: { table: "property_profiles", rowId: row.id, assetId },
          },
        );
      }
      const uniqKey = `${scopeId}\u0000${assetId}`;
      if (seenProfileAssets.has(uniqKey)) {
        throw new ValidationError(
          "Archive contains duplicate property_profiles row for the same property",
          {
            code: "ARCHIVE_INVALID_PROPERTY_PROFILE",
            details: { table: "property_profiles", rowId: row.id, assetId },
          },
        );
      }
      seenProfileAssets.add(uniqKey);

      if (row.area_milli_m2 !== null && row.area_milli_m2 !== undefined) {
        const area = assertPgBigInt(
          BigInt(String(row.area_milli_m2)),
          "property_profiles.area_milli_m2",
        );
        if (area <= 0n) {
          throw new ValidationError(
            "Archive property_profiles area_milli_m2 must be strictly positive",
            {
              code: "ARCHIVE_INVALID_PROPERTY_PROFILE",
              details: { table: "property_profiles", rowId: row.id },
            },
          );
        }
      }
      const fees = assertPgBigInt(
        BigInt(String(row.purchase_fees_minor ?? "0")),
        "property_profiles.purchase_fees_minor",
      );
      if (fees < 0n) {
        throw new ValidationError(
          "Archive property_profiles purchase_fees_minor must be non-negative",
          {
            code: "ARCHIVE_INVALID_PROPERTY_PROFILE",
            details: { table: "property_profiles", rowId: row.id },
          },
        );
      }
      if (row.equity_minor !== null && row.equity_minor !== undefined) {
        const eq = assertPgBigInt(
          BigInt(String(row.equity_minor)),
          "property_profiles.equity_minor",
        );
        if (eq < 0n) {
          throw new ValidationError(
            "Archive property_profiles equity_minor must be non-negative",
            {
              code: "ARCHIVE_INVALID_PROPERTY_PROFILE",
              details: { table: "property_profiles", rowId: row.id },
            },
          );
        }
      }
    }

    const usageByAsset = new Map<
      string,
      Array<{ readonly fromDay: Day; readonly toDay: Day | null; readonly rowId: unknown }>
    >();
    for (const row of propertyUsageRows) {
      const assetId = String(row.asset_id ?? "").toLowerCase();
      const scopeId = String(row.scope_id ?? "").toLowerCase();
      const propMeta = propMetaById.get(assetId);
      const fromDay = assertIsoDay(String(row.from_day ?? "").slice(0, 10));
      const toDay =
        row.to_day !== null && row.to_day !== undefined
          ? assertIsoDay(String(row.to_day).slice(0, 10))
          : null;
      const kind = String(row.kind ?? "");
      if (
        !propMeta ||
        propMeta.assetKind !== "real_estate" ||
        !isPropertyUsage(kind) ||
        (toDay !== null && toDay <= fromDay) ||
        fromDay < propMeta.acquiredOn ||
        (propMeta.disposedOn !== null &&
          (fromDay > propMeta.disposedOn ||
            toDay === null ||
            toDay > addCalendarDays(propMeta.disposedOn, 1)))
      ) {
        throw new ValidationError(
          "Archive property_usage row violates real_estate, kind, or ownership-window constraint",
          {
            code: "ARCHIVE_INVALID_PROPERTY_USAGE",
            details: { table: "property_usage", rowId: row.id, assetId },
          },
        );
      }
      const key = `${scopeId}\u0000${assetId}`;
      const list = usageByAsset.get(key) ?? [];
      list.push({ fromDay, toDay, rowId: row.id });
      usageByAsset.set(key, list);
    }
    for (const list of usageByAsset.values()) {
      list.sort((a, b) =>
        a.fromDay < b.fromDay ? -1 : a.fromDay > b.fromDay ? 1 : 0,
      );
      for (let i = 1; i < list.length; i += 1) {
        const prev = list[i - 1]!;
        const curr = list[i]!;
        if (prev.toDay === null || curr.fromDay < prev.toDay) {
          throw new ValidationError(
            "Archive contains overlapping property_usage periods for the same property",
            {
              code: "ARCHIVE_INVALID_PROPERTY_USAGE",
              details: { table: "property_usage", rowId: curr.rowId },
            },
          );
        }
      }
    }

    const ownByAsset = new Map<
      string,
      Array<{ readonly fromDay: Day; readonly toDay: Day | null; readonly rowId: unknown }>
    >();
    const MAX_NUM_78 = 10n ** 78n;
    for (const row of propertyOwnershipRows) {
      const assetId = String(row.asset_id ?? "").toLowerCase();
      const scopeId = String(row.scope_id ?? "").toLowerCase();
      const propMeta = propMetaById.get(assetId);
      const fromDay = assertIsoDay(String(row.from_day ?? "").slice(0, 10));
      const toDay =
        row.to_day !== null && row.to_day !== undefined
          ? assertIsoDay(String(row.to_day).slice(0, 10))
          : null;
      const shareNRaw = String(row.share_n ?? "0");
      const shareDRaw = String(row.share_d ?? "0");
      const shareN = /^\d+$/.test(shareNRaw) ? BigInt(shareNRaw) : -1n;
      const shareD = /^\d+$/.test(shareDRaw) ? BigInt(shareDRaw) : -1n;
      if (
        !propMeta ||
        propMeta.assetKind !== "real_estate" ||
        shareN <= 0n ||
        shareD <= 0n ||
        shareN > shareD ||
        shareN >= MAX_NUM_78 ||
        shareD >= MAX_NUM_78 ||
        (toDay !== null && toDay <= fromDay) ||
        fromDay < propMeta.acquiredOn ||
        (propMeta.disposedOn !== null &&
          (fromDay > propMeta.disposedOn ||
            toDay === null ||
            toDay > addCalendarDays(propMeta.disposedOn, 1)))
      ) {
        throw new ValidationError(
          "Archive property_ownership row violates real_estate, share (0, 1], or ownership-window constraint",
          {
            code: "ARCHIVE_INVALID_PROPERTY_OWNERSHIP",
            details: { table: "property_ownership", rowId: row.id, assetId },
          },
        );
      }
      const key = `${scopeId}\u0000${assetId}`;
      const list = ownByAsset.get(key) ?? [];
      list.push({ fromDay, toDay, rowId: row.id });
      ownByAsset.set(key, list);
    }
    for (const list of ownByAsset.values()) {
      list.sort((a, b) =>
        a.fromDay < b.fromDay ? -1 : a.fromDay > b.fromDay ? 1 : 0,
      );
      for (let i = 1; i < list.length; i += 1) {
        const prev = list[i - 1]!;
        const curr = list[i]!;
        if (prev.toDay === null || curr.fromDay < prev.toDay) {
          throw new ValidationError(
            "Archive contains overlapping property_ownership periods for the same property",
            {
              code: "ARCHIVE_INVALID_PROPERTY_OWNERSHIP",
              details: { table: "property_ownership", rowId: curr.rowId },
            },
          );
        }
      }
    }
  }

  // Validate M3v2-31 rent_dues, rent_receipts, and rental_deposits invariants
  const rentDueRows = approvedRows("rent_dues");
  const rentReceiptRows = approvedRows("rent_receipts");
  const rentalDepositRows = approvedRows("rental_deposits");
  if (
    rentDueRows.length > 0 ||
    rentReceiptRows.length > 0 ||
    rentalDepositRows.length > 0
  ) {
    const propInfoById = new Map<
      string,
      { readonly assetKind: string; readonly currency: string; readonly scopeId: string }
    >();
    for (const p of approvedRows("properties")) {
      propInfoById.set(String(p.id ?? "").toLowerCase(), {
        assetKind: String(p.asset_kind ?? "real_estate"),
        currency: String(p.currency ?? "").toUpperCase(),
        scopeId: String(p.scope_id ?? "").toLowerCase(),
      });
    }
    const usageInfoById = new Map<
      string,
      {
        readonly assetId: string;
        readonly scopeId: string;
        readonly kind: string;
        readonly fromDay: Day;
        readonly toDay: Day | null;
      }
    >();
    for (const u of approvedRows("property_usage")) {
      usageInfoById.set(String(u.id ?? "").toLowerCase(), {
        assetId: String(u.asset_id ?? "").toLowerCase(),
        scopeId: String(u.scope_id ?? "").toLowerCase(),
        kind: String(u.kind ?? ""),
        fromDay: assertIsoDay(String(u.from_day ?? "").slice(0, 10)),
        toDay:
          u.to_day !== null && u.to_day !== undefined
            ? assertIsoDay(String(u.to_day).slice(0, 10))
            : null,
      });
    }
    const txInfoById = new Map<
      string,
      {
        readonly scopeId: string;
        readonly status: string;
        readonly voidedAt: unknown;
        readonly postingKind: string;
        readonly bookedOn: Day;
        readonly amountMinor: bigint;
        readonly currency: string;
      }
    >();
    for (const t of approvedRows("transactions")) {
      txInfoById.set(String(t.id ?? "").toLowerCase(), {
        scopeId: String(t.scope_id ?? "").toLowerCase(),
        status: String(t.status ?? "posted"),
        voidedAt: t.voided_at ?? null,
        postingKind: String(t.posting_kind ?? "ordinary"),
        bookedOn: assertIsoDay(String(t.booked_on ?? "").slice(0, 10)),
        amountMinor: BigInt(String(t.amount_minor ?? "0")),
        currency: String(t.currency ?? "").toUpperCase(),
      });
    }
    const splitInfoById = new Map<
      string,
      { readonly txId: string; readonly amountMinor: bigint }
    >();
    for (const s of approvedRows("splits")) {
      splitInfoById.set(String(s.id ?? "").toLowerCase(), {
        txId: String(s.transaction_id ?? "").toLowerCase(),
        amountMinor: BigInt(String(s.amount_minor ?? "0")),
      });
    }
    const contractAssetById = new Map<string, string | null>();
    for (const c of approvedRows("contracts")) {
      contractAssetById.set(
        String(c.id ?? "").toLowerCase(),
        c.asset_id !== null && c.asset_id !== undefined
          ? String(c.asset_id).toLowerCase()
          : null,
      );
    }
    const confirmedTransferTxIds = new Set<string>();
    for (const tp of approvedRows("transfer_pairs")) {
      if (String(tp.status ?? "") === "confirmed") {
        if (tp.left_transaction_id) {
          confirmedTransferTxIds.add(
            String(tp.left_transaction_id).toLowerCase(),
          );
        }
        if (tp.right_transaction_id) {
          confirmedTransferTxIds.add(
            String(tp.right_transaction_id).toLowerCase(),
          );
        }
      }
    }
    const personalLoanAllocByTx = new Map<string, bigint>();
    const personalLoanAllocBySplit = new Map<string, bigint>();
    for (const pl of approvedRows("personal_loans")) {
      if (pl.transaction_id === null || pl.transaction_id === undefined) continue;
      const txId = String(pl.transaction_id).toLowerCase();
      const amt =
        BigInt(String(pl.principal_minor ?? "0")) +
        BigInt(String(pl.own_minor ?? "0"));
      personalLoanAllocByTx.set(
        txId,
        (personalLoanAllocByTx.get(txId) ?? 0n) + amt,
      );
      if (pl.split_id !== null && pl.split_id !== undefined) {
        const spId = String(pl.split_id).toLowerCase();
        personalLoanAllocBySplit.set(
          spId,
          (personalLoanAllocBySplit.get(spId) ?? 0n) + amt,
        );
      }
    }
    const personalSettlementAllocByTx = new Map<string, bigint>();
    for (const ps of approvedRows("personal_settlements")) {
      if (ps.transaction_id === null || ps.transaction_id === undefined) continue;
      const txId = String(ps.transaction_id).toLowerCase();
      const amt = BigInt(String(ps.amount_minor ?? "0"));
      personalSettlementAllocByTx.set(
        txId,
        (personalSettlementAllocByTx.get(txId) ?? 0n) + amt,
      );
    }

    const dueInfoById = new Map<string, { readonly currency: string }>();
    for (const row of rentDueRows) {
      const assetId = String(row.asset_id ?? "").toLowerCase();
      const usageId = String(row.usage_id ?? "").toLowerCase();
      const contractId =
        row.contract_id !== null && row.contract_id !== undefined
          ? String(row.contract_id).toLowerCase()
          : null;
      const dueOn = assertIsoDay(String(row.due_on ?? "").slice(0, 10));
      const minorVal = BigInt(String(row.minor ?? "0"));
      const currency = String(row.currency ?? "").toUpperCase();
      const propInfo = propInfoById.get(assetId);
      const usageInfo = usageInfoById.get(usageId);
      const contractAssetId =
        contractId !== null ? contractAssetById.get(contractId) : undefined;
      if (
        minorVal <= 0n ||
        !propInfo ||
        propInfo.assetKind !== "real_estate" ||
        propInfo.currency !== currency ||
        !usageInfo ||
        usageInfo.assetId !== assetId ||
        usageInfo.kind !== "rent" ||
        dueOn < usageInfo.fromDay ||
        (usageInfo.toDay !== null && dueOn >= usageInfo.toDay) ||
        (contractId !== null &&
          contractAssetId !== undefined &&
          contractAssetId !== null &&
          contractAssetId !== assetId)
      ) {
        throw new ValidationError(
          "Archive rent_dues row violates real_estate, currency, contract, or rent usage window constraint",
          {
            code: "ARCHIVE_INVALID_RENT_DUE",
            details: { table: "rent_dues", rowId: row.id },
          },
        );
      }
      dueInfoById.set(String(row.id ?? "").toLowerCase(), { currency });
    }

    const txRentalAlloc = new Map<string, bigint>();
    const txReceiptMode = new Map<string, "whole" | "split">();
    const splitReceiptSum = new Map<string, bigint>();

    for (const row of rentReceiptRows) {
      const dueId = String(row.due_id ?? "").toLowerCase();
      const txId = String(row.transaction_id ?? "").toLowerCase();
      const splitId =
        row.split_id !== null && row.split_id !== undefined
          ? String(row.split_id).toLowerCase()
          : null;
      const minorVal = BigInt(String(row.minor ?? "0"));
      const classification = String(row.classification ?? "");
      const confirmedValid = typeof row.confirmed === "boolean";
      const confirmed = row.confirmed === true;
      const dueInfo = dueInfoById.get(dueId);
      const txInfo = txInfoById.get(txId);
      if (
        minorVal <= 0n ||
        !confirmedValid ||
        !["rent", "pass_through", "owner_utilities"].includes(classification) ||
        (classification === "rent" && !confirmed) ||
        !dueInfo ||
        !txInfo ||
        txInfo.status !== "posted" ||
        txInfo.voidedAt !== null ||
        txInfo.postingKind !== "ordinary" ||
        txInfo.amountMinor <= 0n ||
        txInfo.currency !== dueInfo.currency ||
        confirmedTransferTxIds.has(txId)
      ) {
        throw new ValidationError(
          "Archive rent_receipts row violates transaction, transfer, currency, or classification constraint",
          {
            code: "ARCHIVE_INVALID_RENT_RECEIPT",
            details: { table: "rent_receipts", rowId: row.id },
          },
        );
      }
      const mode = splitId === null ? "whole" : "split";
      const prevMode = txReceiptMode.get(txId);
      if (prevMode && prevMode !== mode) {
        throw new ValidationError(
          "Archive rent_receipts mixes whole-transaction and split allocations on the same transaction",
          {
            code: "ARCHIVE_INVALID_RENT_RECEIPT",
            details: { table: "rent_receipts", rowId: row.id },
          },
        );
      }
      txReceiptMode.set(txId, mode);
      txRentalAlloc.set(txId, (txRentalAlloc.get(txId) ?? 0n) + minorVal);
      if (splitId !== null) {
        const spInfo = splitInfoById.get(splitId);
        if (!spInfo || spInfo.txId !== txId || spInfo.amountMinor <= 0n) {
          throw new ValidationError(
            "Archive rent_receipts split_id is invalid or non-inflow",
            {
              code: "ARCHIVE_INVALID_RENT_RECEIPT",
              details: { table: "rent_receipts", rowId: row.id },
            },
          );
        }
        const nextSplit = (splitReceiptSum.get(splitId) ?? 0n) + minorVal;
        const splitPl = personalLoanAllocBySplit.get(splitId) ?? 0n;
        if (nextSplit + splitPl > spInfo.amountMinor) {
          throw new ValidationError(
            "Archive rent_receipts and personal_loans total exceeds linked split amount",
            {
              code: "ARCHIVE_INVALID_RENT_RECEIPT",
              details: { table: "rent_receipts", rowId: row.id },
            },
          );
        }
        splitReceiptSum.set(splitId, nextSplit);
      }
    }

    const depDaysByAssetCcy = new Map<string, Map<Day, bigint>>();
    for (const row of rentalDepositRows) {
      const scopeId = String(row.scope_id ?? "").toLowerCase();
      const assetId = String(row.asset_id ?? "").toLowerCase();
      const txId =
        row.transaction_id !== null && row.transaction_id !== undefined
          ? String(row.transaction_id).toLowerCase()
          : null;
      const day = assertIsoDay(String(row.day ?? "").slice(0, 10));
      const kind = String(row.kind ?? "");
      const minorVal = BigInt(String(row.minor ?? "0"));
      const currency = String(row.currency ?? "").toUpperCase();
      const propInfo = propInfoById.get(assetId);
      const validKindTx =
        ((kind === "received" || kind === "refunded") && txId !== null) ||
        (kind === "forfeited" && txId === null);
      if (
        minorVal <= 0n ||
        !propInfo ||
        propInfo.assetKind !== "real_estate" ||
        !validKindTx
      ) {
        throw new ValidationError(
          "Archive rental_deposits row violates real_estate, kind, or transaction link constraint",
          {
            code: "ARCHIVE_INVALID_RENTAL_DEPOSIT",
            details: { table: "rental_deposits", rowId: row.id },
          },
        );
      }
      if (txId !== null) {
        const txInfo = txInfoById.get(txId);
        if (
          !txInfo ||
          txInfo.status !== "posted" ||
          txInfo.voidedAt !== null ||
          txInfo.postingKind !== "ordinary" ||
          txInfo.bookedOn !== day ||
          txInfo.currency !== currency ||
          confirmedTransferTxIds.has(txId) ||
          (kind === "received" && txInfo.amountMinor <= 0n) ||
          (kind === "refunded" && txInfo.amountMinor >= 0n)
        ) {
          throw new ValidationError(
            "Archive rental_deposits row violates linked transaction invariant",
            {
              code: "ARCHIVE_INVALID_RENTAL_DEPOSIT",
              details: { table: "rental_deposits", rowId: row.id },
            },
          );
        }
        txRentalAlloc.set(txId, (txRentalAlloc.get(txId) ?? 0n) + minorVal);
      }
      const bucketKey = `${scopeId}\u0000${assetId}\u0000${currency}`;
      let dayMap = depDaysByAssetCcy.get(bucketKey);
      if (!dayMap) {
        dayMap = new Map<Day, bigint>();
        depDaysByAssetCcy.set(bucketKey, dayMap);
      }
      dayMap.set(
        day,
        (dayMap.get(day) ?? 0n) + (kind === "received" ? minorVal : -minorVal),
      );
    }

    for (const [txId, totalAlloc] of txRentalAlloc.entries()) {
      const txInfo = txInfoById.get(txId);
      if (!txInfo) continue;
      const absTx =
        txInfo.amountMinor < 0n ? -txInfo.amountMinor : txInfo.amountMinor;
      const otherLiab =
        (personalLoanAllocByTx.get(txId) ?? 0n) +
        (personalSettlementAllocByTx.get(txId) ?? 0n);
      if (totalAlloc + otherLiab > absTx) {
        throw new ValidationError(
          "Archive rental receipts, deposits, and personal loan allocations exceed linked transaction amount",
          {
            code: "ARCHIVE_INVALID_RENTAL_ALLOCATION",
            details: { transactionId: txId },
          },
        );
      }
    }

    for (const dayMap of depDaysByAssetCcy.values()) {
      let running = 0n;
      for (const d of [...dayMap.keys()].sort()) {
        running += dayMap.get(d) ?? 0n;
        if (running < 0n) {
          throw new ValidationError(
            "Archive rental_deposits violates chronological or cumulative held deposit balance",
            { code: "ARCHIVE_INVALID_RENTAL_DEPOSIT" },
          );
        }
      }
    }
  }

  // Validate M3v2-32 strictly private rental_tax_profiles, rental_tax_inputs & rental_tax_classifications invariants
  const reservedRentalRefKeys = new Set([
    "__proto__",
    "constructor",
    "prototype",
  ]);
  const seenRentalTaxProfileYears = new Set<string>();
  for (const row of approvedRows("rental_tax_profiles")) {
    const vis = typeof row.visibility === "string" ? row.visibility : "";
    const yearNum = Number(row.year);
    const maritalElection = row.marital_election === true;
    const maritalComm = row.marital_community_confirmed === true;
    const stmtFiled = row.statement_filed_confirmed === true;
    const verifiedMixed = row.verified_mixed_excess_split === true;
    const verifiedRelRaw = row.verified_related_excess_minor;
    const verifiedFp =
      typeof row.verified_revenue_fingerprint === "string"
        ? row.verified_revenue_fingerprint
        : null;
    let verifiedRelValid = true;
    if (verifiedRelRaw !== null && verifiedRelRaw !== undefined) {
      try {
        verifiedRelValid = BigInt(String(verifiedRelRaw)) >= 0n;
      } catch {
        verifiedRelValid = false;
      }
    }
    const verifiedComboValid = verifiedMixed
      ? verifiedFp !== null && /^[0-9a-f]{64}$/.test(verifiedFp) && verifiedRelValid
      : (verifiedRelRaw === null || verifiedRelRaw === undefined) &&
        verifiedFp === null;
    const ruleVersion =
      typeof row.rule_version === "string" ? row.rule_version.trim() : "";
    const scopeKey = `${String(row.scope_id ?? "")}:${yearNum}`;
    if (
      vis !== "private" ||
      !Number.isInteger(yearNum) ||
      yearNum < 2020 ||
      yearNum > 2100 ||
      (maritalElection && (!maritalComm || !stmtFiled)) ||
      !verifiedComboValid ||
      ruleVersion.length === 0 ||
      ruleVersion.length > 64 ||
      seenRentalTaxProfileYears.has(scopeKey)
    ) {
      throw new ValidationError(
        "Archive rental_tax_profiles row violates private scope, year, mixed-excess verification, or spousal confirmation invariant",
        {
          code: "ARCHIVE_INVALID_RENTAL_TAX_PROFILE",
          details: { table: "rental_tax_profiles", rowId: row.id },
        },
      );
    }
    seenRentalTaxProfileYears.add(scopeKey);
  }

  for (const row of approvedRows("rental_tax_inputs")) {
    const vis = typeof row.visibility === "string" ? row.visibility : "";
    const yearNum = Number(row.year);
    const propRef =
      typeof row.property_ref === "string" ? row.property_ref.trim() : "";
    const dayStr = typeof row.day === "string" ? row.day.slice(0, 10) : "";
    const dayYear = Number.parseInt(dayStr.slice(0, 4), 10);
    let eligibleMinor = 0n;
    try {
      eligibleMinor = BigInt(String(row.eligible_minor ?? "0"));
    } catch {
      eligibleMinor = 0n;
    }
    if (
      vis !== "private" ||
      !Number.isInteger(yearNum) ||
      yearNum < 2020 ||
      yearNum > 2100 ||
      propRef.length === 0 ||
      propRef.length > 120 ||
      reservedRentalRefKeys.has(propRef) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(dayStr) ||
      dayYear !== yearNum ||
      eligibleMinor <= 0n
    ) {
      throw new ValidationError(
        "Archive rental_tax_inputs row violates private scope, year/day, property_ref, or eligible_minor invariant",
        {
          code: "ARCHIVE_INVALID_RENTAL_TAX_INPUT",
          details: { table: "rental_tax_inputs", rowId: row.id },
        },
      );
    }
  }

  const seenRentalTaxClassifications = new Set<string>();
  for (const row of approvedRows("rental_tax_classifications")) {
    const vis = typeof row.visibility === "string" ? row.visibility : "";
    const yearNum = Number(row.year);
    const propRef =
      typeof row.property_ref === "string" ? row.property_ref.trim() : "";
    const uniqueKey = `${String(row.scope_id ?? "")}:${String(row.owner_user_id ?? "")}:${yearNum}:${propRef}`;
    if (
      vis !== "private" ||
      !Number.isInteger(yearNum) ||
      yearNum < 2020 ||
      yearNum > 2100 ||
      propRef.length === 0 ||
      propRef.length > 120 ||
      reservedRentalRefKeys.has(propRef) ||
      typeof row.related !== "boolean" ||
      typeof row.confirmed !== "boolean" ||
      seenRentalTaxClassifications.has(uniqueKey)
    ) {
      throw new ValidationError(
        "Archive rental_tax_classifications row violates private scope, year, property_ref, or uniqueness invariant",
        {
          code: "ARCHIVE_INVALID_RENTAL_TAX_CLASSIFICATION",
          details: { table: "rental_tax_classifications", rowId: row.id },
        },
      );
    }
    seenRentalTaxClassifications.add(uniqueKey);
  }

  // Validate M3v2-35 strictly private inflation_baskets & basket_items invariants
  const seenInflationBasketScopes = new Set<string>();
  for (const row of approvedRows("inflation_baskets")) {
    const vis = typeof row.visibility === "string" ? row.visibility : "";
    const consentGranted = row.consent_granted;
    const consentAt = row.consent_granted_at;
    const sharedOptIn = row.shared_summary_opt_in;
    let basketVersion = 0n;
    try {
      basketVersion = BigInt(String(row.basket_version ?? "0"));
    } catch {
      basketVersion = 0n;
    }
    const hasConsentAt =
      typeof consentAt === "string" && consentAt.trim().length > 0;
    const scopeKey = String(row.scope_id ?? "").toLowerCase();
    if (
      vis !== "private" ||
      typeof consentGranted !== "boolean" ||
      typeof sharedOptIn !== "boolean" ||
      (consentGranted && !hasConsentAt) ||
      (!consentGranted && hasConsentAt) ||
      (sharedOptIn && !consentGranted) ||
      basketVersion < 1n ||
      seenInflationBasketScopes.has(scopeKey)
    ) {
      throw new ValidationError(
        "Archive inflation_baskets row violates private scope, consent, shared summary opt-in, or version invariant",
        {
          code: "ARCHIVE_INVALID_INFLATION_BASKET",
          details: { table: "inflation_baskets", rowId: row.id },
        },
      );
    }
    seenInflationBasketScopes.add(scopeKey);
  }

  const validBasketUnits = new Set(["g", "kg", "ml", "l", "piece"]);
  const approvedReceiptItemsById = new Map<
    string,
    { readonly scopeId: string; readonly documentId: string }
  >();
  for (const ri of approvedRows("receipt_items")) {
    approvedReceiptItemsById.set(String(ri.id).toLowerCase(), {
      scopeId: String(ri.scope_id ?? "").toLowerCase(),
      documentId: String(ri.document_id ?? "").toLowerCase(),
    });
  }
  const approvedDocTypeById = new Map<string, string>();
  for (const doc of parsed.documents) {
    if (!isApprovedVisibility(doc.visibility, approved)) continue;
    approvedDocTypeById.set(doc.id.toLowerCase(), doc.docType);
  }
  const seenBasketItemRefs = new Set<string>();
  for (const row of approvedRows("basket_items")) {
    const vis = typeof row.visibility === "string" ? row.visibility : "";
    const productKeyRaw =
      typeof row.product_key === "string" ? row.product_key : "";
    const productKeyTrimmed = productKeyRaw.trim();
    const packScale = Number(row.pack_scale);
    const unit = typeof row.unit === "string" ? row.unit : "";
    let packAtoms = 0n;
    try {
      packAtoms = BigInt(String(row.pack_atoms ?? "0"));
    } catch {
      packAtoms = 0n;
    }
    const riIdLower = String(row.receipt_item_id ?? "").toLowerCase();
    const riScopeLower = String(row.receipt_item_scope_id ?? "").toLowerCase();
    const targetRi = approvedReceiptItemsById.get(riIdLower);
    const targetDocType = targetRi
      ? approvedDocTypeById.get(targetRi.documentId)
      : undefined;
    const dedupKey = `${String(row.basket_id ?? "").toLowerCase()}:${riIdLower}`;
    if (
      vis !== "private" ||
      productKeyTrimmed.length === 0 ||
      productKeyTrimmed.length > 120 ||
      productKeyRaw !== productKeyTrimmed ||
      packAtoms <= 0n ||
      !Number.isInteger(packScale) ||
      packScale < 0 ||
      packScale > 12 ||
      !validBasketUnits.has(unit) ||
      typeof row.confirmed !== "boolean" ||
      !targetRi ||
      targetRi.scopeId !== riScopeLower ||
      (targetDocType !== "receipt" && targetDocType !== "invoice") ||
      seenBasketItemRefs.has(dedupKey)
    ) {
      throw new ValidationError(
        "Archive basket_items row violates private scope, pack/unit, receipt document type, or uniqueness invariant",
        {
          code: "ARCHIVE_INVALID_BASKET_ITEM",
          details: { table: "basket_items", rowId: row.id },
        },
      );
    }
    seenBasketItemRefs.add(dedupKey);
  }

  // C4 & I7: enforce bidirectional receivable <-> settlement_receivable, currency/cash_kind,
  // and ALL creation-time transaction-link invariants on restored oki_cash_events
  const okiEventTxKeys = new Set<string>();
  for (const row of approvedRows("oki_cash_events")) {
    const eventKind =
      typeof row.event_kind === "string" ? row.event_kind.trim() : "";
    const cashKind =
      typeof row.cash_kind === "string" ? row.cash_kind.trim() : "";
    const isReceivableKind = eventKind === "receivable";
    const isSettlementReceivableCash = cashKind === "settlement_receivable";
    if (isReceivableKind !== isSettlementReceivableCash) {
      throw new ValidationError(
        `Archive contains invalid OKI cash event kind/cash_kind pair (${eventKind} / ${cashKind})`,
        {
          code: "INVALID_OKI_CASH_KIND",
          details: {
            eventId: row.id,
            eventKind,
            cashKind,
          },
        },
      );
    }
    const evCurrency =
      typeof row.currency === "string"
        ? normalizeCurrency(row.currency)
        : null;
    if (
      evCurrency === "PLN" &&
      (cashKind === "foreign_cash" || cashKind === "foreign_deposit")
    ) {
      throw new ValidationError(
        "Archive contains PLN OKI cash event with foreign cash_kind",
        {
          code: "INVALID_OKI_CASH_KIND",
          details: { eventId: row.id, currency: evCurrency, cashKind },
        },
      );
    }
    if (
      evCurrency !== null &&
      evCurrency !== "PLN" &&
      (cashKind === "pln_cash" || cashKind === "pln_deposit")
    ) {
      throw new ValidationError(
        "Archive contains foreign-currency OKI cash event with PLN cash_kind",
        {
          code: "INVALID_OKI_CASH_KIND",
          details: { eventId: row.id, currency: evCurrency, cashKind },
        },
      );
    }

    if (
      typeof row.transaction_id === "string" &&
      row.transaction_id.trim().length > 0
    ) {
      const vis = String(row.visibility);
      const txIdLower = row.transaction_id.trim().toLowerCase();
      const key = `${vis}|${txIdLower}`;
      if (okiEventTxKeys.has(key)) {
        throw new ValidationError(
          "Archive links multiple OKI cash events to the same transaction",
          {
            code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
            details: {
              eventId: row.id,
              transactionId: row.transaction_id,
              reason: "duplicate_transaction_id",
            },
          },
        );
      }
      okiEventTxKeys.add(key);

      const linkedTx = txsByVisAndId.get(key);
      if (!linkedTx) {
        throw new ValidationError(
          "Archive links an OKI cash event to a missing or cross-scope transaction",
          {
            code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
            details: {
              eventId: row.id,
              transactionId: row.transaction_id,
              reason: "missing_transaction",
            },
          },
        );
      }
      if (linkedTx.status !== "posted") {
        throw new ValidationError(
          "Archive links an OKI cash event to a non-posted transaction",
          {
            code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
            details: {
              eventId: row.id,
              transactionId: row.transaction_id,
              status: linkedTx.status,
            },
          },
        );
      }
      if (linkedTx.posting_kind !== "ordinary") {
        throw new ValidationError(
          "Archive links an OKI cash event to a non-ordinary transaction",
          {
            code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
            details: {
              eventId: row.id,
              transactionId: row.transaction_id,
              postingKind: linkedTx.posting_kind,
            },
          },
        );
      }

      const portfolioKey =
        typeof row.portfolio_id === "string"
          ? `${vis}|${row.portfolio_id.trim().toLowerCase()}`
          : "";
      const portfolio = portfoliosByVisAndId.get(portfolioKey);
      const settlementAccountId =
        portfolio &&
        portfolio.tax_wrapper === "oki" &&
        typeof portfolio.settlement_account_id === "string" &&
        portfolio.settlement_account_id.trim().length > 0
          ? portfolio.settlement_account_id.trim().toLowerCase()
          : null;
      const txAccountId =
        typeof linkedTx.account_id === "string"
          ? linkedTx.account_id.trim().toLowerCase()
          : null;
      if (
        settlementAccountId === null ||
        txAccountId === null ||
        txAccountId !== settlementAccountId
      ) {
        throw new ValidationError(
          "Archive links an OKI cash event to a transaction outside the OKI portfolio settlement account",
          {
            code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
            details: {
              eventId: row.id,
              portfolioId: row.portfolio_id,
              transactionId: row.transaction_id,
              txAccountId,
              settlementAccountId,
            },
          },
        );
      }

      const txCurrency =
        typeof linkedTx.currency === "string"
          ? normalizeCurrency(linkedTx.currency)
          : null;
      if (evCurrency === null || txCurrency === null || txCurrency !== evCurrency) {
        throw new ValidationError(
          "Archive links an OKI cash event to a transaction with a mismatched currency",
          {
            code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
            details: {
              eventId: row.id,
              transactionId: row.transaction_id,
              eventCurrency: evCurrency,
              txCurrency,
            },
          },
        );
      }

      let evAmount: bigint;
      let txAmount: bigint;
      try {
        evAmount = BigInt(String(row.amount_minor));
        txAmount = BigInt(String(linkedTx.amount_minor));
      } catch {
        throw new ValidationError(
          "Archive contains non-integer amount_minor on linked OKI cash event or transaction",
          {
            code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
            details: { eventId: row.id, transactionId: row.transaction_id },
          },
        );
      }
      const expectsPositive =
        eventKind === "deposit" ||
        eventKind === "transfer_in" ||
        eventKind === "receivable";
      if (expectsPositive ? txAmount <= 0n : txAmount >= 0n) {
        throw new ValidationError(
          "Archive links an OKI cash event to a transaction with an incompatible sign",
          {
            code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
            details: {
              eventId: row.id,
              transactionId: row.transaction_id,
              eventKind,
              txAmountMinor: txAmount.toString(10),
            },
          },
        );
      }
      const absTxAmount = txAmount < 0n ? -txAmount : txAmount;
      if (absTxAmount !== evAmount) {
        throw new ValidationError(
          "Archive links an OKI cash event to a transaction with a mismatched amount",
          {
            code: "ARCHIVE_INVALID_OKI_EVENT_LINK",
            details: {
              eventId: row.id,
              transactionId: row.transaction_id,
              eventAmountMinor: evAmount.toString(10),
              txAmountMinor: txAmount.toString(10),
            },
          },
        );
      }
    }
  }

  // I7: Art. 23 ust. 5 fundException requires account_form = 'investment_fund' + documented basis & source
  for (const row of approvedRows("oki_accounts")) {
    if (row.fund_exception === true) {
      const basis =
        typeof row.fund_exception_basis === "string"
          ? row.fund_exception_basis.trim()
          : "";
      const source =
        typeof row.fund_exception_source === "string"
          ? row.fund_exception_source.trim()
          : "";
      if (
        row.account_form !== "investment_fund" ||
        basis.length === 0 ||
        source.length === 0
      ) {
        throw new ValidationError(
          "Archive enables Art. 23 ust. 5 fund_exception on an invalid OKI account form or without documented evidence",
          {
            code: "INVALID_OKI_FUND_EXCEPTION",
            details: {
              okiAccountId: row.id,
              accountForm: row.account_form,
            },
          },
        );
      }
    }
  }

  // I7: Art. 26 cash-kind classification constraints
  for (const row of approvedRows("oki_classifications")) {
    if (row.cash_kind !== null && row.cash_kind !== undefined) {
      if (
        !isOkiCashKind(row.cash_kind) ||
        !isOkiGroup(row.oki_group) ||
        !isAllowedOkiCashKindGroup(row.cash_kind, row.oki_group)
      ) {
        throw new ValidationError(
          `Archive contains invalid Art. 26 OKI cash classification (${String(row.cash_kind)} -> ${String(row.oki_group)})`,
          {
            code: "INVALID_OKI_CASH_CLASSIFICATION",
            details: {
              classificationId: row.id,
              cashKind: row.cash_kind,
              okiGroup: row.oki_group,
            },
          },
        );
      }
    }
  }
}

/**
 * Validates a portable Tresorium ZIP archive against the caller's target
 * workspace without writing any database rows or storage objects.
 */
export async function planRestore(
  ctx: Ctx,
  zip: Uint8Array,
  options: RestoreOptions = {},
): Promise<RestorePlan> {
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
  if (ctx.role !== "owner") {
    throw new ForbiddenError("Only workspace owners may plan archive restore", {
      code: "INSUFFICIENT_SCOPE",
    });
  }

  const approved = resolveApprovedVisibilities(options);
  const parsed = await parseAndValidateArchive(zip, options);

  const plan = await withScope(
    ctx,
    async (tx) => {
      const { workspace, targetScopesByVisibility } =
        await loadAndValidateTargetWorkspace(tx, ctx, parsed, approved, {
          forUpdate: false,
        });

      await resolveRestoredOkiTaxpayers(
        tx,
        ctx,
        parsed,
        approved,
        targetScopesByVisibility,
      );
      validateRestoredOkiAndLinkInvariants(parsed, approved);
  validateRestoredAllowanceInvariants(parsed, approved);

      // Verify any referenced instruments not present in manifest catalog exist in DB
      if (!parsed.manifest.wealth && parsed.referencedInstrumentIds.size > 0) {
        const instRes = await tx.client.query<{ id: string }>(
          "SELECT id FROM public.instruments WHERE id = ANY($1::uuid[])",
          [[...parsed.referencedInstrumentIds]],
        );
        const found = new Set(instRes.rows.map((r) => r.id.toLowerCase()));
        for (const reqId of parsed.referencedInstrumentIds) {
          if (!found.has(reqId)) {
            throw new ValidationError(
              `Referenced instrument '${reqId}' does not exist in target catalog`,
              { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
            );
          }
        }
      }

      return buildRestorePlan(parsed, workspace.kind, approved);
    },
    {
      ...(options.pool ? { pool: options.pool } : {}),
      ...(options.expectedEpoch !== undefined
        ? { expectedEpoch: options.expectedEpoch }
        : {}),
    },
  );

  return validateOutput(RestorePlanSchema, plan);
}

interface NormalizedCatalogInstrument {
  readonly oldIdLower: string;
  readonly isin: string | null;
  readonly mic: string | null;
  readonly symbol: string;
  readonly name: string;
  readonly kind: InstrumentKind;
  readonly currency: SupportedCurrency;
  readonly scale: number;
}

function validateWealthDaySpan(
  from: Day | null,
  to: Day | null,
  contextLabel: string,
): void {
  if ((from === null) !== (to === null)) {
    throw new ValidationError(
      `${contextLabel} must specify both 'from' and 'to' or leave both null`,
      { code: "ARCHIVE_INVALID_MANIFEST" },
    );
  }
  if (from === null || to === null) {
    return;
  }
  const f = assertIsoDay(from);
  const t = assertIsoDay(to);
  if (f > t) {
    throw new ValidationError(
      `${contextLabel} has 'from' (${f}) after 'to' (${t})`,
      { code: "ARCHIVE_INVALID_MANIFEST" },
    );
  }
  const [fy, fm, fd] = f.split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = t.split("-").map(Number) as [number, number, number];
  const spanDays =
    Math.floor(
      (Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000,
    ) + 1;
  if (
    !Number.isFinite(spanDays) ||
    spanDays < 1 ||
    spanDays > RESTORE_MAX_WEALTH_DAYS_SPAN
  ) {
    throw new ValidationError(
      `${contextLabel} day span (${spanDays}) exceeds maximum allowed (${RESTORE_MAX_WEALTH_DAYS_SPAN} days)`,
      { code: "ARCHIVE_INVALID_MANIFEST" },
    );
  }
}

function normalizeAndValidateCatalogInstrument(
  inst: ExportInstrumentRefDto,
): NormalizedCatalogInstrument {
  const symbol = inst.symbol.trim();
  const name = inst.name.trim();
  const mic = inst.mic?.trim().toUpperCase() || null;
  const isin = inst.isin?.trim().toUpperCase() || null;
  const kind = inst.kind.trim().toLowerCase();

  if (symbol.length < 1 || symbol.length > 64) {
    throw new ValidationError(
      `Invalid catalog instrument symbol '${inst.symbol}'`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }
  if (name.length < 1 || name.length > 200) {
    throw new ValidationError(
      `Invalid catalog instrument name for '${symbol}'`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }
  if (isin !== null && (isin.length < 2 || isin.length > 32)) {
    throw new ValidationError(
      `Invalid catalog instrument ISIN '${inst.isin}' for '${symbol}'`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }
  if (mic !== null && (mic.length < 2 || mic.length > 16)) {
    throw new ValidationError(
      `Invalid catalog instrument MIC '${inst.mic}' for '${symbol}'`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }
  if (!VALID_INSTRUMENT_KINDS.has(kind)) {
    throw new ValidationError(
      `Invalid catalog instrument kind '${inst.kind}' for '${symbol}'`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }
  if (!Number.isInteger(inst.scale) || inst.scale < 0 || inst.scale > 18) {
    throw new ValidationError(
      `Invalid catalog instrument scale '${String(inst.scale)}' for '${symbol}' (expected 0..18)`,
      { code: "ARCHIVE_INVALID_VALUE" },
    );
  }

  let currency: SupportedCurrency;
  try {
    currency = normalizeCurrency(inst.currency);
  } catch (err) {
    throw new ValidationError(
      `Invalid catalog instrument currency '${inst.currency}' for '${symbol}'`,
      { code: "ARCHIVE_INVALID_VALUE", cause: err },
    );
  }

  return {
    oldIdLower: inst.id.toLowerCase(),
    isin,
    mic,
    symbol,
    name,
    kind: kind as InstrumentKind,
    currency,
    scale: inst.scale,
  };
}

async function lookupExistingCatalogInstrument(
  tx: Tx,
  inst: NormalizedCatalogInstrument,
): Promise<string | null> {
  if (inst.isin !== null) {
    const res = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.instruments
       WHERE isin = $1::text
         AND COALESCE(mic, '') = COALESCE($2::text, '')
         AND currency = $3::text
       LIMIT 1`,
      [inst.isin, inst.mic, inst.currency],
    );
    return res.rows[0]?.id ?? null;
  }
  const res = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.instruments
     WHERE isin IS NULL
       AND symbol = $1::text
       AND COALESCE(mic, '') = COALESCE($2::text, '')
       AND currency = $3::text
       AND kind = $4::text
     LIMIT 1`,
    [inst.symbol, inst.mic, inst.currency, inst.kind],
  );
  return res.rows[0]?.id ?? null;
}

async function resolveAndUpsertCatalogInstruments(
  tx: Tx,
  catalog: readonly ExportInstrumentRefDto[],
  referencedIds: ReadonlySet<string>,
): Promise<Map<string, Id>> {
  const idMap = new Map<string, Id>();

  for (const rawInst of catalog) {
    const inst = normalizeAndValidateCatalogInstrument(rawInst);

    // Try matching existing global catalog instrument first
    const existingId = await lookupExistingCatalogInstrument(tx, inst);
    if (existingId) {
      idMap.set(inst.oldIdLower, existingId);
      continue;
    }

    // Use a SAVEPOINT so a concurrent unique-key race (23505) can recover cleanly
    // without aborting the enclosing restore transaction.
    await tx.client.query("SAVEPOINT restore_instrument_upsert");
    try {
      const inserted = await tx.client.query<{ id: string }>(
        `INSERT INTO public.instruments (isin, mic, symbol, name, kind, currency, scale)
         VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::smallint)
         RETURNING id`,
        [
          inst.isin,
          inst.mic,
          inst.symbol,
          inst.name,
          inst.kind,
          inst.currency,
          inst.scale,
        ],
      );
      await tx.client.query("RELEASE SAVEPOINT restore_instrument_upsert");
      idMap.set(inst.oldIdLower, inserted.rows[0]!.id);
    } catch (err) {
      await tx.client
        .query("ROLLBACK TO SAVEPOINT restore_instrument_upsert")
        .catch(() => undefined);
      await tx.client
        .query("RELEASE SAVEPOINT restore_instrument_upsert")
        .catch(() => undefined);

      const pgCode =
        err && typeof err === "object" && "code" in err
          ? String((err as { code?: unknown }).code ?? "")
          : "";
      if (pgCode === "23505") {
        const racedId = await lookupExistingCatalogInstrument(tx, inst);
        if (racedId) {
          idMap.set(inst.oldIdLower, racedId);
          continue;
        }
      }
      throw classifyInsertDbError(err, "instruments");
    }
  }

  // Resolve any remaining referenced instrument IDs directly against public.instruments (e.g. legacy v1)
  const missingLookup = [...referencedIds].filter((id) => !idMap.has(id));
  if (missingLookup.length > 0) {
    const existingRes = await tx.client.query<{ id: string }>(
      "SELECT id FROM public.instruments WHERE id = ANY($1::uuid[])",
      [missingLookup],
    );
    for (const row of existingRes.rows) {
      idMap.set(row.id.toLowerCase(), row.id);
    }
    for (const reqId of missingLookup) {
      if (!idMap.has(reqId)) {
        throw new ValidationError(
          `Referenced instrument '${reqId}' is missing from archive and target catalog`,
          { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
        );
      }
    }
  }

  return idMap;
}

function classifyInsertDbError(err: unknown, tableName: string): Error {
  if (err instanceof DomainError) return err;
  if (err && typeof err === "object" && "code" in err) {
    const pgCode = String((err as { code?: unknown }).code ?? "");
    if (
      pgCode === "23503" ||
      pgCode === "23514" ||
      pgCode === "23502" ||
      pgCode === "23505" ||
      pgCode === "22P02" ||
      pgCode === "22003" ||
      pgCode === "22007" ||
      pgCode === "22008"
    ) {
      return new ValidationError(
        `Restored row in '${tableName}' violated database schema constraint (${pgCode})`,
        { code: "ARCHIVE_SCHEMA_VIOLATION", cause: err },
      );
    }
  }
  return err instanceof Error ? err : new Error(String(err));
}

function formatDayStr(val: Date | string): Day {
  if (val instanceof Date) {
    return val.toISOString().slice(0, 10) as Day;
  }
  return assertIsoDay(String(val).slice(0, 10));
}

function formatInstantStr(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

async function recalculateRestoredWealthProjections(params: {
  readonly tx: Tx;
  readonly parsed: ParsedArchive;
  readonly approved: { readonly allowPrivate: boolean; readonly allowShared: boolean };
  readonly targetScopesByVisibility: ReadonlyMap<"private" | "shared", Scope>;
  readonly idMapByTable: ReadonlyTableScopedIdMap;
  readonly instrumentIdMap: ReadonlyMap<string, Id>;
  readonly membershipEpoch: bigint;
}): Promise<number> {
  const {
    tx,
    parsed,
    approved,
    targetScopesByVisibility,
    idMapByTable,
    instrumentIdMap,
    membershipEpoch,
  } = params;
  const wealth: ExportWealthManifestV1Dto | undefined = parsed.manifest.wealth;

  // Determine projection date span [from, to]
  let fromDay: Day | null = wealth?.wealthPeriod.from ?? null;
  let toDay: Day | null = wealth?.wealthPeriod.to ?? null;

  if (!fromDay || !toDay) {
    const runRows = (parsed.rowsByTable.get("valuation_runs") ?? []).filter(
      (r) =>
        isApprovedVisibility(r.visibility, approved) && r.is_active === true,
    );
    for (const run of runRows) {
      const f = typeof run.from_day === "string" ? (run.from_day as Day) : null;
      const t = typeof run.to_day === "string" ? (run.to_day as Day) : null;
      if (f && (!fromDay || f < fromDay)) fromDay = f;
      if (t && (!toDay || t > toDay)) toDay = t;
    }
  }

  if (!fromDay || !toDay) {
    return 0;
  }
  validateWealthDaySpan(fromDay, toDay, "wealth projection");

  registerPlCountryPack();

  const baseCurrency: SupportedCurrency = normalizeCurrency(
    wealth?.baseCurrency ?? parsed.manifest.baseCurrency,
  );
  const workspaceCountry = (wealth?.country ?? parsed.manifest.country)
    .trim()
    .toUpperCase();
  const workspaceTimeZone = wealth?.timezone ?? parsed.manifest.timezone;

  // Collect reference instruments mapped to new target instrument IDs
  const instruments: WealthInstrumentInput[] = [];
  const seenInstIds = new Set<string>();
  for (const i of wealth?.referenceCatalog.instruments ?? []) {
    const mappedId = instrumentIdMap.get(i.id.toLowerCase()) ?? i.id;
    if (seenInstIds.has(mappedId)) continue;
    seenInstIds.add(mappedId);
    instruments.push({
      id: mappedId,
      symbol: i.symbol.trim().toUpperCase(),
      mic: i.mic?.trim().toUpperCase() || null,
      isin: i.isin,
      kind: i.kind as InstrumentKind,
      currency: normalizeCurrency(i.currency),
      scale: Number(i.scale ?? 8),
    });
  }

  // Merge macro observations from DB + manifest catalog (deduplicated)
  const macroByKey = new Map<string, Observation>();
  const dbMacroRes = await tx.client.query<{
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
  }>(
    `SELECT series_kind, period,
            to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS published_day,
            effective_from,
            value_n::text AS value_n,
            value_d::text AS value_d,
            value_bps::text AS value_bps,
            source, source_url, revision
     FROM public.macro_series
     WHERE UPPER(country) = $1::text
     ORDER BY series_kind ASC, period ASC, revision ASC`,
    [workspaceCountry],
  );
  for (const r of dbMacroRes.rows) {
    const key = `${r.series_kind}|${r.period}|${r.source}|${r.revision}`;
    macroByKey.set(key, {
      kind: r.series_kind as MacroObservationKind,
      period: r.period,
      publishedAt: assertIsoDay(r.published_day),
      effectiveFrom: formatDayStr(r.effective_from),
      value: assertValidRatio({ n: BigInt(r.value_n), d: BigInt(r.value_d) }),
      valueBps: assertPgBigInt(BigInt(r.value_bps), "macro.valueBps"),
      source: r.source,
      ...(r.source_url ? { sourceUrl: r.source_url } : {}),
      revision: Number(r.revision),
    });
  }
  for (const m of wealth?.referenceCatalog.macroObservations ?? []) {
    const key = `${m.seriesKind}|${m.period}|${m.source}|${m.revision}`;
    if (!macroByKey.has(key)) {
      macroByKey.set(key, {
        kind: m.seriesKind as MacroObservationKind,
        period: m.period,
        publishedAt: assertIsoDay(m.publishedAt),
        effectiveFrom: assertIsoDay(m.effectiveFrom),
        value: assertValidRatio({ n: BigInt(m.valueN), d: BigInt(m.valueD) }),
        valueBps: assertPgBigInt(BigInt(m.valueBps), "macro.valueBps"),
        source: m.source,
        ...(m.sourceUrl ? { sourceUrl: m.sourceUrl } : {}),
        revision: m.revision,
      });
    }
  }
  const macroObservations = [...macroByKey.values()];

  // Keep public quotes strictly separate from tenant BYOK quotes so private
  // valuations never influence shared wealth projections (and vice versa).
  const publicMarketQuotes: WealthMarketQuoteInput[] = [];
  const byokPermittedQuotes = (
    wealth?.referenceCatalog.permittedQuotes ?? []
  ).filter((q) => q.scope === "byok");
  const hasByokQuotesTable = !parsed.missingTables.includes("byok_market_quotes");

  const candidateKeySet = new Set<string>();
  const currencySet = new Set<string>([baseCurrency]);

  for (const inst of instruments) {
    for (const key of buildInstrumentCandidateKeys(inst)) {
      candidateKeySet.add(key);
    }
    if (/^[A-Z]{3}$/.test(inst.currency)) {
      currencySet.add(inst.currency);
    }
  }

  for (const q of wealth?.referenceCatalog.permittedQuotes ?? []) {
    if (q.scope !== "public") continue;
    const effectiveDay = assertIsoDay(q.effectiveDay);
    if (
      q.interval !== "1day" ||
      effectiveDay > toDay ||
      (q.basis !== "raw" &&
        !(
          q.basis === "fixing" &&
          (q.instrument.startsWith("goldPL:") || q.source === "nbp:gold")
        ))
    ) {
      continue;
    }
    const qCcy = normalizeCurrency(q.currency);
    currencySet.add(qCcy);
    publicMarketQuotes.push({
      instrument: q.instrument,
      currency: qCcy,
      effectiveDay,
      value: assertValidRatio({ n: BigInt(q.valueN), d: BigInt(q.valueD) }),
      basis: q.basis as QuoteBasis,
      ...(q.mic ? { mic: q.mic } : {}),
      ...(q.unit ? { unit: q.unit } : {}),
      quotedAt: q.quotedAt,
      revision: q.revision,
      source: q.source,
    });
  }

  for (const row of parsed.rowsByTable.get("crypto_addresses") ?? []) {
    if (!isApprovedVisibility(row.visibility, approved)) continue;
    const cg =
      typeof row.coingecko_id === "string"
        ? row.coingecko_id.trim().toLowerCase()
        : "";
    if (cg) {
      candidateKeySet.add(`crypto:${cg}`);
      candidateKeySet.add(cg);
    }
  }
  for (const row of parsed.rowsByTable.get("crypto_manual_positions") ?? []) {
    if (!isApprovedVisibility(row.visibility, approved)) continue;
    const cg =
      typeof row.coingecko_id === "string"
        ? row.coingecko_id.trim().toLowerCase()
        : "";
    const sym =
      typeof row.symbol === "string" ? row.symbol.trim().toUpperCase() : "";
    if (cg) {
      candidateKeySet.add(`crypto:${cg}`);
      candidateKeySet.add(cg);
    }
    if (sym) {
      candidateKeySet.add(`crypto:${sym.toLowerCase()}`);
      candidateKeySet.add(sym);
    }
    if (
      typeof row.cost_basis_currency === "string" &&
      /^[A-Z]{3}$/i.test(row.cost_basis_currency.trim())
    ) {
      currencySet.add(row.cost_basis_currency.trim().toUpperCase());
    }
  }
  for (const row of parsed.rowsByTable.get("metal_lots") ?? []) {
    if (!isApprovedVisibility(row.visibility, approved)) continue;
    const code =
      typeof row.metal_code === "string"
        ? row.metal_code.trim().toUpperCase()
        : "";
    if (code) {
      candidateKeySet.add(`metal:${code}`);
      candidateKeySet.add(code);
      if (code === "XAU") {
        candidateKeySet.add("goldPL:XAU");
      }
    }
    if (
      typeof row.cost_currency === "string" &&
      /^[A-Z]{3}$/i.test(row.cost_currency.trim())
    ) {
      currencySet.add(row.cost_currency.trim().toUpperCase());
    }
  }
  for (const tableCol of [
    ["accounts", "currency"],
    ["properties", "currency"],
    ["appraisals", "currency"],
    ["loans", "currency"],
    ["personal_loans", "currency"],
    ["trades", "gross_currency"],
    ["byok_market_quotes", "currency"],
    ["oki_cash_events", "currency"],
  ] as const) {
    const [tbl, col] = tableCol;
    for (const row of parsed.rowsByTable.get(tbl) ?? []) {
      if (!isApprovedVisibility(row.visibility, approved)) continue;
      const raw = row[col];
      if (typeof raw === "string" && /^[A-Z]{3}$/i.test(raw.trim())) {
        currencySet.add(raw.trim().toUpperCase());
      }
    }
  }
  for (const q of byokPermittedQuotes) {
    if (/^[A-Z]{3}$/i.test(q.currency.trim())) {
      currencySet.add(q.currency.trim().toUpperCase());
    }
  }
  const hasApprovedBonds = (parsed.rowsByTable.get("bond_positions") ?? []).some(
    (b) => isApprovedVisibility(b.visibility, approved),
  );
  const hasApprovedOkiAccounts = (
    parsed.rowsByTable.get("oki_accounts") ?? []
  ).some((a) => isApprovedVisibility(a.visibility, approved));
  if ((hasApprovedBonds || hasApprovedOkiAccounts) && baseCurrency !== "PLN") {
    currencySet.add("PLN");
  }

  // Scoped fallback query against global public.market_quotes for archive instruments only
  const candidateKeys = [...candidateKeySet].sort();
  if (candidateKeys.length > 0) {
    const dbMarketRes = await tx.client.query<{
      source: string;
      instrument: string;
      mic: string;
      currency: string;
      effective_day: Date | string;
      basis: string;
      value_n: string;
      value_d: string;
      revision: number;
      quoted_at: Date | string;
    }>(
      `SELECT source, instrument, mic, currency, effective_day, basis,
              value_n::text AS value_n, value_d::text AS value_d,
              revision, quoted_at
       FROM public.market_quotes
       WHERE interval = '1day'
         AND is_current = true
         AND effective_day <= $1::date
         AND instrument = ANY($2::text[])
         AND (
           basis = 'raw'
           OR (basis = 'fixing' AND (instrument LIKE 'goldPL:%' OR source = 'nbp:gold'))
         )`,
      [toDay, candidateKeys],
    );
    for (const r of dbMarketRes.rows) {
      if (!isRedistributableMarketSource(r.source)) continue;
      const effectiveDay = formatDayStr(r.effective_day);
      const qCcy = normalizeCurrency(r.currency);
      currencySet.add(qCcy);
      const unit = inferMarketQuoteUnit({
        instrument: r.instrument,
        source: r.source,
        mic: r.mic,
      });
      publicMarketQuotes.push({
        instrument: r.instrument,
        currency: qCcy,
        effectiveDay,
        value: assertValidRatio({ n: BigInt(r.value_n), d: BigInt(r.value_d) }),
        basis: r.basis as QuoteBasis,
        ...(r.mic ? { mic: r.mic } : {}),
        ...(unit ? { unit } : {}),
        quotedAt: formatInstantStr(r.quoted_at),
        revision: Number(r.revision),
        source: r.source,
      });
    }
  }

  // Public FX quotes (manifest permittedFxQuotes + scoped public.market_quotes FX rows)
  // Also preserve raw non-inverted `from -> PLN` NBP Table A quotes for OKI art. 24 tax FX
  // even when workspace `baseCurrency` is non-PLN (e.g. `EUR`), because `publicFxQuotes`
  // inverts `EUR/PLN` into `PLN/EUR` for `wealth_days`!
  const publicFxQuotes: WealthFxQuoteInput[] = [];
  const publicOkiTaxFxQuotes: WealthFxQuoteInput[] = [];
  for (const fx of wealth?.referenceCatalog.permittedFxQuotes ?? []) {
    const effectiveDay = assertIsoDay(fx.effectiveDay);
    if (effectiveDay > toDay) continue;
    const [fromRaw, toRaw] = fx.instrument.includes("/")
      ? fx.instrument.split("/")
      : [fx.instrument, fx.currency];
    if (!fromRaw || !toRaw || fromRaw === toRaw) continue;
    const fromCcy = normalizeCurrency(fromRaw);
    const toCcy = normalizeCurrency(toRaw);
    const vn = BigInt(fx.valueN);
    const vd = BigInt(fx.valueD);
    if (vn <= 0n || vd <= 0n) continue;
    if (
      fx.source === "nbp:table_a" &&
      fx.basis === "fixing" &&
      toCcy === "PLN" &&
      fromCcy !== "PLN"
    ) {
      publicOkiTaxFxQuotes.push({
        from: fromCcy,
        to: "PLN",
        effectiveDay,
        value: assertValidRatio({ n: vn, d: vd }),
        source: fx.source,
        basis: fx.basis as QuoteBasis,
        at: fx.quotedAt,
      });
    }
    if (fromCcy === baseCurrency && toCcy !== baseCurrency) {
      publicFxQuotes.push({
        from: toCcy,
        to: baseCurrency,
        effectiveDay,
        value: assertValidRatio({ n: vd, d: vn }),
        source: fx.source,
        basis: fx.basis as QuoteBasis,
        at: fx.quotedAt,
      });
    } else {
      publicFxQuotes.push({
        from: fromCcy,
        to: toCcy,
        effectiveDay,
        value: assertValidRatio({ n: vn, d: vd }),
        source: fx.source,
        basis: fx.basis as QuoteBasis,
        at: fx.quotedAt,
      });
    }
  }

  const relevantCurrencies = [...currencySet].sort();
  if (relevantCurrencies.length > 1) {
    const dbFxRes = await tx.client.query<{
      source: string;
      instrument: string;
      currency: string;
      effective_day: Date | string;
      basis: string;
      value_n: string;
      value_d: string;
      quoted_at: Date | string;
    }>(
      `SELECT source, instrument, currency, effective_day, basis,
              value_n::text AS value_n, value_d::text AS value_d,
              quoted_at
       FROM public.market_quotes
       WHERE interval = '1day'
         AND is_current = true
         AND effective_day <= $1::date
         AND basis IN ('fixing', 'raw', 'midpoint')
         AND (
           (
             instrument LIKE '%/%'
             AND SPLIT_PART(instrument, '/', 1) = ANY($2::text[])
             AND SPLIT_PART(instrument, '/', 2) = ANY($2::text[])
           )
           OR (
             instrument = ANY($2::text[])
             AND UPPER(currency) = ANY($2::text[])
             AND instrument <> UPPER(currency)
           )
         )`,
      [toDay, relevantCurrencies],
    );
    for (const r of dbFxRes.rows) {
      if (!isRedistributableMarketSource(r.source)) continue;
      const effectiveDay = formatDayStr(r.effective_day);
      const [fromRaw, toRaw] = r.instrument.includes("/")
        ? r.instrument.split("/")
        : [r.instrument, r.currency];
      if (!fromRaw || !toRaw || fromRaw === toRaw) continue;
      const fromCcy = normalizeCurrency(fromRaw);
      const toCcy = normalizeCurrency(toRaw);
      const vn = BigInt(r.value_n);
      const vd = BigInt(r.value_d);
      if (vn <= 0n || vd <= 0n) continue;
      if (
        r.source === "nbp:table_a" &&
        r.basis === "fixing" &&
        toCcy === "PLN" &&
        fromCcy !== "PLN"
      ) {
        publicOkiTaxFxQuotes.push({
          from: fromCcy,
          to: "PLN",
          effectiveDay,
          value: assertValidRatio({ n: vn, d: vd }),
          source: r.source,
          basis: r.basis as QuoteBasis,
          at: formatInstantStr(r.quoted_at),
        });
      }
      if (fromCcy === baseCurrency && toCcy !== baseCurrency) {
        publicFxQuotes.push({
          from: toCcy,
          to: baseCurrency,
          effectiveDay,
          value: assertValidRatio({ n: vd, d: vn }),
          source: r.source,
          basis: r.basis as QuoteBasis,
          at: formatInstantStr(r.quoted_at),
        });
      } else {
        publicFxQuotes.push({
          from: fromCcy,
          to: toCcy,
          effectiveDay,
          value: assertValidRatio({ n: vn, d: vd }),
          source: r.source,
          basis: r.basis as QuoteBasis,
          at: formatInstantStr(r.quoted_at),
        });
      }
    }
  }

  let totalDaysWritten = 0;

  for (const [vis, targetScope] of targetScopesByVisibility.entries()) {
    const filterVis = (tableName: string) =>
      (parsed.rowsByTable.get(tableName) ?? []).filter(
        (r) => r.visibility === vis,
      );

    const scopeAccounts: WealthAccountInput[] = filterVis("accounts").map(
      (a) => ({
        id: getRemappedId(idMapByTable, "accounts", String(a.id)) ?? String(a.id),
        currency: normalizeCurrency(String(a.currency)),
        openingBalanceMinor: BigInt(String(a.opening_balance_minor ?? "0")),
        openingBalanceOn: assertIsoDay(String(a.opening_balance_on)),
        openingState:
          a.opening_state === "unknown"
            ? ("unknown" as const)
            : ("known" as const),
      }),
    );

    const scopeTransactions: WealthTransactionInput[] = filterVis(
      "transactions",
    )
      .filter(
        (t) =>
          (t.status === undefined || t.status === "posted") &&
          t.voided_at == null,
      )
      .map((t) => ({
        id:
          getRemappedId(idMapByTable, "transactions", String(t.id)) ??
          String(t.id),
        accountId:
          getRemappedId(idMapByTable, "accounts", String(t.account_id)) ??
          String(t.account_id),
        bookedOn: assertIsoDay(String(t.booked_on)),
        amountMinor: BigInt(String(t.amount_minor)),
      }));

    const scopePortfolioIds = new Set(
      filterVis("portfolios").map((p) => String(p.id)),
    );
    const scopeTrades: WealthBrokerTradeInput[] = filterVis("trades")
      .filter(
        (t) =>
          t.status === "active" &&
          scopePortfolioIds.has(String(t.portfolio_id)) &&
          t.instrument_id != null,
      )
      .map((t) => ({
        id: getRemappedId(idMapByTable, "trades", String(t.id)) ?? String(t.id),
        portfolioId:
          getRemappedId(idMapByTable, "portfolios", String(t.portfolio_id)) ??
          String(t.portfolio_id),
        instrumentId:
          instrumentIdMap.get(String(t.instrument_id).toLowerCase()) ??
          String(t.instrument_id),
        kind: String(t.kind) as "buy" | "sell" | "split",
        occurredAt: formatInstantStr(String(t.occurred_at)),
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
      }));

    const allObs = filterVis("crypto_balance_observations");
    const scopeWallets: WealthObservedWalletInput[] = filterVis(
      "crypto_addresses",
    ).map((w) => ({
      id:
        getRemappedId(idMapByTable, "crypto_addresses", String(w.id)) ??
        String(w.id),
      chain: String(w.chain),
      coingeckoId: String(w.coingecko_id),
      observations: allObs
        .filter((o) => o.address_id === w.id)
        .map((o) => ({
          observedAt: formatInstantStr(String(o.observed_at)),
          quantity: {
            atoms: BigInt(String(o.atoms)),
            scale: Number(o.scale),
          },
        })),
    }));

    const scopeManualCrypto: WealthManualCryptoInput[] = filterVis(
      "crypto_manual_positions",
    ).map((m) => ({
      id:
        getRemappedId(idMapByTable, "crypto_manual_positions", String(m.id)) ??
        String(m.id),
      chain: String(m.chain),
      coingeckoId: String(m.coingecko_id),
      tradeKind: String(m.trade_kind) as WealthManualCryptoInput["tradeKind"],
      quantity: {
        atoms: BigInt(String(m.atoms)),
        scale: Number(m.scale),
      },
      acquiredOn: assertIsoDay(String(m.tax_day)),
      acquiredAt: formatInstantStr(String(m.acquired_at)),
    }));

    const scopeMetals: WealthMetalLotInput[] = filterVis("metal_lots").map(
      (m) => ({
        id:
          getRemappedId(idMapByTable, "metal_lots", String(m.id)) ??
          String(m.id),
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
      }),
    );

    const allAppraisals = filterVis("appraisals");
    const scopeProperties: WealthPropertyInput[] = filterVis("properties").map(
      (p) => ({
        id:
          getRemappedId(idMapByTable, "properties", String(p.id)) ??
          String(p.id),
        currency: normalizeCurrency(String(p.currency)),
        acquiredOn: assertIsoDay(String(p.acquired_on)),
        acquisitionCostMinor: BigInt(String(p.acquisition_cost_minor)),
        disposedOn: p.disposed_on ? assertIsoDay(String(p.disposed_on)) : null,
        appraisals: allAppraisals
          .filter((a) => a.property_id === p.id)
          .map((a) => ({
            id:
              getRemappedId(idMapByTable, "appraisals", String(a.id)) ??
              String(a.id),
            valuedOn: assertIsoDay(String(a.valued_on)),
            valueMinor: BigInt(String(a.value_minor)),
            currency: normalizeCurrency(String(a.currency)),
            createdAt: formatInstantStr(String(a.created_at)),
          })),
      }),
    );

    const allInstallments = filterVis("installments");
    const scopeLoans: WealthLoanInput[] = filterVis("loans").map((l) => ({
      id: getRemappedId(idMapByTable, "loans", String(l.id)) ?? String(l.id),
      currency: normalizeCurrency(String(l.currency)),
      principalMinor: BigInt(String(l.principal_minor)),
      startedOn: assertIsoDay(String(l.started_on)),
      installments: allInstallments
        .filter((inst) => inst.loan_id === l.id)
        .map((inst) => ({
          id:
            getRemappedId(idMapByTable, "installments", String(inst.id)) ??
            String(inst.id),
          paidOn: assertIsoDay(String(inst.paid_on)),
          ...(inst.opening_balance_minor != null
            ? {
                openingBalanceMinor: BigInt(String(inst.opening_balance_minor)),
              }
            : {}),
          outstandingMinor: BigInt(String(inst.outstanding_minor)),
          createdAt: formatInstantStr(String(inst.created_at)),
        })),
    }));

    const scopeBonds: ScopeLedgerSnapshot["bondPositions"] = filterVis(
      "bond_positions",
    ).map((b) => ({
      id:
        getRemappedId(idMapByTable, "bond_positions", String(b.id)) ??
        String(b.id),
      portfolioId: b.portfolio_id
        ? (getRemappedId(idMapByTable, "portfolios", String(b.portfolio_id)) ??
          String(b.portfolio_id))
        : null,
      series: String(b.series),
      units: Number(b.units),
      boughtOn: assertIsoDay(String(b.bought_on)),
      redeemedOn: b.redeemed_on ? assertIsoDay(String(b.redeemed_on)) : null,
      earlyRedeemed: Boolean(b.early_redeemed),
    }));

    const allVisPersonalSettlements = filterVis("personal_settlements");
    const allVisClaimValuations = filterVis("claim_valuations");
    const scopePersonalClaims: WealthPersonalClaimInput[] = filterVis(
      "personal_loans",
    ).map((pl) => {
      const oldClaimId = String(pl.id);
      const newClaimId =
        getRemappedId(idMapByTable, "personal_loans", oldClaimId) ?? oldClaimId;
      const settlements: Array<{
        readonly id: Id;
        readonly settledOn: Day;
        readonly settledClaimMinor: bigint;
      }> = [];
      for (const s of allVisPersonalSettlements) {
        const day = assertIsoDay(String(s.settled_on));
        const newSettId =
          getRemappedId(idMapByTable, "personal_settlements", String(s.id)) ??
          String(s.id);
        if (String(s.claim_id) === oldClaimId) {
          settlements.push({
            id: newSettId,
            settledOn: day,
            settledClaimMinor: BigInt(String(s.settled_claim_minor)),
          });
        } else if (
          s.counter_claim_id != null &&
          String(s.counter_claim_id) === oldClaimId
        ) {
          settlements.push({
            id: newSettId,
            settledOn: day,
            settledClaimMinor: BigInt(String(s.amount_minor)),
          });
        }
      }
      const valuations = allVisClaimValuations
        .filter((v) => String(v.claim_id) === oldClaimId)
        .map((v) => ({
          id:
            getRemappedId(idMapByTable, "claim_valuations", String(v.id)) ??
            String(v.id),
          asOf: assertIsoDay(String(v.as_of)),
          recoverableMinor: BigInt(String(v.recoverable_minor)),
        }));
      return {
        id: newClaimId,
        kind: String(pl.kind) as PersonalLoanKind,
        currency: normalizeCurrency(String(pl.currency)),
        principalMinor: BigInt(String(pl.principal_minor)),
        occurredOn: assertIsoDay(String(pl.occurred_on)),
        dueOn: pl.due_on ? assertIsoDay(String(pl.due_on)) : null,
        settlements,
        valuations,
      };
    });

    const scopeRentalDeposits: WealthRentalDepositInput[] = filterVis(
      "rental_deposits",
    ).map((d) => ({
      id:
        getRemappedId(idMapByTable, "rental_deposits", String(d.id)) ??
        String(d.id),
      assetId:
        getRemappedId(idMapByTable, "properties", String(d.asset_id)) ??
        String(d.asset_id),
      day: assertIsoDay(String(d.day)),
      kind: String(d.kind) as "received" | "refunded" | "forfeited",
      minor: BigInt(String(d.minor)),
      currency: normalizeCurrency(String(d.currency)),
    }));

    const hasScopeAssets =
      scopeAccounts.length > 0 ||
      scopeTransactions.length > 0 ||
      scopeTrades.length > 0 ||
      scopeWallets.length > 0 ||
      scopeManualCrypto.length > 0 ||
      scopeMetals.length > 0 ||
      scopeProperties.length > 0 ||
      scopeLoans.length > 0 ||
      scopeBonds.length > 0 ||
      scopePersonalClaims.length > 0 ||
      scopeRentalDeposits.length > 0 ||
      filterVis("oki_accounts").length > 0;

    if (!hasScopeAssets) continue;

    // Scope-isolated FX quotes: public FX quotes + ONLY this scope's own fx_snapshots
    const scopeFxQuotes: WealthFxQuoteInput[] = [...publicFxQuotes];
    const scopeOkiTaxFxQuotes: WealthFxQuoteInput[] = [...publicOkiTaxFxQuotes];
    for (const snap of filterVis("fx_snapshots")) {
      if (typeof snap.effective_day !== "string") continue;
      const effectiveDay = assertIsoDay(snap.effective_day);
      if (effectiveDay > toDay) continue;
      const fromCcy = normalizeCurrency(String(snap.from_currency));
      const toCcy = normalizeCurrency(String(snap.to_currency));
      const rn = BigInt(String(snap.rate_n));
      const rd = BigInt(String(snap.rate_d));
      if (rn <= 0n || rd <= 0n || fromCcy === toCcy) continue;
      const basis = String(snap.basis ?? "fixing") as QuoteBasis;
      const source = String(snap.source ?? "fx_snapshot");
      const at =
        typeof snap.quoted_at === "string"
          ? formatInstantStr(snap.quoted_at)
          : `${effectiveDay}T12:00:00.000Z`;
      if (
        source === "nbp:table_a" &&
        basis === "fixing" &&
        toCcy === "PLN" &&
        fromCcy !== "PLN"
      ) {
        scopeOkiTaxFxQuotes.push({
          from: fromCcy,
          to: "PLN",
          effectiveDay,
          value: assertValidRatio({ n: rn, d: rd }),
          source,
          basis,
          at,
        });
      }
      if (fromCcy === baseCurrency && toCcy !== baseCurrency) {
        scopeFxQuotes.push({
          from: toCcy,
          to: baseCurrency,
          effectiveDay,
          value: assertValidRatio({ n: rd, d: rn }),
          source,
          basis,
          at,
        });
      } else {
        scopeFxQuotes.push({
          from: fromCcy,
          to: toCcy,
          effectiveDay,
          value: assertValidRatio({ n: rn, d: rd }),
          source,
          basis,
          at,
        });
      }
    }

    const snapshotForClosedDays: ScopeLedgerSnapshot = {
      membershipEpoch,
      workspaceCurrency: baseCurrency,
      workspaceCountry,
      workspaceTimeZone,
      baseCurrency,
      sourceRevision: "restore.v1",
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

    const closedDaysByInstrument = buildClosedDaysByInstrument(
      snapshotForClosedDays,
      fromDay,
      toDay,
    );
    const bondsByDay = buildBondsByDaySeries({
      from: fromDay,
      to: toDay,
      baseCurrency,
      workspaceCountry,
      bondPositions: scopeBonds,
      macroObservations,
      fxQuotes: scopeFxQuotes,
    });

    // Scope-isolated market quotes: public quotes + ONLY this scope's own BYOK quotes
    const scopeMarketQuotes: WealthMarketQuoteInput[] = [...publicMarketQuotes];
    const seenQuoteKeys = new Set(
      publicMarketQuotes.map((q) => buildMarketQuoteDedupKey(q)),
    );
    for (const bq of filterVis("byok_market_quotes")) {
      const source = String(bq.source ?? "");
      if (
        !isRedistributableMarketSource(source) ||
        bq.is_current === false ||
        bq.interval !== "1day" ||
        typeof bq.effective_day !== "string"
      ) {
        continue;
      }
      const effectiveDay = assertIsoDay(bq.effective_day);
      if (effectiveDay > toDay) continue;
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
      const quoteRevision = Number(bq.quote_revision ?? 1);
      const value = assertValidRatio({
        n: BigInt(String(bq.value_n)),
        d: BigInt(String(bq.value_d)),
      });
      const quotedAt = formatInstantStr(String(bq.quoted_at));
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
        revision: quoteRevision,
        source,
      };
      const key = buildMarketQuoteDedupKey(candidate);
      if (seenQuoteKeys.has(key)) continue;
      seenQuoteKeys.add(key);
      scopeMarketQuotes.push(candidate);
    }

    const sourceScopeIdForVis = parsed.sourceScopeIdByVisibility.get(vis);
    for (const q of byokPermittedQuotes) {
      const belongsToScope =
        q.scopeId !== undefined
          ? sourceScopeIdForVis !== undefined &&
            q.scopeId.toLowerCase() === sourceScopeIdForVis &&
            (q.visibility === undefined || q.visibility === vis)
          : q.visibility !== undefined
            ? q.visibility === vis
            : !hasByokQuotesTable &&
              parsed.sourceScopeIdByVisibility.size <= 1 &&
              ((parsed.manifest.view === "mine" && vis === "private") ||
                (parsed.manifest.view === "ours" && vis === "shared"));
      if (!belongsToScope) continue;
      const effectiveDay = assertIsoDay(q.effectiveDay);
      if (
        q.interval !== "1day" ||
        effectiveDay > toDay ||
        (q.basis !== "raw" &&
          !(
            q.basis === "fixing" &&
            (q.instrument.startsWith("goldPL:") || q.source === "nbp:gold")
          ))
      ) {
        continue;
      }
      const currency = normalizeCurrency(q.currency);
      const value = assertValidRatio({ n: BigInt(q.valueN), d: BigInt(q.valueD) });
      const quotedAt = formatInstantStr(q.quotedAt);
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
      if (seenQuoteKeys.has(key)) continue;
      seenQuoteKeys.add(key);
      scopeMarketQuotes.push(candidate);
    }

    const reconstructed: readonly DailyWealthPoint[] = reconstructDailyNetWorth({
      from: fromDay,
      to: toDay,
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

    if (reconstructed.length === 0) continue;

    const allMissingGaps = reconstructed.flatMap((pt) =>
      pt.missing.map((g) => ({
        kind: g.kind,
        day: g.day,
        instrument: g.instrument,
        currency: g.currency,
        reason: g.reason,
        lastKnownDay: g.lastKnownDay,
      })),
    );
    const liveSnapshot = await loadScopeLedgerSnapshot(
      tx,
      targetScope,
      baseCurrency,
      fromDay,
      toDay,
    );
    const restoredSourceRevision = liveSnapshot.sourceRevision;
    const runId = crypto.randomUUID();
    const publishedAt = new Date().toISOString();

    await tx.client.query(
      `INSERT INTO public.valuation_runs (
         id, workspace_id, scope_id, owner_user_id, visibility,
         generation, state, base_currency, from_day, to_day,
         earliest_dirty_day, source_revision, membership_epoch,
         missing_count, missing_summary, is_active, published_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
         1, 'published', $6::text, $7::date, $8::date,
         NULL, $9::text, $10::bigint,
         $11::integer, $12::jsonb, true, $13::timestamptz
       )`,
      [
        runId,
        targetScope.workspace_id,
        targetScope.scope_id,
        targetScope.owner_user_id,
        targetScope.visibility,
        baseCurrency,
        fromDay,
        toDay,
        restoredSourceRevision,
        membershipEpoch.toString(10),
        allMissingGaps.length,
        JSON.stringify(allMissingGaps.slice(0, 250)),
        publishedAt,
      ],
    );

    // Batch-insert wealth_days (chunks of 200 days)
    for (let i = 0; i < reconstructed.length; i += 200) {
      const chunk = reconstructed.slice(i, i + 200);
      const valuesSql: string[] = [];
      const bindParams: unknown[] = [];
      let pIdx = 1;
      for (const pt of chunk) {
        valuesSql.push(
          `($${pIdx++}::uuid, $${pIdx++}::uuid, $${pIdx++}::uuid, $${pIdx++}::uuid, $${pIdx++}::text, $${pIdx++}::uuid, 1, $${pIdx++}::date, $${pIdx++}::text, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::bigint, $${pIdx++}::boolean, $${pIdx++}::jsonb, $${pIdx++}::text)`,
        );
        bindParams.push(
          crypto.randomUUID(),
          targetScope.workspace_id,
          targetScope.scope_id,
          targetScope.owner_user_id,
          targetScope.visibility,
          runId,
          pt.day,
          pt.baseCurrency,
          pt.cash.toString(10),
          pt.broker.toString(10),
          pt.wallet !== null ? pt.wallet.toString(10) : null,
          pt.manualCrypto.toString(10),
          pt.metals.toString(10),
          pt.property.toString(10),
          pt.bonds.toString(10),
          (pt.receivables ?? 0n).toString(10),
          pt.loans.toString(10),
          (pt.payables ?? 0n).toString(10),
          pt.assets.toString(10),
          pt.liabilities.toString(10),
          pt.total.toString(10),
          pt.isComplete,
          JSON.stringify(
            pt.missing.map((g) => ({
              kind: g.kind,
              day: g.day,
              instrument: g.instrument,
              currency: g.currency,
              reason: g.reason,
              lastKnownDay: g.lastKnownDay,
            })),
          ),
          restoredSourceRevision,
        );
      }
      await tx.client.query(
        `INSERT INTO public.wealth_days (
           id, workspace_id, scope_id, owner_user_id, visibility,
           run_id, generation, day, base_currency,
           cash_minor, broker_minor, wallet_minor, manual_crypto_minor,
           metals_minor, property_minor, bonds_minor, receivables_minor,
           loans_minor, payables_minor,
           assets_minor, liabilities_minor, total_minor,
           is_complete, missing, source_revision
         )
         VALUES ${valuesSql.join(",")}`,
        bindParams,
      );
      totalDaysWritten += chunk.length;
    }

    const restoredOki = liveSnapshot.oki;
    if (restoredOki.accounts.length > 0) {
      const okiRecalc = computeOkiDailyValuationForScope({
        from: fromDay,
        to: toDay,
        oki: restoredOki,
        cashAccounts: scopeAccounts,
        transactions: scopeTransactions,
        instruments,
        brokerTrades: scopeTrades,
        bondPositions: scopeBonds,
        macroObservations,
        quotes: scopeMarketQuotes,
        extraTaxFxQuotes: scopeOkiTaxFxQuotes,
      });
      if (okiRecalc.components.length > 0) {
        await stageOkiDayComponents(tx, runId, okiRecalc.components);
      }
      if (okiRecalc.days.length > 0) {
        await stageOkiDays(tx, runId, okiRecalc.days);
      }
    }
  }

  return totalDaysWritten;
}

interface RestoredReconciliationMaps {
  readonly txFingerprintByOldId: Map<string, string>;
  readonly bcSourceRefByOldId: Map<string, string>;
  readonly bcRowRefByOldId: Map<string, string | null>;
  readonly bcBankRowPayloadByOldId: Map<string, Record<string, unknown> | null>;
  readonly effectBeforeFpByOldId: Map<string, string | null>;
  readonly inboxEventDigestByOldId: Map<string, string>;
}

/**
 * Recomputes account-scoped reconciliation fingerprints (`transactions.fingerprint`,
 * `booking_confirmations.source_ref`, `booking_confirmations.row_ref`,
 * `booking_confirmations.bank_row_payload.fingerprint`, `import_effects.before_fingerprint`)
 * using each restored account's NEW remapped UUID so anonymous CSV & PSD2 replays after
 * restore stay idempotent (`duplicate`) even when user transaction payee differed from bank payee.
 */
async function buildRestoredReconciliationMaps(
  parsed: ParsedArchive,
  approved: { readonly allowPrivate: boolean; readonly allowShared: boolean },
  idMapByTable: TableScopedIdMap,
): Promise<RestoredReconciliationMaps> {
  const txFingerprintByOldId = new Map<string, string>();
  const bcSourceRefByOldId = new Map<string, string>();
  const bcRowRefByOldId = new Map<string, string | null>();
  const bcBankRowPayloadByOldId = new Map<
    string,
    Record<string, unknown> | null
  >();
  const effectBeforeFpByOldId = new Map<string, string | null>();
  const inboxEventDigestByOldId = new Map<string, string>();

  const approvedRows = (tableName: string): Array<Record<string, unknown>> =>
    (parsed.rowsByTable.get(tableName) ?? []).filter((r) =>
      isApprovedVisibility(r.visibility, approved),
    );

  const txByOldId = new Map<string, Record<string, unknown>>();
  for (const txRow of approvedRows("transactions")) {
    txByOldId.set(String(txRow.id).toLowerCase(), txRow);
  }

  const aliasNameByOldId = new Map<string, string>();
  for (const aliasRow of approvedRows("inbox_aliases")) {
    aliasNameByOldId.set(
      String(aliasRow.id).toLowerCase(),
      String(aliasRow.alias),
    );
  }

  const oldFpToNewFpByAccount = new Map<string, string>();
  const confirmedAnonFpByOldTxId = new Map<string, string>();
  const ownBcFpRemap = new Map<
    string,
    {
      readonly oldFp: string;
      readonly newFp: string;
      readonly isAnonymous: boolean;
    }
  >();

  const getPayloadSourceId = (payload: Record<string, unknown>): string | null =>
    typeof payload.sourceId === "string" && payload.sourceId.trim().length > 0
      ? payload.sourceId.trim()
      : null;

  // Sort earliest confirmation first so the original bank-row payload captured at
  // import/sync/bank-match time always anchors remapped anonymous fingerprints.
  const approvedBcs = [...approvedRows("booking_confirmations")].sort((a, b) => {
    const ca = String(a.confirmed_at ?? "");
    const cb = String(b.confirmed_at ?? "");
    if (ca !== cb) return ca < cb ? -1 : 1;
    const ia = String(a.id ?? "").toLowerCase();
    const ib = String(b.id ?? "").toLowerCase();
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  });

  // Pass A: Recompute fingerprints from preserved bank_row_payload on booking_confirmations
  // (captures exact original bank payee/title even when user edited/renamed the tx)
  for (const bc of approvedBcs) {
    const oldBcId = String(bc.id).toLowerCase();
    const rawPayload = bc.bank_row_payload;
    if (
      rawPayload === null ||
      rawPayload === undefined ||
      typeof rawPayload !== "object" ||
      Array.isArray(rawPayload)
    ) {
      continue;
    }
    const payload = rawPayload as Record<string, unknown>;
    const payloadSourceId = getPayloadSourceId(payload);
    const isAnonymous = payloadSourceId === null;
    const oldAccRaw =
      bc.account_id ??
      (bc.transaction_id !== null && bc.transaction_id !== undefined
        ? txByOldId.get(String(bc.transaction_id).toLowerCase())?.account_id
        : null);
    if (typeof oldAccRaw !== "string" || !isUuid(oldAccRaw)) {
      continue;
    }
    const oldAccId = oldAccRaw.toLowerCase();
    const newAccId = getRemappedId(idMapByTable, "accounts", oldAccId);
    if (!newAccId) {
      continue;
    }

    const currency = normalizeCurrency(String(payload.currency));
    const amountMinor = assertPgBigInt(
      BigInt(String(payload.amountMinor)),
      "bank_row_payload.amountMinor",
    );
    const payee = String(payload.payee ?? "");
    const title = String(payload.title ?? "");

    const oldComputedFp = await computeTransactionFingerprint({
      accountId: oldAccId,
      currency,
      amountMinor,
      payee,
      title,
    });
    const newComputedFp = await computeTransactionFingerprint({
      accountId: newAccId,
      currency,
      amountMinor,
      payee,
      title,
    });

    if (!oldFpToNewFpByAccount.has(`${oldAccId}|${oldComputedFp}`)) {
      oldFpToNewFpByAccount.set(`${oldAccId}|${oldComputedFp}`, newComputedFp);
    }
    if (
      isAnonymous &&
      typeof payload.fingerprint === "string" &&
      SHA256_HEX_RE.test(payload.fingerprint) &&
      !oldFpToNewFpByAccount.has(
        `${oldAccId}|${payload.fingerprint.toLowerCase()}`,
      )
    ) {
      oldFpToNewFpByAccount.set(
        `${oldAccId}|${payload.fingerprint.toLowerCase()}`,
        newComputedFp,
      );
    }
    ownBcFpRemap.set(oldBcId, {
      oldFp: oldComputedFp,
      newFp: newComputedFp,
      isAnonymous,
    });
    bcBankRowPayloadByOldId.set(oldBcId, {
      ...payload,
      fingerprint: newComputedFp,
    });

    if (
      isAnonymous &&
      String(bc.state ?? "confirmed") === "confirmed" &&
      bc.transaction_id !== null &&
      bc.transaction_id !== undefined
    ) {
      const oldTxId = String(bc.transaction_id).toLowerCase();
      if (!confirmedAnonFpByOldTxId.has(oldTxId)) {
        confirmedAnonFpByOldTxId.set(oldTxId, newComputedFp);
      }
    }
  }

  // Pass B: Recompute transactions.fingerprint using NEW remapped account_id.
  // For anonymous transactions (source_id IS NULL), prefer any preserved original
  // anonymous bank_row_payload on confirmed booking_confirmations so user renames
  // before export NEVER break post-restore CSV/PSD2 deduplication.
  for (const [oldTxId, txRow] of txByOldId.entries()) {
    const oldAccId = String(txRow.account_id).toLowerCase();
    const newAccId = getRemappedId(idMapByTable, "accounts", oldAccId);
    if (!newAccId) continue;

    const currency = normalizeCurrency(String(txRow.currency));
    const amountMinor = assertPgBigInt(
      BigInt(String(txRow.amount_minor)),
      "transactions.amount_minor",
    );
    const payee = String(txRow.payee ?? "");
    const title = String(txRow.title ?? "");

    const oldSelfFp = await computeTransactionFingerprint({
      accountId: oldAccId,
      currency,
      amountMinor,
      payee,
      title,
    });
    const newSelfFp = await computeTransactionFingerprint({
      accountId: newAccId,
      currency,
      amountMinor,
      payee,
      title,
    });
    if (!oldFpToNewFpByAccount.has(`${oldAccId}|${oldSelfFp}`)) {
      oldFpToNewFpByAccount.set(`${oldAccId}|${oldSelfFp}`, newSelfFp);
    }

    const txSourceId =
      typeof txRow.source_id === "string" && txRow.source_id.trim().length > 0
        ? txRow.source_id.trim()
        : null;
    const confirmedAnonFp =
      txSourceId === null ? confirmedAnonFpByOldTxId.get(oldTxId) : undefined;

    if (confirmedAnonFp !== undefined) {
      txFingerprintByOldId.set(oldTxId, confirmedAnonFp);
      if (
        typeof txRow.fingerprint === "string" &&
        SHA256_HEX_RE.test(txRow.fingerprint) &&
        !oldFpToNewFpByAccount.has(
          `${oldAccId}|${txRow.fingerprint.toLowerCase()}`,
        )
      ) {
        oldFpToNewFpByAccount.set(
          `${oldAccId}|${txRow.fingerprint.toLowerCase()}`,
          confirmedAnonFp,
        );
      }
    } else if (
      typeof txRow.fingerprint === "string" &&
      SHA256_HEX_RE.test(txRow.fingerprint)
    ) {
      const oldStored = txRow.fingerprint.toLowerCase();
      const remapped =
        oldFpToNewFpByAccount.get(`${oldAccId}|${oldStored}`) ?? newSelfFp;
      txFingerprintByOldId.set(oldTxId, remapped);
    }
  }

  // Pass C: Remap ONLY genuinely fingerprint-derived booking_confirmations.source_ref / row_ref.
  // NEVER blindly rewrite bare 64-hex strings: legitimate named bank sourceIds can be 64 lowercase
  // hex chars and MUST be preserved verbatim!
  const fpRowRefRe = /^fp:([0-9a-f]{64})(:.*)$/i;
  const pgFpRowRefRe = /^(pg:[0-9a-f]{64}:fp:)([0-9a-f]{64})(:.*)?$/i;
  for (const bc of approvedBcs) {
    const oldBcId = String(bc.id).toLowerCase();
    const oldTxId =
      bc.transaction_id !== null && bc.transaction_id !== undefined
        ? String(bc.transaction_id).toLowerCase()
        : null;
    const linkedTx = oldTxId !== null ? txByOldId.get(oldTxId) : undefined;
    const oldAccRaw = bc.account_id ?? linkedTx?.account_id ?? null;
    const oldAccId =
      typeof oldAccRaw === "string" ? oldAccRaw.toLowerCase() : null;
    const ownFp = ownBcFpRemap.get(oldBcId);

    const rawPayload = bc.bank_row_payload;
    const hasPayloadObj =
      rawPayload !== null &&
      rawPayload !== undefined &&
      typeof rawPayload === "object" &&
      !Array.isArray(rawPayload);
    const payloadSourceId = hasPayloadObj
      ? getPayloadSourceId(rawPayload as Record<string, unknown>)
      : null;
    const linkedTxSourceId =
      linkedTx &&
      typeof linkedTx.source_id === "string" &&
      linkedTx.source_id.trim().length > 0
        ? linkedTx.source_id.trim()
        : null;
    const linkedTxOldFp =
      linkedTx &&
      typeof linkedTx.fingerprint === "string" &&
      SHA256_HEX_RE.test(linkedTx.fingerprint)
        ? linkedTx.fingerprint.toLowerCase()
        : null;

    const isExplicitlyAnonymousPayload =
      hasPayloadObj && payloadSourceId === null;
    const isLegacyAnonymousTxRef =
      !hasPayloadObj &&
      linkedTx !== undefined &&
      linkedTxSourceId === null &&
      linkedTxOldFp !== null;

    const resolveNewHex = (oldHexLower: string): string | null => {
      if (ownFp && ownFp.isAnonymous && oldHexLower === ownFp.oldFp) {
        return ownFp.newFp;
      }
      if (oldAccId !== null) {
        const hit = oldFpToNewFpByAccount.get(`${oldAccId}|${oldHexLower}`);
        if (hit) return hit;
      }
      if (ownFp && ownFp.isAnonymous) {
        return ownFp.newFp;
      }
      if (oldTxId !== null && linkedTxSourceId === null) {
        const txHit = txFingerprintByOldId.get(oldTxId);
        if (txHit) return txHit;
      }
      return null;
    };

    const remapRefString = (raw: string): string => {
      // Named bank sourceId (from payload or matching linked tx.source_id) MUST NEVER be rewritten.
      if (
        payloadSourceId !== null ||
        (linkedTxSourceId !== null && raw === linkedTxSourceId)
      ) {
        return raw;
      }
      const fpMatch = fpRowRefRe.exec(raw);
      if (fpMatch) {
        const nextHex = resolveNewHex(fpMatch[1]!.toLowerCase());
        if (nextHex) {
          return `fp:${nextHex}${fpMatch[2]!}`;
        }
        return raw;
      }
      const pgFpMatch = pgFpRowRefRe.exec(raw);
      if (pgFpMatch) {
        const nextHex = resolveNewHex(pgFpMatch[2]!.toLowerCase());
        if (nextHex) {
          return `${pgFpMatch[1]!}${nextHex}${pgFpMatch[3] ?? ""}`;
        }
        return raw;
      }
      if (SHA256_HEX_RE.test(raw)) {
        const rawLower = raw.toLowerCase();
        if (
          isExplicitlyAnonymousPayload ||
          (isLegacyAnonymousTxRef && rawLower === linkedTxOldFp)
        ) {
          return resolveNewHex(rawLower) ?? raw;
        }
      }
      return raw;
    };

    bcSourceRefByOldId.set(oldBcId, remapRefString(String(bc.source_ref)));
    if (bc.row_ref !== null && bc.row_ref !== undefined) {
      bcRowRefByOldId.set(oldBcId, remapRefString(String(bc.row_ref)));
    } else {
      bcRowRefByOldId.set(oldBcId, null);
    }
  }

  // Pass D: Remap import_effects.before_fingerprint when it holds a 64-hex fingerprint
  for (const eff of approvedRows("import_effects")) {
    const oldEffId = String(eff.id).toLowerCase();
    if (
      typeof eff.before_fingerprint !== "string" ||
      !SHA256_HEX_RE.test(eff.before_fingerprint)
    ) {
      continue;
    }
    const oldTxId =
      eff.transaction_id !== null && eff.transaction_id !== undefined
        ? String(eff.transaction_id).toLowerCase()
        : null;
    const linkedTx = oldTxId !== null ? txByOldId.get(oldTxId) : undefined;
    const oldAccId =
      linkedTx && typeof linkedTx.account_id === "string"
        ? linkedTx.account_id.toLowerCase()
        : null;
    if (oldAccId !== null) {
      const hit = oldFpToNewFpByAccount.get(
        `${oldAccId}|${eff.before_fingerprint.toLowerCase()}`,
      );
      if (hit) {
        effectBeforeFpByOldId.set(oldEffId, hit);
      }
    }
  }

  // Pass E: Preserve or deterministically compute inbox_events.ingestion_digest for legacy archives
  for (const ie of approvedRows("inbox_events")) {
    const oldIeId = String(ie.id).toLowerCase();
    if (
      typeof ie.ingestion_digest === "string" &&
      SHA256_HEX_RE.test(ie.ingestion_digest)
    ) {
      inboxEventDigestByOldId.set(oldIeId, ie.ingestion_digest);
    } else {
      const aliasName =
        aliasNameByOldId.get(String(ie.alias_id).toLowerCase()) ?? "";
      const computed = computeInboxIngestionDigest({
        source: String(ie.source),
        externalEventId: String(ie.external_event_id),
        accountAlias: aliasName,
        amountMinor: BigInt(String(ie.amount_minor)).toString(10),
        currency: String(ie.currency),
        occurredAt: new Date(String(ie.occurred_at)).toISOString(),
        merchant: String(ie.merchant),
      });
      inboxEventDigestByOldId.set(oldIeId, computed);
    }
  }

  return {
    txFingerprintByOldId,
    bcSourceRefByOldId,
    bcRowRefByOldId,
    bcBankRowPayloadByOldId,
    effectBeforeFpByOldId,
    inboxEventDigestByOldId,
  };
}

async function translateRestoredImportEffectDigests(
  parsed: ParsedArchive,
  approved: { readonly allowPrivate: boolean; readonly allowShared: boolean },
  idMapByTable: TableScopedIdMap,
  reconcileMaps: RestoredReconciliationMaps,
): Promise<Map<string, string>> {
  const translated = new Map<string, string>();
  const approvedEffects = (parsed.rowsByTable.get("import_effects") ?? []).filter(
    (row) => isApprovedVisibility(row.visibility, approved),
  );
  if (approvedEffects.length === 0) {
    return translated;
  }

  const approvedRows = (tableName: string): Array<Record<string, unknown>> =>
    (parsed.rowsByTable.get(tableName) ?? []).filter((row) =>
      isApprovedVisibility(row.visibility, approved),
    );

  const scopeKey = (scopeId: string, id: string): string =>
    `${scopeId.toLowerCase()}|${id.toLowerCase()}`;

  const accountByScopeAndId = new Map<string, Record<string, unknown>>();
  for (const row of approvedRows("accounts")) {
    accountByScopeAndId.set(
      scopeKey(String(row.scope_id), String(row.id)),
      row,
    );
  }

  const txByScopeAndId = new Map<string, Record<string, unknown>>();
  for (const row of approvedRows("transactions")) {
    txByScopeAndId.set(scopeKey(String(row.scope_id), String(row.id)), row);
  }

  const pairByScopeAndId = new Map<string, Record<string, unknown>>();
  const activePairsByScopeAndTx = new Map<
    string,
    Array<Record<string, unknown>>
  >();
  for (const row of approvedRows("transfer_pairs")) {
    const sId = String(row.scope_id);
    pairByScopeAndId.set(scopeKey(sId, String(row.id)), row);
    const status = String(row.status);
    if (status === "proposed" || status === "confirmed") {
      const leftKey = scopeKey(sId, String(row.left_transaction_id));
      const leftList = activePairsByScopeAndTx.get(leftKey) ?? [];
      leftList.push(row);
      activePairsByScopeAndTx.set(leftKey, leftList);

      const rightKey = scopeKey(sId, String(row.right_transaction_id));
      const rightList = activePairsByScopeAndTx.get(rightKey) ?? [];
      rightList.push(row);
      activePairsByScopeAndTx.set(rightKey, rightList);
    }
  }

  const groupApprovedByTx = (
    tableName: string,
    txColumn: string,
  ): Map<string, Array<Record<string, unknown>>> => {
    const map = new Map<string, Array<Record<string, unknown>>>();
    for (const row of approvedRows(tableName)) {
      const txIdRaw = row[txColumn];
      if (txIdRaw === null || txIdRaw === undefined) continue;
      const key = scopeKey(String(row.scope_id), String(txIdRaw));
      const list = map.get(key) ?? [];
      list.push(row);
      map.set(key, list);
    }
    return map;
  };

  const splitsByScopeAndTx = groupApprovedByTx("splits", "transaction_id");
  const tagsByScopeAndTx = groupApprovedByTx("transaction_tags", "transaction_id");
  const docsByScopeAndTx = groupApprovedByTx(
    "document_transaction_links",
    "transaction_id",
  );
  const tradesByScopeAndTx = groupApprovedByTx("trades", "linked_transaction_id");
  const installmentsByScopeAndTx = groupApprovedByTx(
    "installments",
    "linked_transaction_id",
  );
  const originsByScopeAndTx = groupApprovedByTx(
    "category_origins",
    "transaction_id",
  );
  const confirmationsByScopeAndTx = groupApprovedByTx(
    "booking_confirmations",
    "transaction_id",
  );

  const remapRequired = (table: string, oldId: string): Id | null =>
    getRemappedId(idMapByTable, table, oldId.toLowerCase()) ?? null;

  const remapOptional = (
    table: string,
    oldId: unknown,
  ): { readonly ok: boolean; readonly id: Id | null } => {
    if (oldId === null || oldId === undefined) {
      return { ok: true, id: null };
    }
    const mapped = getRemappedId(idMapByTable, table, String(oldId).toLowerCase());
    return mapped ? { ok: true, id: mapped } : { ok: false, id: null };
  };

  for (const eff of approvedEffects) {
    const oldEffId = String(eff.id).toLowerCase();
    const oldScopeId = String(eff.scope_id).toLowerCase();
    const oldBatchId = String(eff.batch_id).toLowerCase();
    const kind = String(eff.kind);
    const storedDigest = String(eff.after_digest).toLowerCase();

    if (kind === "opening") {
      if (eff.account_id === null || eff.account_id === undefined) continue;
      const oldAccId = String(eff.account_id).toLowerCase();
      const acc = accountByScopeAndId.get(scopeKey(oldScopeId, oldAccId));
      if (!acc) continue;

      const openingState = String(acc.opening_state) as OpeningState;
      const openingMinor =
        openingState === "unknown"
          ? null
          : assertPgBigInt(
              BigInt(String(acc.opening_balance_minor)),
              "accounts.opening_balance_minor",
            );
      const openingOn = assertIsoDay(String(acc.opening_balance_on).slice(0, 10));
      const revision = assertPgBigInt(
        BigInt(String(acc.revision)),
        "accounts.revision",
      );

      const preDigest = await computeOpeningEffectDigest({
        accountId: oldAccId,
        openingState,
        openingMinor,
        openingOn,
        revision,
      });
      if (preDigest !== storedDigest) continue;

      const newAccId = remapRequired("accounts", oldAccId);
      if (!newAccId) continue;

      const postDigest = await computeOpeningEffectDigest({
        accountId: newAccId,
        openingState,
        openingMinor,
        openingOn,
        revision,
      });
      translated.set(oldEffId, postDigest);
      continue;
    }

    if (kind === "proposal") {
      if (eff.pair_id === null || eff.pair_id === undefined) continue;
      const oldPairId = String(eff.pair_id).toLowerCase();
      const pair = pairByScopeAndId.get(scopeKey(oldScopeId, oldPairId));
      if (!pair) continue;

      const oldLeft = String(pair.left_transaction_id).toLowerCase();
      const oldRight = String(pair.right_transaction_id).toLowerCase();
      const status = String(pair.status) as "proposed" | "confirmed" | "rejected";
      const feeMinor =
        pair.fee_minor !== null && pair.fee_minor !== undefined
          ? assertPgBigInt(BigInt(String(pair.fee_minor)), "transfer_pairs.fee_minor")
          : null;
      const revision = assertPgBigInt(
        BigInt(String(pair.revision)),
        "transfer_pairs.revision",
      );

      const preDigest = await computeProposalEffectDigest({
        id: oldPairId,
        leftTransactionId: oldLeft,
        rightTransactionId: oldRight,
        status,
        feeMinor,
        revision,
      });
      if (preDigest !== storedDigest) continue;

      const newPairId = remapRequired("transfer_pairs", oldPairId);
      const newLeft = remapRequired("transactions", oldLeft);
      const newRight = remapRequired("transactions", oldRight);
      if (!newPairId || !newLeft || !newRight) continue;

      const postDigest = await computeProposalEffectDigest({
        id: newPairId,
        leftTransactionId: newLeft,
        rightTransactionId: newRight,
        status,
        feeMinor,
        revision,
      });
      translated.set(oldEffId, postDigest);
      continue;
    }

    // Transaction-scoped effect kinds: created, source_backfill, restored, bank_match
    if (eff.transaction_id === null || eff.transaction_id === undefined) continue;
    const oldTxId = String(eff.transaction_id).toLowerCase();
    const txScopeKey = scopeKey(oldScopeId, oldTxId);
    const txRow = txByScopeAndId.get(txScopeKey);
    if (!txRow) continue;

    const rawSplits = splitsByScopeAndTx.get(txScopeKey) ?? [];
    const rawTags = tagsByScopeAndTx.get(txScopeKey) ?? [];
    const rawPairs = activePairsByScopeAndTx.get(txScopeKey) ?? [];
    const rawDocs = docsByScopeAndTx.get(txScopeKey) ?? [];
    const rawTrades = tradesByScopeAndTx.get(txScopeKey) ?? [];
    const rawInstallments = installmentsByScopeAndTx.get(txScopeKey) ?? [];
    const rawOrigins = originsByScopeAndTx.get(txScopeKey) ?? [];
    const rawConfirmations = (
      confirmationsByScopeAndTx.get(txScopeKey) ?? []
    ).filter((c) => {
      if (String(c.state ?? "confirmed") !== "confirmed") return false;
      if (c.batch_id === null || c.batch_id === undefined) return true;
      return String(c.batch_id).toLowerCase() !== oldBatchId;
    });

    const preDigest = await computeTransactionEffectDigest({
      transaction: {
        id: oldTxId,
        accountId: String(txRow.account_id),
        bookedOn: txRow.booked_on as string | null,
        occurredOn: (txRow.occurred_on as string | null) ?? null,
        amountMinor: String(txRow.amount_minor),
        currency: String(txRow.currency),
        baseAmountMinor:
          txRow.base_amount_minor !== null && txRow.base_amount_minor !== undefined
            ? String(txRow.base_amount_minor)
            : null,
        baseCurrency: (txRow.base_currency as string | null) ?? null,
        fxSnapshotId: (txRow.fx_snapshot_id as string | null) ?? null,
        payee: String(txRow.payee),
        title: String(txRow.title),
        categoryId: (txRow.category_id as string | null) ?? null,
        paymentMethodId: (txRow.payment_method_id as string | null) ?? null,
        source: String(txRow.source),
        sourceId: (txRow.source_id as string | null) ?? null,
        fingerprint: (txRow.fingerprint as string | null) ?? null,
        status: String(txRow.status),
        voidedAt: (txRow.voided_at as string | null) ?? null,
        postingKind: String(txRow.posting_kind),
        revision: String(txRow.revision),
      },
      splits: rawSplits.map((s) => ({
        id: String(s.id),
        revision: String(s.revision),
      })),
      tags: rawTags.map((t) => ({
        id: String(t.id),
        tagId: String(t.tag_id),
        revision: String(t.revision),
      })),
      transferPairs: rawPairs.map((p) => ({
        id: String(p.id),
        leftTransactionId: String(p.left_transaction_id),
        rightTransactionId: String(p.right_transaction_id),
        status: String(p.status),
        feeMinor:
          p.fee_minor !== null && p.fee_minor !== undefined
            ? String(p.fee_minor)
            : null,
        revision: String(p.revision),
      })),
      documents: rawDocs.map((d) => ({
        id: String(d.id),
        documentId: String(d.document_id),
        allocatedMinor: String(d.allocated_minor),
        revision: String(d.revision),
      })),
      settlements: [],
      trades: rawTrades.map((tr) => ({
        id: String(tr.id),
        status: String(tr.status),
        revision: String(tr.revision),
      })),
      installments: rawInstallments.map((ins) => ({
        id: String(ins.id),
        loanId: String(ins.loan_id),
        revision: String(ins.revision),
      })),
      categoryOrigins: rawOrigins.map((o) => ({
        id: String(o.id),
        ruleId: (o.rule_id as string | null) ?? null,
        categoryId: String(o.category_id),
        assignedRevision: String(o.assigned_revision),
        revision: String(o.revision),
      })),
      confirmations: rawConfirmations.map((c) => ({
        id: String(c.id),
        batchId: (c.batch_id as string | null) ?? null,
        source: String(c.source),
        sourceRef: String(c.source_ref),
      })),
    });

    if (preDigest !== storedDigest) {
      // Pre-export modification detected: preserve original digest so rollback
      // STILL flags TRANSACTION_MODIFIED and never legitimizes pre-export edits.
      continue;
    }

    const newTxId = remapRequired("transactions", oldTxId);
    const newAccountId = remapRequired("accounts", String(txRow.account_id));
    const newFx = remapOptional("fx_snapshots", txRow.fx_snapshot_id);
    const newCategory = remapOptional("categories", txRow.category_id);
    const newPaymentMethod = remapOptional(
      "payment_methods",
      txRow.payment_method_id,
    );
    if (
      !newTxId ||
      !newAccountId ||
      !newFx.ok ||
      !newCategory.ok ||
      !newPaymentMethod.ok
    ) {
      continue;
    }

    let remapOk = true;
    const remappedSplits = rawSplits.map((s) => {
      const id = remapRequired("splits", String(s.id));
      if (!id) remapOk = false;
      return { id: id ?? "", revision: String(s.revision) };
    });
    const remappedTags = rawTags.map((t) => {
      const id = remapRequired("transaction_tags", String(t.id));
      const tagId = remapRequired("tags", String(t.tag_id));
      if (!id || !tagId) remapOk = false;
      return { id: id ?? "", tagId: tagId ?? "", revision: String(t.revision) };
    });
    const remappedPairs = rawPairs.map((p) => {
      const id = remapRequired("transfer_pairs", String(p.id));
      const leftId = remapRequired("transactions", String(p.left_transaction_id));
      const rightId = remapRequired(
        "transactions",
        String(p.right_transaction_id),
      );
      if (!id || !leftId || !rightId) remapOk = false;
      return {
        id: id ?? "",
        leftTransactionId: leftId ?? "",
        rightTransactionId: rightId ?? "",
        status: String(p.status),
        feeMinor:
          p.fee_minor !== null && p.fee_minor !== undefined
            ? String(p.fee_minor)
            : null,
        revision: String(p.revision),
      };
    });
    const remappedDocs = rawDocs.map((d) => {
      const id = remapRequired("document_transaction_links", String(d.id));
      const docId = remapRequired("documents", String(d.document_id));
      if (!id || !docId) remapOk = false;
      return {
        id: id ?? "",
        documentId: docId ?? "",
        allocatedMinor: String(d.allocated_minor),
        revision: String(d.revision),
      };
    });
    const remappedTrades = rawTrades.map((tr) => {
      const id = remapRequired("trades", String(tr.id));
      if (!id) remapOk = false;
      return {
        id: id ?? "",
        status: String(tr.status),
        revision: String(tr.revision),
      };
    });
    const remappedInstallments = rawInstallments.map((ins) => {
      const id = remapRequired("installments", String(ins.id));
      const loanId = remapRequired("loans", String(ins.loan_id));
      if (!id || !loanId) remapOk = false;
      return {
        id: id ?? "",
        loanId: loanId ?? "",
        revision: String(ins.revision),
      };
    });
    const remappedOrigins = rawOrigins.map((o) => {
      const id = remapRequired("category_origins", String(o.id));
      const ruleRef = remapOptional("rules", o.rule_id);
      const catId = remapRequired("categories", String(o.category_id));
      if (!id || !ruleRef.ok || !catId) remapOk = false;
      return {
        id: id ?? "",
        ruleId: ruleRef.id,
        categoryId: catId ?? "",
        assignedRevision: String(o.assigned_revision),
        revision: String(o.revision),
      };
    });
    const remappedConfirmations = rawConfirmations.map((c) => {
      const oldConfId = String(c.id).toLowerCase();
      const id = remapRequired("booking_confirmations", String(c.id));
      const batchRef = remapOptional("import_batches", c.batch_id);
      if (!id || !batchRef.ok) remapOk = false;
      return {
        id: id ?? "",
        batchId: batchRef.id,
        source: String(c.source),
        sourceRef:
          reconcileMaps.bcSourceRefByOldId.get(oldConfId) ??
          String(c.source_ref),
      };
    });

    if (!remapOk) continue;

    const remappedTxFingerprint =
      reconcileMaps.txFingerprintByOldId.get(oldTxId) ??
      ((txRow.fingerprint as string | null) ?? null);

    const postDigest = await computeTransactionEffectDigest({
      transaction: {
        id: newTxId,
        accountId: newAccountId,
        bookedOn: txRow.booked_on as string | null,
        occurredOn: (txRow.occurred_on as string | null) ?? null,
        amountMinor: String(txRow.amount_minor),
        currency: String(txRow.currency),
        baseAmountMinor:
          txRow.base_amount_minor !== null && txRow.base_amount_minor !== undefined
            ? String(txRow.base_amount_minor)
            : null,
        baseCurrency: (txRow.base_currency as string | null) ?? null,
        fxSnapshotId: newFx.id,
        payee: String(txRow.payee),
        title: String(txRow.title),
        categoryId: newCategory.id,
        paymentMethodId: newPaymentMethod.id,
        source: String(txRow.source),
        sourceId: (txRow.source_id as string | null) ?? null,
        fingerprint: remappedTxFingerprint,
        status: String(txRow.status),
        voidedAt: (txRow.voided_at as string | null) ?? null,
        postingKind: String(txRow.posting_kind),
        revision: String(txRow.revision),
      },
      splits: remappedSplits,
      tags: remappedTags,
      transferPairs: remappedPairs,
      documents: remappedDocs,
      settlements: [],
      trades: remappedTrades,
      installments: remappedInstallments,
      categoryOrigins: remappedOrigins,
      confirmations: remappedConfirmations,
    });
    translated.set(oldEffId, postDigest);
  }

  return translated;
}

const RECOGNIZED_OCCURRENCE_KEY_SPECS: Readonly<
  Record<
    string,
    {
      readonly table: string;
      readonly fkColumn: string;
      readonly allowBareId: boolean;
    }
  >
> = {
  business_reserve: {
    table: "business_reserves",
    fkColumn: "business_reserve_id",
    allowBareId: true,
  },
  rent_due: {
    table: "rent_dues",
    fkColumn: "rent_due_id",
    allowBareId: false,
  },
  scheduled_flow: {
    table: "scheduled_flows",
    fkColumn: "scheduled_flow_id",
    allowBareId: false,
  },
  subscription: {
    table: "subscriptions",
    fkColumn: "subscription_id",
    allowBareId: false,
  },
  loan: {
    table: "loans",
    fkColumn: "loan_id",
    allowBareId: false,
  },
  contract: {
    table: "contract_payments",
    fkColumn: "contract_payment_id",
    allowBareId: false,
  },
};

const RECOGNIZED_OCCURRENCE_KEY_RE =
  /^([a-z_]+):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(:.*)?$/i;

/**
 * Remaps embedded entity UUIDs inside recognized canonical `flow_occurrences.occurrence_key`
 * formats strictly against the corresponding source FK/table (preventing cross-table UUID
 * collisions across table-scoped ID maps) while preserving arbitrary opaque/custom keys verbatim.
 */
function remapFlowOccurrenceKey(
  rawOccKey: string,
  row: Readonly<Record<string, unknown>>,
  idMapByTable: TableScopedIdMap,
): string {
  const match = RECOGNIZED_OCCURRENCE_KEY_RE.exec(rawOccKey);
  if (!match) {
    return rawOccKey;
  }
  const prefix = match[1]!;
  const embeddedUuid = match[2]!;
  const suffix = match[3] ?? "";
  const spec = RECOGNIZED_OCCURRENCE_KEY_SPECS[prefix.toLowerCase()];
  if (!spec) {
    return rawOccKey;
  }
  if (!suffix && !spec.allowBareId) {
    return rawOccKey;
  }
  const embeddedLower = embeddedUuid.toLowerCase();
  const fkRaw = row[spec.fkColumn];
  if (typeof fkRaw === "string" && isUuid(fkRaw)) {
    if (fkRaw.toLowerCase() !== embeddedLower) {
      return rawOccKey;
    }
    const mapped = getRemappedId(idMapByTable, spec.table, embeddedLower);
    return mapped ? `${prefix}:${mapped}${suffix}` : rawOccKey;
  }
  // When the corresponding FK column is null, remap ONLY if this UUID exists in
  // the exact table established by the recognized key prefix (never fall back to other tables).
  const mapped = getRemappedId(idMapByTable, spec.table, embeddedLower);
  return mapped ? `${prefix}:${mapped}${suffix}` : rawOccKey;
}

/**
 * Atomically restores a verified portable Tresorium ZIP archive into an empty
 * same-kind target workspace inside `tx`, generating fresh UUIDs in topological
 * FK order, re-ingesting documents through `documents/store.ts` `put()`,
 * updating safe workspace configuration (without enabling AI, PATs, bank
 * connections, or publishing shared settlements), recalculating wealth
 * projections, and verifying live membership epoch before commit.
 *
 * On ANY error or rollback, cleans up all newly written document storage objects.
 */
export async function restoreArchive(
  tx: Tx,
  ctx: Ctx,
  zip: Uint8Array,
  digest: string,
  options: RestoreOptions = {},
): Promise<RestorePlan> {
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
  if (ctx.role !== "owner") {
    throw new ForbiddenError("Only workspace owners may restore archives", {
      code: "INSUFFICIENT_SCOPE",
    });
  }
  if (typeof digest !== "string" || !SHA256_HEX_RE.test(digest)) {
    throw new ValidationError("Invalid restore digest: expected 64-char hex SHA-256", {
      code: "RESTORE_DIGEST_MISMATCH",
    });
  }

  const approved = resolveApprovedVisibilities(options);
  // Repeat full validation inside the transaction!
  const parsed = await parseAndValidateArchive(zip, options);
  const expectedDigest = computeRestoreConfirmationDigest(
    parsed.digest,
    approved,
  );
  if (!timingSafeHexEqual(expectedDigest, digest)) {
    throw new ValidationError(
      "Uploaded archive digest or approved scope selection does not match previewed digest",
      { code: "RESTORE_DIGEST_MISMATCH" },
    );
  }

  const { workspace, targetScopesByVisibility } =
    await loadAndValidateTargetWorkspace(tx, ctx, parsed, approved, {
      forUpdate: true,
    });

  // Validate OKI taxpayer attribution and domain/link invariants before writing any rows or storage objects
  const resolvedOkiTaxpayerByRowId = await resolveRestoredOkiTaxpayers(
    tx,
    ctx,
    parsed,
    approved,
    targetScopesByVisibility,
  );
  validateRestoredOkiAndLinkInvariants(parsed, approved);
  validateRestoredAllowanceInvariants(parsed, approved);

  // Capture membership epoch at transaction entry (before any writes) so even
  // direct 4-argument calls without options.expectedEpoch abort if membership
  // epoch changes mid-restore.
  const initialEpoch =
    options.expectedEpoch ?? (await readActiveMembershipEpoch(tx));

  const plan = buildRestorePlan(parsed, workspace.kind, approved);
  const storage =
    parsed.documents.length > 0 || options.documentStorage
      ? resolveDocumentStorageBackend(options.documentStorage)
      : undefined;
  const writtenStorageKeys: string[] = [];

  try {
    // 1. Resolve/upsert global reference instruments catalog
    const instrumentIdMap = await resolveAndUpsertCatalogInstruments(
      tx,
      parsed.manifest.wealth?.referenceCatalog.instruments ?? [],
      parsed.referencedInstrumentIds,
    );

    // 2. Allocate brand-new UUIDs keyed strictly by (tableName, oldId) for every approved entity
    const restoreSections = getRestoreSections();
    const idMapByTable: TableScopedIdMap = new Map();
    const allocatedIds = new Set<string>();

    for (const section of restoreSections) {
      if (section.derivedProjection) continue;
      if (section.customRestore === "documents") {
        for (const doc of parsed.documents) {
          if (!isApprovedVisibility(doc.visibility, approved)) continue;
          const freshId = crypto.randomUUID();
          allocatedIds.add(freshId.toLowerCase());
          setRemappedId(idMapByTable, "documents", doc.id, freshId);
        }
        continue;
      }
      const rows = parsed.rowsByTable.get(section.tableName) ?? [];
      for (const row of rows) {
        if (!isApprovedVisibility(row.visibility, approved)) continue;
        const freshId = crypto.randomUUID();
        allocatedIds.add(freshId.toLowerCase());
        setRemappedId(
          idMapByTable,
          section.tableName,
          String(row.id),
          freshId,
        );
      }
    }

    // 2a. Remap inbox_events.booking_ref & inbox_bookings.booking_ref consistently with fresh unpredictable UUIDs
    const bookingRefMap = new Map<string, Id>();
    const remapBookingRef = (rawRef: unknown): Id | null => {
      if (rawRef === null || rawRef === undefined) return null;
      const key = String(rawRef).trim().toLowerCase();
      if (key.length === 0) return null;
      const existing = bookingRefMap.get(key);
      if (existing) return existing;
      let fresh = crypto.randomUUID();
      while (allocatedIds.has(fresh.toLowerCase())) {
        fresh = crypto.randomUUID();
      }
      allocatedIds.add(fresh.toLowerCase());
      bookingRefMap.set(key, fresh);
      return fresh;
    };

    // 2b. Recompute account-scoped reconciliation fingerprints with NEW remapped account UUIDs
    //     so anonymous CSV & PSD2 replays after restore classify as duplicate without double-posting.
    const reconcileMaps = await buildRestoredReconciliationMaps(
      parsed,
      approved,
      idMapByTable,
    );

    // 2c. Verify and translate import_effects.after_digest ONLY for entities proven
    //     untouched at export time (pre-remap canonical digest === archive after_digest).
    //     Pre-export modifications retain their original digest so rollback still blocks them.
    const translatedEffectDigests = await translateRestoredImportEffectDigests(
      parsed,
      approved,
      idMapByTable,
      reconcileMaps,
    );

    // 3. Insert sections in strict topological FK order.
    //    Historical voided transactions are inserted temporarily as 'posted' and
    //    transitioned to 'voided' immediately after all child sections are inserted
    //    so DB-level locked posted guards remain unconditional (no bypass GUC).
    const deferredVoidTransactions: Array<{
      readonly workspaceId: string;
      readonly scopeId: string;
      readonly id: string;
      readonly voidedAt: unknown;
    }> = [];

    const receiptItemVisibilityByOldId = new Map<
      string,
      "private" | "shared"
    >();
    for (const riRow of parsed.rowsByTable.get("receipt_items") ?? []) {
      if (riRow.visibility === "private" || riRow.visibility === "shared") {
        receiptItemVisibilityByOldId.set(
          String(riRow.id).toLowerCase(),
          riRow.visibility,
        );
      }
    }

    for (const section of restoreSections) {
      if (section.derivedProjection) continue;

      if (section.customRestore === "documents") {
        const storageQuotaBudget = options.storageQuotaBudget ?? null;
        if (storageQuotaBudget !== null) {
          let pdfIncomingBytes = 0n;
          for (const doc of parsed.documents) {
            if (!isApprovedVisibility(doc.visibility, approved)) continue;
            if (!targetScopesByVisibility.has(doc.visibility)) continue;
            const rawBytes = parsed.documentFilesByPath.get(doc.zipPath);
            if (rawBytes && doc.mimeType === "application/pdf") {
              pdfIncomingBytes += BigInt(rawBytes.byteLength);
            }
          }
          if (
            pdfIncomingBytes > 0n &&
            storageQuotaBudget.usedBytes + pdfIncomingBytes >
              storageQuotaBudget.limitBytes
          ) {
            throw new ForbiddenError(
              "Account document storage quota exceeded across owned workspaces",
              { code: "STORAGE_QUOTA_EXCEEDED" },
            );
          }
        }

        let restoredDocumentBytes = 0n;
        for (const doc of parsed.documents) {
          if (!isApprovedVisibility(doc.visibility, approved)) continue;
          const targetScope = targetScopesByVisibility.get(doc.visibility);
          if (!targetScope) continue;
          const newDocId = getRemappedId(idMapByTable, "documents", doc.id)!;
          const rawBytes = parsed.documentFilesByPath.get(doc.zipPath);
          if (!rawBytes) {
            throw new ValidationError(
              `Missing document binary '${doc.zipPath}'`,
              { code: "ARCHIVE_MISSING_ENTRY" },
            );
          }

          const remappedDocAssetId =
            doc.assetId !== undefined && doc.assetId !== null
              ? getRemappedId(idMapByTable, "properties", doc.assetId)
              : null;

          await putDocument(tx, targetScope, Readable.from(rawBytes), {
            documentId: newDocId,
            createdAt: doc.createdAt,
            ...(storage ? { storage } : {}),
            ...(options.keyring ? { keyring: options.keyring } : {}),
            docType: doc.docType,
            declaredFilename: doc.zipPath,
            declaredMime: doc.mimeType,
            originalFilename: doc.originalFilename,
            capturedOn: doc.capturedOn,
            currency: doc.currency,
            totalMinor: doc.totalMinor,
            vendorName: doc.vendorName,
            notes: doc.notes,
            warrantyUntil: doc.warrantyUntil,
            statutoryWarrantyUntil: doc.statutoryWarrantyUntil,
            counterpartyTaxId: doc.counterpartyTaxId,
            netMinor: doc.netMinor,
            vatMinor: doc.vatMinor,
            vatRateBps: doc.vatRateBps,
            assetId: remappedDocAssetId,
            uploadedByUserId: ctx.user_id,
            onStorageObjectWritten: (key) => {
              writtenStorageKeys.push(key);
            },
          });

          if (storageQuotaBudget !== null) {
            const sizeRes = await tx.client.query<{ sz: string }>(
              `SELECT COALESCE(cipher_size_bytes, plain_size_bytes, 0::bigint)::text AS sz
               FROM public.documents
               WHERE id = $1::uuid`,
              [newDocId],
            );
            restoredDocumentBytes += BigInt(sizeRes.rows[0]?.sz ?? "0");
            if (
              storageQuotaBudget.usedBytes + restoredDocumentBytes >
              storageQuotaBudget.limitBytes
            ) {
              throw new ForbiddenError(
                "Account document storage quota exceeded across owned workspaces",
                { code: "STORAGE_QUOTA_EXCEEDED" },
              );
            }
          }
        }
        continue;
      }

      const rows = (parsed.rowsByTable.get(section.tableName) ?? []).filter(
        (r) => isApprovedVisibility(r.visibility, approved),
      );
      if (rows.length === 0) continue;

      const fkByColumn = new Map<string, RestoreFkDef>(
        section.foreignKeys.map((fk) => [fk.column, fk]),
      );

      const colNames = section.columns.map((c) => c.name);
      const placeholders = section.columns.map(
        (c, idx) => `$${idx + 1}::${sqlCastForColumn(c.kind)}`,
      );
      const insertSql = `INSERT INTO public.${section.tableName} (${colNames.join(", ")}) VALUES (${placeholders.join(", ")})`;

      for (const row of rows) {
        const vis = row.visibility as "private" | "shared";
        const targetScope = targetScopesByVisibility.get(vis);
        if (!targetScope) continue;

        const isDeferredVoidTx =
          section.tableName === "transactions" && row.status === "voided";
        const remappedRowId = getRemappedId(
          idMapByTable,
          section.tableName,
          String(row.id),
        )!;
        if (isDeferredVoidTx) {
          deferredVoidTransactions.push({
            workspaceId: targetScope.workspace_id,
            scopeId: targetScope.scope_id,
            id: remappedRowId,
            voidedAt: row.voided_at ?? new Date().toISOString(),
          });
        }

        const values: unknown[] = [];
        for (const col of section.columns) {
          if (col.name === "id") {
            values.push(remappedRowId);
          } else if (isDeferredVoidTx && col.name === "status") {
            values.push("posted");
          } else if (isDeferredVoidTx && col.name === "voided_at") {
            values.push(null);
          } else if (col.name === "workspace_id") {
            values.push(targetScope.workspace_id);
          } else if (col.name === "scope_id") {
            values.push(targetScope.scope_id);
          } else if (col.name === "owner_user_id") {
            values.push(targetScope.owner_user_id);
          } else if (col.name === "visibility") {
            values.push(targetScope.visibility);
          } else if (
            section.tableName === "broker_connections" &&
            col.name === "status"
          ) {
            values.push("revoked");
          } else if (
            section.tableName === "broker_accounts" &&
            col.name === "active"
          ) {
            values.push(false);
          } else if (
            section.tableName === "broker_accounts" &&
            col.name === "remote_ref"
          ) {
            const rawRef =
              typeof row.remote_ref === "string" ? row.remote_ref : "";
            values.push(
              rawRef.startsWith("redacted:")
                ? rawRef
                : `redacted:${remappedRowId.slice(0, 8)}`,
            );
          } else if (
            section.tableName === "oki_accounts" &&
            col.name === "taxpayer_user_id"
          ) {
            const resolvedTp = resolvedOkiTaxpayerByRowId.get(
              String(row.id).toLowerCase(),
            );
            if (!resolvedTp) {
              throw new ValidationError(
                "Missing resolved OKI taxpayer attribution for restore row",
                { code: "ARCHIVE_OKI_TAXPAYER_MISMATCH" },
              );
            }
            values.push(resolvedTp);
          } else if (
            section.tableName === "oki_statements" &&
            col.name === "account_ref"
          ) {
            const rawRef =
              typeof row.account_ref === "string"
                ? row.account_ref.trim()
                : "";
            const normRef = rawRef.toLowerCase();
            const remappedRef =
              (normRef.length > 0
                ? (getRemappedId(idMapByTable, "portfolios", normRef) ??
                  getRemappedId(idMapByTable, "oki_accounts", normRef))
                : undefined) ??
              row.account_ref ??
              null;
            values.push(remappedRef);
          } else if (
            (section.tableName === "rental_tax_inputs" ||
              section.tableName === "rental_tax_classifications") &&
            col.name === "property_ref"
          ) {
            const rawRef =
              typeof row.property_ref === "string"
                ? row.property_ref.trim()
                : "";
            const normRef = rawRef.toLowerCase();
            const remappedRef =
              (normRef.length > 0
                ? getRemappedId(idMapByTable, "properties", normRef)
                : undefined) ??
              rawRef;
            values.push(remappedRef);
          } else if (
            section.tableName === "basket_items" &&
            col.name === "receipt_item_scope_id"
          ) {
            const oldRiId = String(row.receipt_item_id ?? "").toLowerCase();
            const riVis = receiptItemVisibilityByOldId.get(oldRiId);
            const riTargetScope = riVis
              ? targetScopesByVisibility.get(riVis)
              : undefined;
            if (!riTargetScope) {
              throw new ValidationError(
                `Failed to remap basket_items.receipt_item_scope_id for receipt_item '${oldRiId}'`,
                { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
              );
            }
            values.push(riTargetScope.scope_id);
          } else if (col.remapToActorUserId) {
            values.push(ctx.user_id);
          } else if (fkByColumn.has(col.name)) {
            const fkDef = fkByColumn.get(col.name)!;
            const oldRef = row[col.name];
            if (oldRef === null || oldRef === undefined) {
              values.push(null);
            } else {
              const oldRefLower = String(oldRef).toLowerCase();
              const mappedRef =
                fkDef.targetTable === "instruments"
                  ? instrumentIdMap.get(oldRefLower)
                  : getRemappedId(idMapByTable, fkDef.targetTable, oldRefLower);
              if (!mappedRef) {
                throw new ValidationError(
                  `Failed to remap FK ${section.tableName}.${col.name} -> ${fkDef.targetTable}('${oldRefLower}')`,
                  { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
                );
              }
              values.push(mappedRef);
            }
          } else if (col.kind === "json") {
            let val = row[col.name];
            if (
              section.tableName === "booking_confirmations" &&
              col.name === "bank_row_payload"
            ) {
              const oldRowIdLower = String(row.id).toLowerCase();
              if (reconcileMaps.bcBankRowPayloadByOldId.has(oldRowIdLower)) {
                val = reconcileMaps.bcBankRowPayloadByOldId.get(oldRowIdLower);
              }
            }
            if (
              section.tableName === "rules" &&
              col.name === "filters" &&
              val !== null &&
              typeof val === "object" &&
              !Array.isArray(val)
            ) {
              const filtersObj: Record<string, unknown> = {
                ...(val as Record<string, unknown>),
              };
              if (
                filtersObj.accountId !== undefined &&
                filtersObj.accountId !== null
              ) {
                const oldAccIdLower = String(filtersObj.accountId).toLowerCase();
                const mappedAccId = getRemappedId(
                  idMapByTable,
                  "accounts",
                  oldAccIdLower,
                );
                if (!mappedAccId) {
                  throw new ValidationError(
                    `Failed to remap FK rules.filters.accountId -> accounts('${oldAccIdLower}')`,
                    { code: "ARCHIVE_FOREIGN_KEY_ERROR" },
                  );
                }
                filtersObj.accountId = mappedAccId;
              }
              val = filtersObj;
            }
            values.push(val === null || val === undefined ? null : JSON.stringify(val));
          } else if (
            section.tableName === "transactions" &&
            col.name === "fingerprint"
          ) {
            const remappedFp = reconcileMaps.txFingerprintByOldId.get(
              String(row.id).toLowerCase(),
            );
            values.push(remappedFp ?? row[col.name] ?? null);
          } else if (
            section.tableName === "booking_confirmations" &&
            col.name === "source_ref"
          ) {
            const remappedSourceRef = reconcileMaps.bcSourceRefByOldId.get(
              String(row.id).toLowerCase(),
            );
            values.push(remappedSourceRef ?? row[col.name] ?? null);
          } else if (
            section.tableName === "booking_confirmations" &&
            col.name === "row_ref"
          ) {
            const oldBcIdLower = String(row.id).toLowerCase();
            values.push(
              reconcileMaps.bcRowRefByOldId.has(oldBcIdLower)
                ? reconcileMaps.bcRowRefByOldId.get(oldBcIdLower)
                : (row[col.name] ?? null),
            );
          } else if (
            section.tableName === "import_effects" &&
            col.name === "before_fingerprint"
          ) {
            const remappedBeforeFp = reconcileMaps.effectBeforeFpByOldId.get(
              String(row.id).toLowerCase(),
            );
            values.push(remappedBeforeFp ?? row[col.name] ?? null);
          } else if (
            section.tableName === "import_effects" &&
            col.name === "after_digest"
          ) {
            const translatedDigest = translatedEffectDigests.get(
              String(row.id).toLowerCase(),
            );
            values.push(translatedDigest ?? row[col.name] ?? null);
          } else if (
            section.tableName === "inbox_events" &&
            col.name === "ingestion_digest"
          ) {
            const resolvedDigest = reconcileMaps.inboxEventDigestByOldId.get(
              String(row.id).toLowerCase(),
            );
            values.push(resolvedDigest ?? row[col.name] ?? null);
          } else if (
            (section.tableName === "inbox_events" ||
              section.tableName === "inbox_bookings") &&
            col.name === "booking_ref"
          ) {
            values.push(remapBookingRef(row[col.name]));
          } else if (
            section.tableName === "flow_occurrences" &&
            col.name === "occurrence_key" &&
            typeof row[col.name] === "string"
          ) {
            values.push(
              remapFlowOccurrenceKey(
                row[col.name] as string,
                row,
                idMapByTable,
              ),
            );
          } else {
            values.push(row[col.name] ?? null);
          }
        }

        try {
          await tx.client.query(insertSql, values);
        } catch (err) {
          throw classifyInsertDbError(err, section.tableName);
        }
      }
    }

    // Apply deferred historical voided states before recalculating wealth projections
    for (const deferred of deferredVoidTransactions) {
      await tx.client.query(
        `UPDATE public.transactions
         SET status = 'voided',
             voided_at = $4::timestamptz
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid`,
        [
          deferred.workspaceId,
          deferred.scopeId,
          deferred.id,
          deferred.voidedAt,
        ],
      );
    }

    // 4. Restore safe workspace configuration (NEVER auto-enables AI, PATs, or connections)
    const nextUiPreferences =
      parsed.manifest.wealth?.uiPreferences ?? workspace.uiPreferences ?? {};
    await tx.client.query(
      `UPDATE public.workspaces
       SET base_currency = $1::text,
           timezone = $2::text,
           country = $3::text,
           enabled_modules = $4::jsonb,
           ui_preferences = $5::jsonb,
           revision = revision + 1
       WHERE id = app_rls.ctx_workspace_id()`,
      [
        normalizeCurrency(parsed.manifest.baseCurrency),
        parsed.manifest.timezone,
        parsed.manifest.country.trim().toUpperCase(),
        JSON.stringify(plan.modules),
        JSON.stringify(nextUiPreferences),
      ],
    );

    if (plan.modules.includes("inbox")) {
      await syncInboxExpireSchedule(tx, {
        enabled: true,
        timezone: parsed.manifest.timezone,
      });
    }

    if (plan.modules.includes("contracts")) {
      await syncContractRemindSchedule(tx, {
        enabled: true,
        timezone: parsed.manifest.timezone,
      });
    } else {
      await syncContractRemindSchedule(tx, {
        enabled: false,
      });
    }

    if (plan.modules.includes("family_allowances")) {
      await syncFamilyAllowancesSchedules(tx, { enabled: true });
    } else {
      await syncFamilyAllowancesSchedules(tx, { enabled: false });
    }

    // 4b. Reconcile restored rental_tax_profiles.verified_revenue_fingerprint across
    //     remapped property UUIDs: preserve valid verifications, keep genuinely stale ones stale!
    const restoredCountry = parsed.manifest.country.trim().toUpperCase();
    const privateTargetScope = targetScopesByVisibility.get("private");
    if (restoredCountry === "PL" && privateTargetScope) {
      const archiveRentalTaxProfiles = (
        parsed.rowsByTable.get("rental_tax_profiles") ?? []
      ).filter(
        (r) =>
          isApprovedVisibility(r.visibility, approved) &&
          r.verified_mixed_excess_split === true &&
          typeof r.verified_revenue_fingerprint === "string" &&
          r.verified_revenue_fingerprint.length > 0,
      );

      if (archiveRentalTaxProfiles.length > 0) {
        const wsCheckRes = await tx.client.query<{
          kind: "personal" | "household" | "business";
          personal_owner_user_id: string | null;
        }>(
          `SELECT kind, personal_owner_user_id
           FROM public.workspaces
           WHERE id = app_rls.ctx_workspace_id()
           LIMIT 1`,
        );
        const wsCheck = wsCheckRes.rows[0];
        const isPersonalSoloWorkspace = Boolean(
          wsCheck &&
            wsCheck.kind === "personal" &&
            wsCheck.personal_owner_user_id === ctx.user_id,
        );

        // Reverse map: new remapped property UUID (lowercase) -> original archive property UUID
        const reversePropIdMap = new Map<string, string>();
        for (const propRow of parsed.rowsByTable.get("properties") ?? []) {
          const origId = typeof propRow.id === "string" ? propRow.id.trim() : "";
          if (!origId) continue;
          const mappedId = getRemappedId(
            idMapByTable,
            "properties",
            origId.toLowerCase(),
          );
          if (mappedId) {
            reversePropIdMap.set(mappedId.toLowerCase(), origId);
          }
        }

        const todayPl = getTodayInTimeZone("Europe/Warsaw");
        const todayPlYear = Number.parseInt(todayPl.slice(0, 4), 10);

        for (const profRow of archiveRentalTaxProfiles) {
          const yearNum = Number(profRow.year);
          const origFp = String(profRow.verified_revenue_fingerprint);
          const newProfileId = getRemappedId(
            idMapByTable,
            "rental_tax_profiles",
            String(profRow.id ?? "").toLowerCase(),
          );
          if (!newProfileId || !Number.isInteger(yearNum)) continue;

          try {
            const yearEnd = `${String(yearNum).padStart(4, "0")}-12-31` as Day;
            const fullYearState = await loadTaxpayerRentalYearState(
              tx,
              ctx,
              privateTargetScope,
              isPersonalSoloWorkspace,
              yearNum,
              () => `${yearEnd}T23:59:59.000Z`,
            );

            const candidateCutoffs: Day[] = [yearEnd];
            if (yearNum === todayPlYear && todayPl < yearEnd) {
              candidateCutoffs.push(todayPl);
            }

            let matchedPostRemapFp: string | null = null;
            for (const cutoff of candidateCutoffs) {
              const subRows = fullYearState.revenueRows.filter(
                (r) => r.day <= cutoff,
              );
              const preRemapRows = subRows.map((r) => ({
                ...r,
                propertyRef:
                  reversePropIdMap.get(r.propertyRef.trim().toLowerCase()) ??
                  r.propertyRef,
              }));
              const preRemapFp = computeRentalTaxRevenueFingerprint(preRemapRows);
              if (preRemapFp === origFp) {
                matchedPostRemapFp = computeRentalTaxRevenueFingerprint(subRows);
                break;
              }
            }

            if (matchedPostRemapFp !== null && matchedPostRemapFp !== origFp) {
              await tx.client.query(
                `UPDATE public.rental_tax_profiles
                 SET verified_revenue_fingerprint = $1::text
                 WHERE workspace_id = $2::uuid
                   AND scope_id = $3::uuid
                   AND id = $4::uuid`,
                [
                  matchedPostRemapFp,
                  privateTargetScope.workspace_id,
                  privateTargetScope.scope_id,
                  newProfileId,
                ],
              );
            }
          } catch {
            // Preserve original fingerprint if year is unsupported or calculation cannot run
          }
        }
      }
    }

    // 5. Recalculate derived wealth_days / valuation_runs projections fresh from restored ledger
    await recalculateRestoredWealthProjections({
      tx,
      parsed,
      approved,
      targetScopesByVisibility,
      idMapByTable,
      instrumentIdMap,
      membershipEpoch: initialEpoch,
    });

    if (options.onIdMap) {
      const flatIdMap = new Map<string, Id>();
      for (const tableMap of idMapByTable.values()) {
        for (const [oldId, newId] of tableMap.entries()) {
          flatIdMap.set(oldId, newId);
        }
      }
      options.onIdMap(flatIdMap);
    }

    if (options.onBeforeCommit) {
      await options.onBeforeCommit();
    }

    // 6. Final pre-commit membership & epoch verification (locked FOR SHARE in Postgres + live check)
    const preCommitOk = await tx.client.query<{ ok: boolean | null }>(
      "SELECT app_rls.lock_and_verify_context(ARRAY['owner']) AS ok",
    );
    if (preCommitOk.rows[0]?.ok !== true) {
      throw new ForbiddenError(
        "Workspace owner membership or epoch changed before commit",
        { code: "MEMBERSHIP_EPOCH_CHANGED" },
      );
    }

    const postCommitCheckEpoch = await readActiveMembershipEpoch(tx);
    if (postCommitCheckEpoch !== initialEpoch) {
      throw new ForbiddenError(
        "Workspace owner membership or epoch changed before commit",
        { code: "MEMBERSHIP_EPOCH_CHANGED" },
      );
    }

    if (
      options.expectedEpoch !== undefined ||
      options.storageQuotaBudget?.bootstrapClient !== undefined ||
      options.bootstrapDb !== undefined ||
      options.useBootstrapPool === true ||
      options.pool !== undefined
    ) {
      await verifyLiveMembershipEpoch(ctx, initialEpoch, {
        ...(options.storageQuotaBudget?.bootstrapClient
          ? { bootstrapClient: options.storageQuotaBudget.bootstrapClient }
          : {}),
        ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
        ...(options.pool ? { pool: options.pool } : {}),
        ...(options.useBootstrapPool !== undefined
          ? { useBootstrapPool: options.useBootstrapPool }
          : {}),
      });
    }

    return validateOutput(RestorePlanSchema, plan);
  } catch (err) {
    if (storage && writtenStorageKeys.length > 0) {
      for (const key of writtenStorageKeys) {
        await storage.deleteObject(key).catch(() => undefined);
      }
    }
    throw err;
  }
}

function isMultipartSizeLimitError(err: unknown): boolean {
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

async function parseRestoreMultipartUpload(
  request: FastifyRequest,
  options: {
    readonly requireDigest: boolean;
    readonly maxArchiveBytes: number;
  },
): Promise<{
  readonly zip: Uint8Array;
  readonly includePrivate: boolean;
  readonly includeShared: boolean;
  readonly digest?: string;
}> {
  if (!request.isMultipart()) {
    throw new DomainError("Expected multipart/form-data archive upload", {
      statusCode: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
    });
  }

  const rawFields: Record<string, string> = {};
  const seenFieldNames = new Set<string>();
  let zipBytes: Uint8Array | null = null;

  try {
    const parts = request.parts({
      limits: {
        fileSize: options.maxArchiveBytes,
        files: 1,
        fields: 16,
        fieldNameSize: 64,
        fieldSize: 4096,
        parts: 18,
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
        if (fieldVal.trim().length > 0) {
          rawFields[fieldName] = fieldVal.trim();
        }
      } else {
        if (part.fieldname !== "file" || zipBytes !== null) {
          part.file.resume();
          rejectForeignScopeOverride({ [part.fieldname]: "" });
          assertNoForbiddenCardKeys({ [part.fieldname]: "" });
          throw new ValidationError(
            "Upload must contain a single multipart 'file' part",
            { code: "VALIDATION_ERROR" },
          );
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const rawChunk of part.file) {
          const buf = Buffer.isBuffer(rawChunk)
            ? rawChunk
            : Buffer.from(rawChunk as Uint8Array);
          totalBytes += buf.byteLength;
          if (totalBytes > options.maxArchiveBytes) {
            part.file.resume();
            throw new DomainError(
              `Archive exceeds maximum allowed size (${options.maxArchiveBytes} bytes)`,
              { statusCode: 413, code: "PAYLOAD_TOO_LARGE" },
            );
          }
          chunks.push(buf);
        }
        if (part.file.truncated) {
          throw new DomainError(
            `Archive exceeds maximum allowed size (${options.maxArchiveBytes} bytes)`,
            { statusCode: 413, code: "PAYLOAD_TOO_LARGE" },
          );
        }
        zipBytes = new Uint8Array(Buffer.concat(chunks));
      }
    }
  } catch (err) {
    if (err instanceof DomainError) throw err;
    if (isMultipartSizeLimitError(err)) {
      throw new DomainError(
        `Archive exceeds maximum allowed size (${options.maxArchiveBytes} bytes)`,
        { statusCode: 413, code: "PAYLOAD_TOO_LARGE", cause: err },
      );
    }
    throw new ValidationError("Failed to parse multipart archive upload", {
      code: "INVALID_MULTIPART",
      cause: err,
    });
  }

  if (!zipBytes || zipBytes.byteLength === 0) {
    throw new ValidationError("Archive multipart 'file' part is required", {
      code: "ARCHIVE_EMPTY",
    });
  }

  if (options.requireDigest) {
    const parsedFields = validateInput(RestoreCommitFieldsSchema, rawFields);
    return {
      zip: zipBytes,
      digest: parsedFields.digest,
      includePrivate: parsedFields.includePrivate !== "false",
      includeShared: parsedFields.includeShared === "true",
    };
  }

  const parsedFields = validateInput(RestorePreviewFieldsSchema, rawFields);
  return {
    zip: zipBytes,
    includePrivate: parsedFields.includePrivate !== "false",
    includeShared: parsedFields.includeShared === "true",
  };
}

async function safeAuditRestore(
  options: RegisterRestoreRoutesOptions,
  request: FastifyRequest,
  params: {
    readonly actor: Id;
    readonly action: string;
    readonly result: "success" | "denied" | "error";
  },
): Promise<void> {
  if (!options.auditDb && options.auditEnabled !== true) return;
  const rawUa = request.headers["user-agent"];
  const userAgent = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  try {
    await audit(
      {
        actor: params.actor,
        action: params.action,
        result: params.result,
        ip: sanitizeAuditIp(request.ip),
        userAgent: sanitizeAuditUserAgent(userAgent ?? null),
        at: new Date().toISOString(),
      },
      options.auditDb ? { db: options.auditDb } : {},
    );
  } catch {
    // Best-effort audit logging must never mask domain responses
  }
}

export function registerRestoreRoutes(
  app: FastifyInstance,
  options: RegisterRestoreRoutesOptions = {},
): void {
  const limits = resolveLimits(options.restoreOptions ?? {});

  const previewFullPath = `${API_PREFIX}/restore/preview`;
  const previewSummary =
    "Validate a portable Tresorium ZIP archive, verify SHA-256 checksums, FK integrity, view, and empty target scopes, and return the restore plan with archive digest";

  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/restore/preview",
    fullPath: previewFullPath,
    scope: "admin:workspace",
    authMode: "session_only",
    capability: "export",
    idempotent: false,
    requestContentType: "multipart/form-data",
    bodySchema: RestorePreviewFieldsSchema,
    responseSchema: RestorePlanSchema,
    responseContentType: "application/json",
    summary: previewSummary,
    tags: ["export", "workspace"],
  });

  app.route({
    method: "POST",
    url: previewFullPath,
    config: {
      v1OpenApi: {
        method: "POST",
        fullPath: previewFullPath,
        scope: "admin:workspace",
        authMode: "session_only",
        capability: "export",
        idempotent: false,
        requestContentType: "multipart/form-data",
        bodySchema: RestorePreviewFieldsSchema,
        responseSchema: RestorePlanSchema,
        responseContentType: "application/json",
        summary: previewSummary,
        tags: ["export", "workspace"],
      },
    },
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);

      const ctx = await authorize(request, "admin:workspace", {
        requireSessionOnly: true,
      });
      rejectForeignScopeOverride(request.query);
      assertNoForbiddenCardKeys(request.query);

      const v1Runtime = getV1RuntimeContext(app);
      if (v1Runtime.entitlementProvider) {
        await assertWorkspaceWritable(
          ctx.workspace_id,
          v1Runtime.entitlementProvider,
          v1Runtime.now ? new Date(v1Runtime.now()) : undefined,
        );
      }

      const verifiedEpoch = await requireFreshExport(request, ctx, {
        ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
        auditAction: AUDIT_ACTIONS.RESTORE_PREVIEW,
      });

      try {
        const upload = await parseRestoreMultipartUpload(request, {
          requireDigest: false,
          maxArchiveBytes: limits.maxArchiveBytes,
        });

        const plan = await planRestore(ctx, upload.zip, {
          ...(options.restoreOptions ?? {}),
          ...(options.scopePool ? { pool: options.scopePool } : {}),
          ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
          ...(options.useBootstrapPool !== undefined
            ? { useBootstrapPool: options.useBootstrapPool }
            : {}),
          expectedEpoch: verifiedEpoch,
          includePrivate: upload.includePrivate,
          includeShared: upload.includeShared,
        });

        await safeAuditRestore(options, request, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.RESTORE_PREVIEW,
          result: "success",
        });

        const validated: RestorePlanDto = validateOutput(RestorePlanSchema, plan);
        return reply.code(200).send(validated);
      } catch (err) {
        await safeAuditRestore(options, request, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.RESTORE_PREVIEW,
          result:
            err instanceof DomainError && err.statusCode < 500
              ? "denied"
              : "error",
        });
        throw err;
      }
    },
  });

  const commitFullPath = `${API_PREFIX}/restore/commit`;
  const commitSummary =
    "Atomically restore a verified portable Tresorium ZIP archive matching the previewed SHA-256 digest into empty same-kind target scopes with full FK UUID remapping and projection recalculation";

  registerV1CustomRouteMetadata(app, {
    method: "POST",
    path: "/restore/commit",
    fullPath: commitFullPath,
    scope: "admin:workspace",
    authMode: "session_only",
    capability: "export",
    idempotent: false,
    requestContentType: "multipart/form-data",
    bodySchema: RestoreCommitFieldsSchema,
    responseSchema: RestorePlanSchema,
    responseContentType: "application/json",
    summary: commitSummary,
    tags: ["export", "workspace"],
  });

  app.route({
    method: "POST",
    url: commitFullPath,
    config: {
      v1OpenApi: {
        method: "POST",
        fullPath: commitFullPath,
        scope: "admin:workspace",
        authMode: "session_only",
        capability: "export",
        idempotent: false,
        requestContentType: "multipart/form-data",
        bodySchema: RestoreCommitFieldsSchema,
        responseSchema: RestorePlanSchema,
        responseContentType: "application/json",
        summary: commitSummary,
        tags: ["export", "workspace"],
      },
    },
    handler: async (request, reply) => {
      reply.header("x-request-id", request.id);

      const ctx = await authorize(request, "admin:workspace", {
        requireSessionOnly: true,
      });
      rejectForeignScopeOverride(request.query);
      assertNoForbiddenCardKeys(request.query);

      const v1Runtime = getV1RuntimeContext(app);
      const grant = v1Runtime.entitlementProvider
        ? await assertWorkspaceWritable(
            ctx.workspace_id,
            v1Runtime.entitlementProvider,
            v1Runtime.now ? new Date(v1Runtime.now()) : undefined,
          )
        : null;

      const verifiedEpoch = await requireFreshExport(request, ctx, {
        ...(options.bootstrapDb ? { bootstrapDb: options.bootstrapDb } : {}),
        auditAction: AUDIT_ACTIONS.RESTORE_COMMIT,
      });

      try {
        const upload = await parseRestoreMultipartUpload(request, {
          requireDigest: true,
          maxArchiveBytes: limits.maxArchiveBytes,
        });

        const resolvedBootstrapDb =
          options.bootstrapDb ?? v1Runtime.bootstrapDb;

        const committed = await withLockedAccountStorageBudget(
          {
            ...(resolvedBootstrapDb
              ? { bootstrapDb: resolvedBootstrapDb }
              : {}),
            ...(grant?.ownerUserId ? { ownerUserId: grant.ownerUserId } : {}),
            limitBytes: grant?.limits.storageBytes ?? null,
          },
          (storageQuotaBudget) =>
            withScope(
              ctx,
              (tx) =>
                restoreArchive(tx, ctx, upload.zip, upload.digest!, {
                  ...(options.restoreOptions ?? {}),
                  ...(options.scopePool ? { pool: options.scopePool } : {}),
                  ...(options.bootstrapDb
                    ? { bootstrapDb: options.bootstrapDb }
                    : {}),
                  ...(options.useBootstrapPool !== undefined
                    ? { useBootstrapPool: options.useBootstrapPool }
                    : {}),
                  expectedEpoch: verifiedEpoch,
                  includePrivate: upload.includePrivate,
                  includeShared: upload.includeShared,
                  ...(storageQuotaBudget !== null
                    ? { storageQuotaBudget }
                    : {}),
                  ...(options.keyring ? { keyring: options.keyring } : {}),
                  ...(options.documentStorage
                    ? { documentStorage: options.documentStorage }
                    : {}),
                }),
              {
                ...(options.scopePool ? { pool: options.scopePool } : {}),
                expectedEpoch: verifiedEpoch,
              },
            ),
        );

        await safeAuditRestore(options, request, {
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.RESTORE_COMMIT,
          result: "success",
        });

        const validated: RestorePlanDto = validateOutput(
          RestorePlanSchema,
          committed,
        );
        return reply.code(200).send(validated);
      } catch (err) {
        await safeAuditRestore(options, request, {
          actor: ctx.user_id,
          action:
            err instanceof ForbiddenError &&
            err.code === "MEMBERSHIP_EPOCH_CHANGED"
              ? AUDIT_ACTIONS.RESTORE_ABORTED
              : AUDIT_ACTIONS.RESTORE_COMMIT,
          result:
            err instanceof DomainError && err.statusCode < 500
              ? "denied"
              : "error",
        });
        throw err;
      }
    },
  });
}

export const EMERGENCY_BUNDLE_IMPORT_MAX_BYTES = 10 * 1024 * 1024;
export const EMERGENCY_BUNDLE_IMPORT_MAX_ITEMS = 500;

const ALLOWED_EMERGENCY_BUNDLE_JSON_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "version",
  "asOf",
  "generatedAt",
  "view",
  "amounts",
  "locationsIncluded",
  "addressesIncluded",
  "items",
  "inventory",
  "secretDetectionLimitationNote",
]);

export interface ValidatedEmergencyBundleImport {
  readonly version: "emergency-vault.v1";
  readonly items: readonly VaultItem[];
}

/**
 * M3v2-52: Re-validates decrypted `emergency-vault.json` before any import into
 * Tresorium so tampering, unknown top-level/item fields, or injected secrets
 * in an offline bundle are rejected with HTTP 422 (`ValidationError`).
 */
export function validateEmergencyBundleImportJson(
  raw: string | Uint8Array,
): ValidatedEmergencyBundleImport {
  let text: string;
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > EMERGENCY_BUNDLE_IMPORT_MAX_BYTES) {
      throw new ValidationError("Emergency bundle JSON exceeds maximum size", {
        code: "VAULT_IMPORT_TOO_LARGE",
      });
    }
    text = raw;
  } else {
    if (raw.byteLength > EMERGENCY_BUNDLE_IMPORT_MAX_BYTES) {
      throw new ValidationError("Emergency bundle JSON exceeds maximum size", {
        code: "VAULT_IMPORT_TOO_LARGE",
      });
    }
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      throw new ValidationError("Emergency bundle JSON must be valid UTF-8", {
        code: "VAULT_IMPORT_INVALID_UTF8",
      });
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError("Emergency bundle JSON is malformed", {
      code: "VAULT_IMPORT_INVALID_JSON",
    });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError("Emergency bundle payload must be a JSON object", {
      code: "VAULT_IMPORT_INVALID_PAYLOAD",
    });
  }

  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_EMERGENCY_BUNDLE_JSON_TOP_LEVEL_KEYS.has(key)) {
      throw new ValidationError(
        `Unknown top-level field '${key.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64)}' is not allowed in emergency-vault.json`,
        { code: "UNKNOWN_FIELD" },
      );
    }
  }

  if (record.version !== "emergency-vault.v1") {
    throw new ValidationError(
      'Unsupported Emergency Vault bundle JSON version (expected "emergency-vault.v1")',
      { code: "VAULT_IMPORT_UNSUPPORTED_VERSION" },
    );
  }

  if (!Array.isArray(record.items)) {
    throw new ValidationError("Emergency bundle JSON must contain an items array", {
      code: "VAULT_IMPORT_MISSING_ITEMS",
    });
  }

  if (record.items.length > EMERGENCY_BUNDLE_IMPORT_MAX_ITEMS) {
    throw new ValidationError("Emergency bundle JSON contains too many items", {
      code: "VAULT_IMPORT_TOO_MANY_ITEMS",
    });
  }

  const validatedItems: VaultItem[] = [];
  for (const rawItem of record.items) {
    validatedItems.push(validateVaultItem(rawItem));
  }

  return {
    version: "emergency-vault.v1",
    items: validatedItems,
  };
}
