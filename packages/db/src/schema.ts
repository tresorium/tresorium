import type {
  AccountKind,
  AppraisalMethod,
  AssetCostKind,
  BasketUnit,
  ContractDecision,
  ContractKind,
  ContractNoticeUnit,
  ContractPaymentCadence,
  ContractReminderKind,
  ContractReminderStatus,
  ContractSuggestionSource,
  ContributionKind,
  ContributionParty,
  CryptoChain,
  CryptoManualChain,
  CryptoReconciliationChoice,
  Currency,
  DueState,
  EffectKind,
  EmergencySection,
  EnergyCarrier,
  InstrumentKind,
  LoanKind,
  LoanScheduleMode,
  LotMatchKind,
  LotRunReason,
  MembershipStatus,
  MetalForm,
  ModuleKey,
  OkiAccountForm,
  OkiCashEventKind,
  OkiCashKind,
  OkiGroup,
  OkiStatementKind,
  OkiValuationBasis,
  OpeningState,
  PaymentMethodKind,
  PersonalLoanKind,
  PortfolioAssetClass,
  PortfolioTaxWrapper,
  PostingKind,
  PreciousMetalCode,
  ProjectLifecycleStatus,
  ProjectPartKind,
  PropertyAssetKind,
  QuoteBasis,
  ReserveKind,
  Role,
  TradeKind,
  TradeStatus,
  Usage,
  Visibility,
  WorkspaceKind,
} from "@tresorium/core";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  char,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export type KeyVersionStatus = "active" | "retired";
export type RulePackEntryStateDb = "active" | "disabled" | "detached";
export type TransactionStatus = "posted" | "voided";
export type FxMode = "ledger" | "tax" | "live";
export type MarketGapStatus =
  | "pending"
  | "resolved"
  | "entitlement_denied"
  | "unavailable";
export type MarketGapKind = "fx" | "market";
export type ValuationRunState =
  | "pending"
  | "running"
  | "ready"
  | "published"
  | "superseded"
  | "failed"
  | "aborted";
export type CategoryKind = "expense" | "income" | "transfer";
export type TransferPairStatus = "proposed" | "confirmed" | "rejected";
export type ImportBatchFormat = "csv" | "xlsx" | "mt940" | "camt053" | "ofx";
export type ImportBatchStatus =
  | "preview"
  | "committed"
  | "expired"
  | "failed"
  | "reversed"
  | "partially_reversed";
export type ImportRollbackMode = "full" | "safe";
export type ImportRowDecision =
  | "import"
  | "duplicate"
  | "conflict"
  | "skip"
  | "error";
export type MappingTemplateFormat = "csv" | "xlsx";
export type BudgetPeriodKind = "monthly" | "quarterly" | "yearly" | "custom";
export type SettlementCleanupStatus = "pending" | "completed" | "failed";
export type JobOutboxStatus =
  | "pending"
  | "dispatched"
  | "running"
  | "retry"
  | "completed"
  | "cancelled"
  | "dead_letter";
export type BankProviderKind = "enable_banking";
export type MarketProviderKind = "twelvedata" | "coingecko" | "metalpriceapi";
export type MarketProviderTier = "free" | "demo" | "paid" | "pro";
export type BankPsuType = "personal" | "business";
export type BankConnectionStatus =
  | "active"
  | "revoking"
  | "revoked"
  | "expired"
  | "error";
export type SubscriptionCadence = "weekly" | "monthly" | "quarterly" | "yearly";
export type SubscriptionStatus = "active" | "paused" | "cancelled";
export type SubscriptionSource = "manual" | "detected";
export type SubscriptionAlertKind = "subscription_renewal" | "card_expiry";
export type SubscriptionAlertStatus = "pending" | "sent" | "cancelled";
export type ScheduledFlowKind = "income" | "expense";
export type ScheduledFlowCadence = "once" | "monthly" | "quarterly" | "yearly";
export type ScheduledFlowStatus = "active" | "paused" | "completed";
export type GoalFundingMode = "envelope" | "dedicated_account";
export type DocumentType = "receipt" | "invoice" | "bill";
export type DocumentMimeType = "image/webp" | "application/pdf";
export type DocumentStatus = "pending" | "ready" | "revoked" | "deleted";
export type DocumentStorageBackend = "disk" | "s3";
export type DocumentWarrantyKind = "warranty" | "statutory";
export type DocumentWarrantyAlertStatus =
  | "active"
  | "acknowledged"
  | "cancelled";
export type AiProviderMode = "disabled" | "cloud_byok" | "local_operator";
export type AiCloudProvider =
  | "openai"
  | "anthropic"
  | "gemini"
  | "openai_compatible";
export type AiCloudProtocolProfile =
  | "openai_responses"
  | "openai_chat_completions"
  | "anthropic_messages"
  | "gemini_generate_content";
export type AiDraftKind =
  | "receipt_ocr"
  | "category_suggestion"
  | "bank_pdf_preview";
export type AiDraftStatus = "pending" | "approved" | "rejected" | "expired";
export type DocumentStagingState = "staged" | "committed";
export type AiProposalSourceMode =
  | "assistant_llm"
  | "local_command"
  | "local_quick_action"
  | "chat_receipt"
  | "mcp_external";
export type AiProposalKind =
  | "propose_rule"
  | "propose_budget"
  | "propose_goal"
  | "propose_transaction"
  | "propose_transaction_update"
  | "propose_receipt_commit"
  | "propose_refresh_free_quotes"
  | "propose_account"
  | "propose_account_archive"
  | "propose_category"
  | "propose_tag"
  | "propose_subscription"
  | "propose_subscription_update"
  | "propose_contract"
  | "propose_contract_update"
  | "propose_project"
  | "propose_personal_loan"
  | "propose_household_settlement"
  | "propose_inbox_book"
  | "propose_manual_valuation"
  | "propose_crypto_holding"
  | "propose_metal_holding"
  | "propose_bond_lot"
  | "propose_portfolio_trade"
  | "propose_property_asset"
  | "propose_asset_cost"
  | "propose_business_cost"
  | "propose_budget_update"
  | "propose_goal_update"
  | "propose_rule_update"
  | "propose_workspace_modules";
export type AiProposalStatus = "pending" | "applying" | "approved" | "rejected";
export type CryptoAddressReconcileStatus =
  | "aligned"
  | "conflict"
  | "resolved"
  | "pending_observation";
export type CryptoManualSource = "manual" | "exchange_csv";
export type CryptoManualTradeKind =
  | "buy"
  | "sell"
  | "deposit"
  | "withdrawal"
  | "fee";
export type InboxEventState =
  | "pending"
  | "accepted"
  | "matched"
  | "review_required"
  | "rejected"
  | "expired";
export type InboxBookingReconciliationState =
  | "awaiting_bank"
  | "matched"
  | "review_required";
export type BookingConfirmationState =
  | "confirmed"
  | "review_required"
  | "dismissed";
export type PersonalSettlementKindDb = "bank" | "cash" | "offset" | "write_off";
export type PersonalSettlementSurplusActionDb = "separate" | "return";

const bytea = customType<{
  data: Buffer;
  driverData: Buffer | Uint8Array;
}>({
  dataType() {
    return "bytea";
  },
  fromDriver(value: Buffer | Uint8Array): Buffer {
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  },
  toDriver(value: Buffer): Buffer {
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  },
});

const tsvector = customType<{
  data: string;
  driverData: string;
}>({
  dataType() {
    return "tsvector";
  },
});

export const schemaMigrations = pgTable(
  "schema_migrations",
  {
    version: integer("version").primaryKey(),
    name: text("name").notNull(),
    checksum: text("checksum").notNull(),
    appliedAt: timestamp("applied_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("schema_migrations_version_check", sql`${table.version} > 0`),
  ],
);

export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    kind: text("kind").$type<WorkspaceKind>().notNull().default("personal"),
    name: text("name").notNull().default(""),
    taxId: text("tax_id"),
    baseCurrency: text("base_currency")
      .$type<Currency>()
      .notNull()
      .default("PLN"),
    timezone: text("timezone").notNull().default("Europe/Warsaw"),
    country: text("country").notNull().default("PL"),
    enabledModules: jsonb("enabled_modules")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    uiPreferences: jsonb("ui_preferences")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    personalOwnerUserId: uuid("personal_owner_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("workspaces_personal_owner_user_id_unique").on(
      table.personalOwnerUserId,
    ),
    check(
      "workspaces_kind_check",
      sql`${table.kind} IN ('personal', 'household', 'business')`,
    ),
    check(
      "workspaces_tax_id_kind_check",
      sql`${table.taxId} IS NULL OR ${table.kind} = 'business'`,
    ),
    check(
      "workspaces_tax_id_length_check",
      sql`${table.taxId} IS NULL OR (length(btrim(${table.taxId})) BETWEEN 1 AND 64 AND ${table.taxId} !~ E'[\\x00-\\x1F\\x7F]')`,
    ),
    check("workspaces_name_check", sql`length(${table.name}) <= 120`),
    check(
      "workspaces_base_currency_check",
      sql`${table.baseCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "workspaces_timezone_check",
      sql`length(btrim(${table.timezone})) > 0`,
    ),
    check("workspaces_country_check", sql`${table.country} ~ '^[A-Z]{2}$'`),
    check(
      "workspaces_enabled_modules_is_array",
      sql`jsonb_typeof(${table.enabledModules}) = 'array'`,
    ),
    check(
      "workspaces_ui_preferences_is_object",
      sql`jsonb_typeof(${table.uiPreferences}) = 'object'`,
    ),
    check("workspaces_revision_check", sql`${table.revision} >= 1`),
    check(
      "workspaces_personal_owner_kind_check",
      sql`${table.personalOwnerUserId} IS NULL OR ${table.kind} = 'personal'`,
    ),
  ],
);

export const memberships = pgTable(
  "memberships",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    userId: uuid("user_id").notNull(),
    role: text("role").$type<Role>().notNull(),
    status: text("status")
      .$type<MembershipStatus>()
      .notNull()
      .default("active"),
    epoch: bigint("epoch", { mode: "bigint" }).notNull().default(1n),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    index("memberships_user_workspace_idx").on(table.userId, table.workspaceId),
    index("memberships_active_workspace_user_idx")
      .on(table.workspaceId, table.userId)
      .where(sql`${table.status} = 'active'`),
    index("memberships_active_user_workspace_idx")
      .on(table.userId, table.workspaceId)
      .where(sql`${table.status} = 'active'`),
    check(
      "memberships_role_check",
      sql`${table.role} IN ('owner', 'member', 'viewer')`,
    ),
    check(
      "memberships_status_check",
      sql`${table.status} IN ('active', 'invited', 'revoked')`,
    ),
    check("memberships_epoch_check", sql`${table.epoch} >= 1`),
  ],
);

export const scopes = pgTable(
  "scopes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("scopes_workspace_id_id_unique").on(table.workspaceId, table.id),
    unique("scopes_workspace_id_id_owner_visibility_unique").on(
      table.workspaceId,
      table.id,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("scopes_one_shared_per_workspace_uidx")
      .on(table.workspaceId)
      .where(sql`${table.visibility} = 'shared'`),
    uniqueIndex("scopes_one_private_per_user_workspace_uidx")
      .on(table.workspaceId, table.ownerUserId)
      .where(sql`${table.visibility} = 'private'`),
    check(
      "scopes_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("scopes_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const keyVersions = pgTable(
  "key_versions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    dekVersion: integer("dek_version").notNull(),
    kekVersion: integer("kek_version").notNull(),
    wrappedDek: bytea("wrapped_dek").notNull(),
    wrapNonce: bytea("wrap_nonce").notNull(),
    wrapTag: bytea("wrap_tag").notNull(),
    status: text("status")
      .$type<KeyVersionStatus>()
      .notNull()
      .default("active"),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("key_versions_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("key_versions_ws_scope_dek_version_unique").on(
      table.workspaceId,
      table.scopeId,
      table.dekVersion,
    ),
    unique("key_versions_kek_version_wrap_nonce_unique").on(
      table.kekVersion,
      table.wrapNonce,
    ),
    foreignKey({
      name: "key_versions_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    uniqueIndex("key_versions_one_active_per_scope_uidx")
      .on(table.workspaceId, table.scopeId)
      .where(sql`${table.status} = 'active'`),
    index("key_versions_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("key_versions_kek_version_id_idx").on(table.kekVersion, table.id),
    check(
      "key_versions_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("key_versions_dek_version_check", sql`${table.dekVersion} >= 1`),
    check("key_versions_kek_version_check", sql`${table.kekVersion} >= 1`),
    check(
      "key_versions_wrapped_dek_length_check",
      sql`octet_length(${table.wrappedDek}) = 32`,
    ),
    check(
      "key_versions_wrap_nonce_length_check",
      sql`octet_length(${table.wrapNonce}) = 12`,
    ),
    check(
      "key_versions_wrap_tag_length_check",
      sql`octet_length(${table.wrapTag}) = 16`,
    ),
    check(
      "key_versions_status_check",
      sql`${table.status} IN ('active', 'retired')`,
    ),
    check("key_versions_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    actorUserId: uuid("actor_user_id").notNull(),
    operation: text("operation").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payloadHash: text("payload_hash").notNull(),
    statusCode: integer("status_code"),
    responseBody: jsonb("response_body"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    unique("idempotency_keys_ws_actor_op_key_unique").on(
      table.workspaceId,
      table.actorUserId,
      table.operation,
      table.idempotencyKey,
    ),
    index("idempotency_keys_expires_at_idx").on(table.expiresAt),
    index("idempotency_keys_ws_actor_idx").on(
      table.workspaceId,
      table.actorUserId,
    ),
    check(
      "idempotency_keys_operation_check",
      sql`length(btrim(${table.operation})) > 0 AND length(${table.operation}) <= 128`,
    ),
    check(
      "idempotency_keys_key_check",
      sql`length(btrim(${table.idempotencyKey})) > 0 AND length(${table.idempotencyKey}) <= 256`,
    ),
    check(
      "idempotency_keys_payload_hash_hex_check",
      sql`${table.payloadHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "idempotency_keys_status_code_check",
      sql`${table.statusCode} IS NULL OR (${table.statusCode} >= 100 AND ${table.statusCode} <= 599)`,
    ),
    check(
      "idempotency_keys_expires_after_created_check",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
);

export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<AccountKind>().notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    parentAccountId: uuid("parent_account_id"),
    openingBalanceMinor: bigint("opening_balance_minor", { mode: "bigint" })
      .notNull()
      .default(0n),
    openingBalanceOn: date("opening_balance_on", { mode: "string" }).notNull(),
    openingState: text("opening_state")
      .$type<OpeningState>()
      .notNull()
      .default("known"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("accounts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("accounts_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "accounts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "accounts_parent_account_fk",
      columns: [table.workspaceId, table.scopeId, table.parentAccountId],
      foreignColumns: [table.workspaceId, table.scopeId, table.id],
    }).onDelete("restrict"),
    index("accounts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("accounts_ws_scope_parent_idx")
      .on(table.workspaceId, table.scopeId, table.parentAccountId)
      .where(sql`${table.parentAccountId} IS NOT NULL`),
    index("accounts_ws_scope_active_idx")
      .on(table.workspaceId, table.scopeId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    check(
      "accounts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "accounts_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check(
      "accounts_kind_check",
      sql`${table.kind} IN ('checking', 'savings', 'cash', 'credit', 'payment', 'subaccount')`,
    ),
    check("accounts_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      "accounts_no_self_parent_check",
      sql`${table.parentAccountId} IS NULL OR ${table.parentAccountId} <> ${table.id}`,
    ),
    check("accounts_revision_check", sql`${table.revision} >= 1`),
    check(
      "accounts_opening_state_check",
      sql`${table.openingState} IN ('known', 'unknown')`,
    ),
    check(
      "accounts_opening_unknown_zero_check",
      sql`${table.openingState} = 'known' OR ${table.openingBalanceMinor} = 0`,
    ),
  ],
);

export const fxSnapshots = pgTable(
  "fx_snapshots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    source: text("source").notNull(),
    tableNumber: text("table_number"),
    effectiveDay: date("effective_day", { mode: "string" }).notNull(),
    requestedDay: date("requested_day", { mode: "string" }).notNull(),
    mode: text("mode").$type<FxMode>().notNull(),
    basis: text("basis").$type<QuoteBasis>().notNull(),
    fromCurrency: text("from_currency").$type<Currency>().notNull(),
    toCurrency: text("to_currency").$type<Currency>().notNull(),
    rateN: numeric("rate_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    rateD: numeric("rate_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    sourceMinor: bigint("source_minor", { mode: "bigint" }).notNull(),
    baseMinor: bigint("base_minor", { mode: "bigint" }).notNull(),
    quotedAt: timestamp("quoted_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("fx_snapshots_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "fx_snapshots_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("fx_snapshots_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("fx_snapshots_ws_scope_requested_idx").on(
      table.workspaceId,
      table.scopeId,
      table.requestedDay,
      table.id,
    ),
    check(
      "fx_snapshots_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "fx_snapshots_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 64`,
    ),
    check(
      "fx_snapshots_table_number_check",
      sql`${table.tableNumber} IS NULL OR length(btrim(${table.tableNumber})) BETWEEN 1 AND 64`,
    ),
    check(
      "fx_snapshots_mode_check",
      sql`${table.mode} IN ('ledger', 'tax', 'live')`,
    ),
    check(
      "fx_snapshots_basis_check",
      sql`${table.basis} IN ('raw', 'adjusted', 'fixing')`,
    ),
    check(
      "fx_snapshots_from_currency_check",
      sql`${table.fromCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "fx_snapshots_to_currency_check",
      sql`${table.toCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check("fx_snapshots_rate_n_check", sql`${table.rateN} > 0`),
    check("fx_snapshots_rate_d_check", sql`${table.rateD} > 0`),
    check("fx_snapshots_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const categories = pgTable(
  "categories",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<CategoryKind>().notNull(),
    parentCategoryId: uuid("parent_category_id"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("categories_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "categories_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "categories_parent_category_fk",
      columns: [table.workspaceId, table.scopeId, table.parentCategoryId],
      foreignColumns: [table.workspaceId, table.scopeId, table.id],
    }).onDelete("restrict"),
    index("categories_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("categories_ws_scope_parent_idx")
      .on(table.workspaceId, table.scopeId, table.parentCategoryId)
      .where(sql`${table.parentCategoryId} IS NOT NULL`),
    index("categories_ws_scope_active_idx")
      .on(table.workspaceId, table.scopeId, table.kind, table.name, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    check(
      "categories_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "categories_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 80`,
    ),
    check(
      "categories_kind_check",
      sql`${table.kind} IN ('expense', 'income', 'transfer')`,
    ),
    check(
      "categories_no_self_parent_check",
      sql`${table.parentCategoryId} IS NULL OR ${table.parentCategoryId} <> ${table.id}`,
    ),
    check("categories_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const paymentMethods = pgTable(
  "payment_methods",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    accountId: uuid("account_id").notNull(),
    holderUserId: uuid("holder_user_id").notNull(),
    label: text("label").notNull(),
    kind: text("kind").$type<PaymentMethodKind>().notNull(),
    last4: text("last4"),
    expiryMonth: text("expiry_month"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("payment_methods_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("payment_methods_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "payment_methods_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "payment_methods_account_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.accountId,
      ],
      foreignColumns: [
        accounts.workspaceId,
        accounts.scopeId,
        accounts.ownerUserId,
        accounts.visibility,
        accounts.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "payment_methods_holder_fk",
      columns: [table.workspaceId, table.holderUserId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }).onDelete("restrict"),
    index("payment_methods_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("payment_methods_ws_scope_account_idx").on(
      table.workspaceId,
      table.scopeId,
      table.accountId,
    ),
    index("payment_methods_ws_holder_idx").on(
      table.workspaceId,
      table.holderUserId,
    ),
    index("payment_methods_ws_scope_active_idx")
      .on(table.workspaceId, table.scopeId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    index("payment_methods_expiry_idx")
      .on(table.workspaceId, table.scopeId, table.expiryMonth)
      .where(
        sql`${table.archivedAt} IS NULL AND ${table.expiryMonth} IS NOT NULL`,
      ),
    check(
      "payment_methods_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "payment_methods_label_check",
      sql`length(btrim(${table.label})) BETWEEN 1 AND 120`,
    ),
    check(
      "payment_methods_kind_check",
      sql`${table.kind} IN ('physical', 'virtual', 'apple_pay', 'google_pay', 'paypal', 'standing_order')`,
    ),
    check(
      "payment_methods_last4_ascii_check",
      sql`${table.last4} IS NULL OR ${table.last4} ~ '^[0-9]{4}$'`,
    ),
    check(
      "payment_methods_expiry_month_check",
      sql`${table.expiryMonth} IS NULL OR ${table.expiryMonth} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
    ),
    check(
      "payment_methods_private_holder_check",
      sql`${table.visibility} <> 'private' OR ${table.holderUserId} = ${table.ownerUserId}`,
    ),
    check(
      "payment_methods_card_last4_required_check",
      sql`${table.kind} NOT IN ('physical', 'virtual') OR ${table.last4} IS NOT NULL`,
    ),
    check("payment_methods_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const transactions = pgTable(
  "transactions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    accountId: uuid("account_id").notNull(),
    bookedOn: date("booked_on", { mode: "string" }).notNull(),
    occurredOn: date("occurred_on", { mode: "string" }),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    baseAmountMinor: bigint("base_amount_minor", { mode: "bigint" }),
    baseCurrency: text("base_currency").$type<Currency>(),
    fxSnapshotId: uuid("fx_snapshot_id"),
    payee: text("payee").notNull().default(""),
    title: text("title").notNull().default(""),
    categoryId: uuid("category_id"),
    paymentMethodId: uuid("payment_method_id"),
    source: text("source").notNull().default("manual"),
    sourceId: text("source_id"),
    fingerprint: text("fingerprint"),
    status: text("status")
      .$type<TransactionStatus>()
      .notNull()
      .default("posted"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    taxDeductiblePctBps: integer("tax_deductible_pct_bps"),
    costCenter: text("cost_center"),
    postingKind: text("posting_kind")
      .$type<PostingKind>()
      .notNull()
      .default("ordinary"),
    adjustmentReason: text("adjustment_reason"),
    ownerTransfer: boolean("owner_transfer").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("transactions_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "transactions_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "transactions_account_fk",
      columns: [table.workspaceId, table.scopeId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.scopeId, accounts.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "transactions_fx_snapshot_fk",
      columns: [table.workspaceId, table.scopeId, table.fxSnapshotId],
      foreignColumns: [
        fxSnapshots.workspaceId,
        fxSnapshots.scopeId,
        fxSnapshots.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "transactions_category_fk",
      columns: [table.workspaceId, table.scopeId, table.categoryId],
      foreignColumns: [categories.workspaceId, categories.scopeId, categories.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "transactions_payment_method_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.paymentMethodId,
      ],
      foreignColumns: [
        paymentMethods.workspaceId,
        paymentMethods.scopeId,
        paymentMethods.ownerUserId,
        paymentMethods.visibility,
        paymentMethods.id,
      ],
    }).onDelete("restrict"),
    index("transactions_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("transactions_ws_scope_fx_snapshot_idx")
      .on(table.workspaceId, table.scopeId, table.fxSnapshotId)
      .where(sql`${table.fxSnapshotId} IS NOT NULL`),
    index("transactions_ws_scope_category_idx")
      .on(table.workspaceId, table.scopeId, table.categoryId)
      .where(sql`${table.categoryId} IS NOT NULL`),
    index("transactions_ws_scope_payment_method_idx")
      .on(table.workspaceId, table.scopeId, table.paymentMethodId)
      .where(sql`${table.paymentMethodId} IS NOT NULL`),
    index("transactions_ws_scope_booked_id_desc_idx").on(
      table.workspaceId,
      table.scopeId,
      table.bookedOn,
      table.id,
    ),
    index("transactions_ws_scope_account_booked_id_idx").on(
      table.workspaceId,
      table.scopeId,
      table.accountId,
      table.bookedOn,
      table.id,
    ),
    uniqueIndex("transactions_ws_scope_account_source_id_uidx")
      .on(table.workspaceId, table.scopeId, table.accountId, table.sourceId)
      .where(sql`${table.sourceId} IS NOT NULL`),
    index("transactions_ws_scope_account_fingerprint_idx")
      .on(table.workspaceId, table.scopeId, table.accountId, table.fingerprint)
      .where(sql`${table.fingerprint} IS NOT NULL`),
    index("transactions_ws_scope_adjustments_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.accountId,
        table.bookedOn,
        table.id,
      )
      .where(sql`${table.postingKind} = 'balance_adjustment'`),
    index("transactions_ws_scope_owner_transfer_idx")
      .on(table.workspaceId, table.scopeId, table.bookedOn, table.id)
      .where(sql`${table.ownerTransfer} = true`),
    check(
      "transactions_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("transactions_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      "transactions_base_currency_check",
      sql`${table.baseCurrency} IS NULL OR ${table.baseCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "transactions_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 64`,
    ),
    check(
      "transactions_source_id_check",
      sql`${table.sourceId} IS NULL OR length(btrim(${table.sourceId})) BETWEEN 1 AND 256`,
    ),
    check(
      "transactions_fingerprint_check",
      sql`${table.fingerprint} IS NULL OR length(btrim(${table.fingerprint})) BETWEEN 1 AND 128`,
    ),
    check(
      "transactions_status_check",
      sql`${table.status} IN ('posted', 'voided')`,
    ),
    check(
      "transactions_tax_deductible_pct_bps_check",
      sql`${table.taxDeductiblePctBps} IS NULL OR (${table.taxDeductiblePctBps} >= 0 AND ${table.taxDeductiblePctBps} <= 10000)`,
    ),
    check(
      "transactions_cost_center_check",
      sql`${table.costCenter} IS NULL OR length(btrim(${table.costCenter})) <= 120`,
    ),
    check(
      "transactions_posting_kind_check",
      sql`${table.postingKind} IN ('ordinary', 'balance_adjustment')`,
    ),
    check(
      "transactions_owner_transfer_posting_kind_check",
      sql`NOT ${table.ownerTransfer} OR ${table.postingKind} = 'ordinary'`,
    ),
    check(
      "transactions_adjustment_invariants_check",
      sql`(${table.postingKind} = 'ordinary' AND ${table.adjustmentReason} IS NULL) OR (${table.postingKind} = 'balance_adjustment' AND ${table.adjustmentReason} IS NOT NULL AND length(btrim(${table.adjustmentReason})) BETWEEN 1 AND 500 AND ${table.categoryId} IS NULL AND ${table.amountMinor} <> 0 AND ${table.sourceId} IS NULL AND ${table.paymentMethodId} IS NULL AND ${table.fingerprint} IS NULL AND ${table.taxDeductiblePctBps} IS NULL AND ${table.costCenter} IS NULL)`,
    ),
    check("transactions_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const marketQuotes = pgTable(
  "market_quotes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    source: text("source").notNull(),
    tableNumber: text("table_number"),
    licenseTier: text("license_tier").notNull().default("public"),
    instrument: text("instrument").notNull(),
    mic: text("mic").notNull().default(""),
    currency: text("currency").$type<Currency>().notNull(),
    effectiveDay: date("effective_day", { mode: "string" }).notNull(),
    quotedAt: timestamp("quoted_at", { withTimezone: true }).notNull(),
    basis: text("basis").$type<QuoteBasis>().notNull(),
    interval: text("interval").notNull().default("1day"),
    valueN: numeric("value_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    valueD: numeric("value_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    revision: integer("revision").notNull().default(1),
    isCurrent: boolean("is_current").notNull().default(true),
    delayedSeconds: integer("delayed_seconds").notNull().default(0),
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("market_quotes_unique_slot_rev").on(
      table.source,
      table.licenseTier,
      table.instrument,
      table.mic,
      table.currency,
      table.basis,
      table.interval,
      table.quotedAt,
      table.revision,
    ),
    uniqueIndex("market_quotes_current_slot_uidx")
      .on(
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.quotedAt,
      )
      .where(sql`${table.isCurrent} = true`),
    uniqueIndex("market_quotes_eod_revision_uidx")
      .on(
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.effectiveDay,
        table.revision,
      )
      .where(sql`${table.interval} = '1day'`),
    uniqueIndex("market_quotes_eod_current_uidx")
      .on(
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.effectiveDay,
      )
      .where(sql`${table.isCurrent} = true AND ${table.interval} = '1day'`),
    index("market_quotes_inst_ccy_day_desc_idx").on(
      table.instrument,
      table.currency,
      table.effectiveDay,
    ),
    index("market_quotes_cache_lookup_idx")
      .on(
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.effectiveDay,
        table.revision,
      )
      .where(sql`${table.isCurrent} = true`),
    index("market_quotes_spot_lookup_idx")
      .on(
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.quotedAt,
      )
      .where(sql`${table.isCurrent} = true`),
    check(
      "market_quotes_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 64`,
    ),
    check(
      "market_quotes_table_number_check",
      sql`${table.tableNumber} IS NULL OR length(btrim(${table.tableNumber})) BETWEEN 1 AND 64`,
    ),
    check(
      "market_quotes_license_tier_check",
      sql`length(btrim(${table.licenseTier})) BETWEEN 1 AND 64`,
    ),
    check(
      "market_quotes_instrument_check",
      sql`length(btrim(${table.instrument})) BETWEEN 1 AND 64`,
    ),
    check(
      "market_quotes_mic_check",
      sql`${table.mic} = '' OR (${table.mic} = upper(btrim(${table.mic})) AND length(${table.mic}) BETWEEN 2 AND 16)`,
    ),
    check(
      "market_quotes_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "market_quotes_basis_check",
      sql`${table.basis} IN ('raw', 'adjusted', 'fixing')`,
    ),
    check(
      "market_quotes_interval_check",
      sql`${table.interval} = lower(btrim(${table.interval})) AND length(${table.interval}) BETWEEN 1 AND 32`,
    ),
    check("market_quotes_value_n_check", sql`${table.valueN} > 0`),
    check("market_quotes_value_d_check", sql`${table.valueD} > 0`),
    check("market_quotes_revision_check", sql`${table.revision} >= 1`),
    check(
      "market_quotes_delayed_seconds_check",
      sql`${table.delayedSeconds} >= 0`,
    ),
  ],
);

export const marketGaps = pgTable(
  "market_gaps",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    gapKind: text("gap_kind").$type<MarketGapKind>().notNull().default("fx"),
    source: text("source").notNull(),
    fromCurrency: text("from_currency").$type<Currency>(),
    toCurrency: text("to_currency").$type<Currency>(),
    requestedDay: date("requested_day", { mode: "string" }),
    mode: text("mode").$type<FxMode>(),
    licenseTier: text("license_tier").notNull().default("public"),
    instrument: text("instrument"),
    mic: text("mic").notNull().default(""),
    currency: text("currency").$type<Currency>(),
    basis: text("basis").$type<QuoteBasis>(),
    interval: text("interval").notNull().default("1day"),
    rangeFrom: date("range_from", { mode: "string" }),
    rangeTo: date("range_to", { mode: "string" }),
    status: text("status")
      .$type<MarketGapStatus>()
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(1),
    entitlementError: text("entitlement_error"),
    lastError: text("last_error"),
    httpStatus: integer("http_status"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("market_gaps_source_pair_day_mode_unique").on(
      table.source,
      table.fromCurrency,
      table.toCurrency,
      table.requestedDay,
      table.mode,
    ),
    uniqueIndex("market_gaps_market_range_uidx")
      .on(
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.rangeFrom,
        table.rangeTo,
      )
      .where(sql`${table.gapKind} = 'market'`),
    index("market_gaps_pending_lookup_idx")
      .on(table.status, table.requestedDay)
      .where(sql`${table.status} = 'pending'`),
    index("market_gaps_market_lookup_idx")
      .on(
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.status,
        table.rangeFrom,
        table.rangeTo,
      )
      .where(sql`${table.gapKind} = 'market'`),
    check(
      "market_gaps_gap_kind_check",
      sql`${table.gapKind} IN ('fx', 'market')`,
    ),
    check(
      "market_gaps_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 64`,
    ),
    check(
      "market_gaps_from_currency_check",
      sql`${table.fromCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "market_gaps_to_currency_check",
      sql`${table.toCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "market_gaps_mode_check",
      sql`${table.mode} IN ('ledger', 'tax', 'live')`,
    ),
    check(
      "market_gaps_license_tier_check",
      sql`length(btrim(${table.licenseTier})) BETWEEN 1 AND 64`,
    ),
    check(
      "market_gaps_instrument_check",
      sql`${table.instrument} IS NULL OR length(btrim(${table.instrument})) BETWEEN 1 AND 64`,
    ),
    check(
      "market_gaps_mic_check",
      sql`${table.mic} = '' OR (${table.mic} = upper(btrim(${table.mic})) AND length(${table.mic}) BETWEEN 2 AND 16)`,
    ),
    check(
      "market_gaps_currency_check",
      sql`${table.currency} IS NULL OR ${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "market_gaps_basis_check",
      sql`${table.basis} IS NULL OR ${table.basis} IN ('raw', 'adjusted', 'fixing')`,
    ),
    check(
      "market_gaps_interval_check",
      sql`${table.interval} = lower(btrim(${table.interval})) AND length(${table.interval}) BETWEEN 1 AND 32`,
    ),
    check(
      "market_gaps_status_check",
      sql`${table.status} IN ('pending', 'resolved', 'entitlement_denied', 'unavailable')`,
    ),
    check("market_gaps_attempts_check", sql`${table.attempts} >= 1`),
    check(
      "market_gaps_entitlement_error_check",
      sql`${table.entitlementError} IS NULL OR length(${table.entitlementError}) <= 256`,
    ),
    check(
      "market_gaps_last_error_check",
      sql`${table.lastError} IS NULL OR length(${table.lastError}) <= 512`,
    ),
    check(
      "market_gaps_http_status_check",
      sql`${table.httpStatus} IS NULL OR (${table.httpStatus} >= 100 AND ${table.httpStatus} <= 599)`,
    ),
    check(
      "market_gaps_kind_fields_check",
      sql`(${table.gapKind} = 'fx' AND ${table.fromCurrency} IS NOT NULL AND ${table.toCurrency} IS NOT NULL AND ${table.fromCurrency} <> ${table.toCurrency} AND ${table.requestedDay} IS NOT NULL AND ${table.mode} IS NOT NULL) OR (${table.gapKind} = 'market' AND ${table.instrument} IS NOT NULL AND ${table.currency} IS NOT NULL AND ${table.basis} IS NOT NULL AND ${table.rangeFrom} IS NOT NULL AND ${table.rangeTo} IS NOT NULL AND ${table.rangeFrom} <= ${table.rangeTo})`,
    ),
  ],
);

export const marketLeases = pgTable(
  "market_leases",
  {
    leaseKey: text("lease_key").primaryKey(),
    ownerToken: uuid("owner_token").notNull(),
    generation: bigint("generation", { mode: "bigint" }).notNull().default(1n),
    leaseUntil: timestamp("lease_until", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("market_leases_until_idx").on(table.leaseUntil),
    check(
      "market_leases_key_check",
      sql`length(btrim(${table.leaseKey})) BETWEEN 1 AND 512`,
    ),
    check("market_leases_generation_check", sql`${table.generation} >= 1`),
  ],
);

export const macroSeries = pgTable(
  "macro_series",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    country: text("country").notNull(),
    seriesKind: text("series_kind").notNull(),
    period: text("period").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    valueN: numeric("value_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    valueD: numeric("value_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    valueBps: bigint("value_bps", { mode: "bigint" }).notNull(),
    source: text("source").notNull(),
    sourceUrl: text("source_url"),
    sourceSha256: text("source_sha256"),
    revision: integer("revision").notNull().default(1),
    isCurrent: boolean("is_current").notNull().default(true),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("macro_series_country_kind_period_source_rev_unique").on(
      table.country,
      table.seriesKind,
      table.period,
      table.source,
      table.revision,
    ),
    uniqueIndex("macro_series_current_uidx")
      .on(table.country, table.seriesKind, table.period, table.source)
      .where(sql`${table.isCurrent} = true`),
    index("macro_series_lookup_idx").on(
      table.country,
      table.seriesKind,
      table.period,
      table.publishedAt,
      table.effectiveFrom,
      table.revision,
    ),
    check("macro_series_country_check", sql`${table.country} ~ '^[A-Z]{2}$'`),
    check(
      "macro_series_series_kind_check",
      sql`${table.seriesKind} ~ '^[a-z][a-z0-9_]{1,63}$'`,
    ),
    check(
      "macro_series_period_check",
      sql`length(btrim(${table.period})) BETWEEN 4 AND 32`,
    ),
    check("macro_series_value_d_check", sql`${table.valueD} > 0`),
    check(
      "macro_series_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 64`,
    ),
    check(
      "macro_series_source_url_check",
      sql`${table.sourceUrl} IS NULL OR (length(${table.sourceUrl}) <= 512 AND ${table.sourceUrl} ~ '^https://')`,
    ),
    check(
      "macro_series_source_sha256_check",
      sql`${table.sourceSha256} IS NULL OR ${table.sourceSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check("macro_series_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const byokMarketQuotes = pgTable(
  "byok_market_quotes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    byokKeyFingerprint: text("byok_key_fingerprint").notNull(),
    source: text("source").notNull(),
    tableNumber: text("table_number"),
    licenseTier: text("license_tier").notNull().default("byok"),
    instrument: text("instrument").notNull(),
    mic: text("mic").notNull().default(""),
    currency: text("currency").$type<Currency>().notNull(),
    basis: text("basis").$type<QuoteBasis>().notNull(),
    interval: text("interval").notNull().default("1day"),
    effectiveDay: date("effective_day", { mode: "string" }).notNull(),
    quotedAt: timestamp("quoted_at", { withTimezone: true }).notNull(),
    valueN: numeric("value_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    valueD: numeric("value_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    quoteRevision: integer("quote_revision").notNull().default(1),
    isCurrent: boolean("is_current").notNull().default(true),
    delayedSeconds: integer("delayed_seconds").notNull().default(0),
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("byok_market_quotes_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("byok_market_quotes_unique_slot_rev").on(
      table.workspaceId,
      table.scopeId,
      table.byokKeyFingerprint,
      table.source,
      table.licenseTier,
      table.instrument,
      table.mic,
      table.currency,
      table.basis,
      table.interval,
      table.quotedAt,
      table.quoteRevision,
    ),
    foreignKey({
      name: "byok_market_quotes_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("byok_market_quotes_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("byok_market_quotes_current_slot_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.byokKeyFingerprint,
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.quotedAt,
      )
      .where(sql`${table.isCurrent} = true`),
    uniqueIndex("byok_market_quotes_eod_revision_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.byokKeyFingerprint,
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.effectiveDay,
        table.quoteRevision,
      )
      .where(sql`${table.interval} = '1day'`),
    uniqueIndex("byok_market_quotes_eod_current_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.byokKeyFingerprint,
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.effectiveDay,
      )
      .where(sql`${table.isCurrent} = true AND ${table.interval} = '1day'`),
    index("byok_market_quotes_lookup_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.byokKeyFingerprint,
        table.source,
        table.licenseTier,
        table.instrument,
        table.mic,
        table.currency,
        table.basis,
        table.interval,
        table.effectiveDay,
        table.quoteRevision,
      )
      .where(sql`${table.isCurrent} = true`),
    check(
      "byok_market_quotes_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "byok_market_quotes_fingerprint_hex_check",
      sql`${table.byokKeyFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "byok_market_quotes_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 64`,
    ),
    check(
      "byok_market_quotes_table_number_check",
      sql`${table.tableNumber} IS NULL OR length(btrim(${table.tableNumber})) BETWEEN 1 AND 64`,
    ),
    check(
      "byok_market_quotes_license_tier_check",
      sql`length(btrim(${table.licenseTier})) BETWEEN 1 AND 64`,
    ),
    check(
      "byok_market_quotes_instrument_check",
      sql`length(btrim(${table.instrument})) BETWEEN 1 AND 64`,
    ),
    check(
      "byok_market_quotes_mic_check",
      sql`${table.mic} = '' OR (${table.mic} = upper(btrim(${table.mic})) AND length(${table.mic}) BETWEEN 2 AND 16)`,
    ),
    check(
      "byok_market_quotes_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "byok_market_quotes_basis_check",
      sql`${table.basis} IN ('raw', 'adjusted', 'fixing')`,
    ),
    check(
      "byok_market_quotes_interval_check",
      sql`${table.interval} = lower(btrim(${table.interval})) AND length(${table.interval}) BETWEEN 1 AND 32`,
    ),
    check("byok_market_quotes_value_n_check", sql`${table.valueN} > 0`),
    check("byok_market_quotes_value_d_check", sql`${table.valueD} > 0`),
    check(
      "byok_market_quotes_quote_revision_check",
      sql`${table.quoteRevision} >= 1`,
    ),
    check(
      "byok_market_quotes_delayed_seconds_check",
      sql`${table.delayedSeconds} >= 0`,
    ),
    check("byok_market_quotes_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const byokMarketGaps = pgTable(
  "byok_market_gaps",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    byokKeyFingerprint: text("byok_key_fingerprint").notNull(),
    source: text("source").notNull(),
    licenseTier: text("license_tier").notNull().default("byok"),
    instrument: text("instrument").notNull(),
    mic: text("mic").notNull().default(""),
    currency: text("currency").$type<Currency>().notNull(),
    basis: text("basis").$type<QuoteBasis>().notNull(),
    interval: text("interval").notNull().default("1day"),
    rangeFrom: date("range_from", { mode: "string" }).notNull(),
    rangeTo: date("range_to", { mode: "string" }).notNull(),
    status: text("status")
      .$type<MarketGapStatus>()
      .notNull()
      .default("resolved"),
    attempts: integer("attempts").notNull().default(1),
    entitlementError: text("entitlement_error"),
    lastError: text("last_error"),
    httpStatus: integer("http_status"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("byok_market_gaps_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("byok_market_gaps_unique_range").on(
      table.workspaceId,
      table.scopeId,
      table.byokKeyFingerprint,
      table.source,
      table.licenseTier,
      table.instrument,
      table.mic,
      table.currency,
      table.basis,
      table.interval,
      table.rangeFrom,
      table.rangeTo,
    ),
    foreignKey({
      name: "byok_market_gaps_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("byok_market_gaps_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("byok_market_gaps_lookup_idx").on(
      table.workspaceId,
      table.scopeId,
      table.byokKeyFingerprint,
      table.source,
      table.licenseTier,
      table.instrument,
      table.mic,
      table.currency,
      table.basis,
      table.interval,
      table.status,
      table.rangeFrom,
      table.rangeTo,
    ),
    check(
      "byok_market_gaps_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "byok_market_gaps_fingerprint_hex_check",
      sql`${table.byokKeyFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "byok_market_gaps_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 64`,
    ),
    check(
      "byok_market_gaps_license_tier_check",
      sql`length(btrim(${table.licenseTier})) BETWEEN 1 AND 64`,
    ),
    check(
      "byok_market_gaps_instrument_check",
      sql`length(btrim(${table.instrument})) BETWEEN 1 AND 64`,
    ),
    check(
      "byok_market_gaps_mic_check",
      sql`${table.mic} = '' OR (${table.mic} = upper(btrim(${table.mic})) AND length(${table.mic}) BETWEEN 2 AND 16)`,
    ),
    check(
      "byok_market_gaps_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "byok_market_gaps_basis_check",
      sql`${table.basis} IN ('raw', 'adjusted', 'fixing')`,
    ),
    check(
      "byok_market_gaps_interval_check",
      sql`${table.interval} = lower(btrim(${table.interval})) AND length(${table.interval}) BETWEEN 1 AND 32`,
    ),
    check(
      "byok_market_gaps_range_order_check",
      sql`${table.rangeFrom} <= ${table.rangeTo}`,
    ),
    check(
      "byok_market_gaps_status_check",
      sql`${table.status} IN ('pending', 'resolved', 'entitlement_denied', 'unavailable')`,
    ),
    check("byok_market_gaps_attempts_check", sql`${table.attempts} >= 1`),
    check(
      "byok_market_gaps_entitlement_error_check",
      sql`${table.entitlementError} IS NULL OR length(${table.entitlementError}) <= 256`,
    ),
    check(
      "byok_market_gaps_last_error_check",
      sql`${table.lastError} IS NULL OR length(${table.lastError}) <= 512`,
    ),
    check(
      "byok_market_gaps_http_status_check",
      sql`${table.httpStatus} IS NULL OR (${table.httpStatus} >= 100 AND ${table.httpStatus} <= 599)`,
    ),
    check("byok_market_gaps_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const splits = pgTable(
  "splits",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    transactionId: uuid("transaction_id").notNull(),
    position: integer("position").notNull(),
    categoryId: uuid("category_id").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    baseAmountMinor: bigint("base_amount_minor", { mode: "bigint" }).notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("splits_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("splits_ws_scope_tx_position_unique").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
      table.position,
    ),
    unique("splits_ws_scope_tx_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
      table.id,
    ),
    foreignKey({
      name: "splits_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "splits_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "splits_category_fk",
      columns: [table.workspaceId, table.scopeId, table.categoryId],
      foreignColumns: [categories.workspaceId, categories.scopeId, categories.id],
    }).onDelete("restrict"),
    index("splits_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("splits_ws_scope_category_idx").on(
      table.workspaceId,
      table.scopeId,
      table.categoryId,
    ),
    check(
      "splits_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("splits_position_check", sql`${table.position} >= 0`),
    check(
      "splits_note_check",
      sql`${table.note} IS NULL OR length(${table.note}) <= 240`,
    ),
    check("splits_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const transferPairs = pgTable(
  "transfer_pairs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    leftTransactionId: uuid("left_transaction_id").notNull(),
    rightTransactionId: uuid("right_transaction_id").notNull(),
    status: text("status")
      .$type<TransferPairStatus>()
      .notNull()
      .default("confirmed"),
    feeMinor: bigint("fee_minor", { mode: "bigint" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("transfer_pairs_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "transfer_pairs_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "transfer_pairs_left_tx_fk",
      columns: [table.workspaceId, table.scopeId, table.leftTransactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "transfer_pairs_right_tx_fk",
      columns: [table.workspaceId, table.scopeId, table.rightTransactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    index("transfer_pairs_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("transfer_pairs_ws_scope_left_active_uidx")
      .on(table.workspaceId, table.scopeId, table.leftTransactionId)
      .where(sql`${table.status} IN ('proposed', 'confirmed')`),
    uniqueIndex("transfer_pairs_ws_scope_right_active_uidx")
      .on(table.workspaceId, table.scopeId, table.rightTransactionId)
      .where(sql`${table.status} IN ('proposed', 'confirmed')`),
    index("transfer_pairs_ws_scope_status_idx").on(
      table.workspaceId,
      table.scopeId,
      table.status,
      table.createdAt,
      table.id,
    ),
    check(
      "transfer_pairs_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "transfer_pairs_distinct_tx_check",
      sql`${table.leftTransactionId} <> ${table.rightTransactionId}`,
    ),
    check(
      "transfer_pairs_status_check",
      sql`${table.status} IN ('proposed', 'confirmed', 'rejected')`,
    ),
    check("transfer_pairs_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const tags = pgTable(
  "tags",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    color: text("color"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("tags_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "tags_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("tags_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("tags_ws_scope_name_lower_uidx").on(
      table.workspaceId,
      table.scopeId,
      sql`lower(btrim(${table.name}))`,
    ),
    check(
      "tags_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "tags_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 60`,
    ),
    check(
      "tags_color_check",
      sql`${table.color} IS NULL OR length(btrim(${table.color})) BETWEEN 1 AND 32`,
    ),
    check("tags_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const transactionTags = pgTable(
  "transaction_tags",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    transactionId: uuid("transaction_id").notNull(),
    tagId: uuid("tag_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("transaction_tags_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("transaction_tags_ws_scope_tx_tag_unique").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
      table.tagId,
    ),
    foreignKey({
      name: "transaction_tags_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "transaction_tags_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "transaction_tags_tag_fk",
      columns: [table.workspaceId, table.scopeId, table.tagId],
      foreignColumns: [tags.workspaceId, tags.scopeId, tags.id],
    }).onDelete("restrict"),
    index("transaction_tags_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("transaction_tags_ws_scope_tag_idx").on(
      table.workspaceId,
      table.scopeId,
      table.tagId,
      table.transactionId,
    ),
    check(
      "transaction_tags_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("transaction_tags_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const rules = pgTable(
  "rules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    priority: integer("priority").notNull().default(100),
    name: text("name").notNull(),
    filters: jsonb("filters").$type<Record<string, unknown>>().notNull(),
    categoryId: uuid("category_id").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    sourceFingerprint: text("source_fingerprint"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("rules_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "rules_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "rules_category_fk",
      columns: [table.workspaceId, table.scopeId, table.categoryId],
      foreignColumns: [categories.workspaceId, categories.scopeId, categories.id],
    }).onDelete("restrict"),
    index("rules_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("rules_ws_scope_priority_id_idx").on(
      table.workspaceId,
      table.scopeId,
      table.priority,
      table.id,
    ),
    index("rules_ws_scope_category_idx").on(
      table.workspaceId,
      table.scopeId,
      table.categoryId,
    ),
    check(
      "rules_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "rules_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check("rules_filters_check", sql`jsonb_typeof(${table.filters}) = 'object'`),
    check(
      "rules_source_fingerprint_check",
      sql`${table.sourceFingerprint} IS NULL OR length(btrim(${table.sourceFingerprint})) BETWEEN 1 AND 128`,
    ),
    check("rules_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const importBatches = pgTable(
  "import_batches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    accountId: uuid("account_id").notNull(),
    format: text("format").$type<ImportBatchFormat>().notNull(),
    parserId: text("parser_id"),
    inputHash: text("input_hash").notNull(),
    status: text("status")
      .$type<ImportBatchStatus>()
      .notNull()
      .default("preview"),
    rowCount: integer("row_count").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    committedAt: timestamp("committed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("import_batches_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "import_batches_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "import_batches_account_fk",
      columns: [table.workspaceId, table.scopeId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.scopeId, accounts.id],
    }).onDelete("restrict"),
    index("import_batches_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("import_batches_ws_scope_account_created_idx").on(
      table.workspaceId,
      table.scopeId,
      table.accountId,
      table.createdAt,
      table.id,
    ),
    index("import_batches_ws_scope_status_expires_idx").on(
      table.workspaceId,
      table.scopeId,
      table.status,
      table.expiresAt,
    ),
    check(
      "import_batches_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "import_batches_format_check",
      sql`${table.format} IN ('csv', 'xlsx', 'mt940', 'camt053', 'ofx')`,
    ),
    check(
      "import_batches_parser_id_check",
      sql`${table.parserId} IS NULL OR length(btrim(${table.parserId})) BETWEEN 1 AND 120`,
    ),
    check(
      "import_batches_input_hash_check",
      sql`${table.inputHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "import_batches_status_check",
      sql`${table.status} IN ('preview', 'committed', 'expired', 'failed', 'reversed', 'partially_reversed')`,
    ),
    check("import_batches_row_count_check", sql`${table.rowCount} >= 0`),
    check("import_batches_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const importRows = pgTable(
  "import_rows",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    batchId: uuid("batch_id").notNull(),
    rowIndex: integer("row_index").notNull(),
    bookedOn: date("booked_on", { mode: "string" }).notNull(),
    occurredOn: date("occurred_on", { mode: "string" }),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    payee: text("payee").notNull().default(""),
    title: text("title").notNull().default(""),
    sourceId: text("source_id"),
    fingerprint: text("fingerprint").notNull(),
    decision: text("decision")
      .$type<ImportRowDecision>()
      .notNull()
      .default("import"),
    errorCode: text("error_code"),
    transactionId: uuid("transaction_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("import_rows_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("import_rows_ws_scope_batch_row_unique").on(
      table.workspaceId,
      table.scopeId,
      table.batchId,
      table.rowIndex,
    ),
    foreignKey({
      name: "import_rows_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "import_rows_batch_fk",
      columns: [table.workspaceId, table.scopeId, table.batchId],
      foreignColumns: [
        importBatches.workspaceId,
        importBatches.scopeId,
        importBatches.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "import_rows_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    index("import_rows_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("import_rows_ws_scope_tx_idx")
      .on(table.workspaceId, table.scopeId, table.transactionId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    index("import_rows_ws_scope_batch_decision_idx").on(
      table.workspaceId,
      table.scopeId,
      table.batchId,
      table.decision,
      table.rowIndex,
    ),
    check(
      "import_rows_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("import_rows_row_index_check", sql`${table.rowIndex} >= 0`),
    check("import_rows_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      "import_rows_source_id_check",
      sql`${table.sourceId} IS NULL OR length(btrim(${table.sourceId})) BETWEEN 1 AND 256`,
    ),
    check(
      "import_rows_fingerprint_check",
      sql`length(btrim(${table.fingerprint})) BETWEEN 1 AND 128`,
    ),
    check(
      "import_rows_decision_check",
      sql`${table.decision} IN ('import', 'duplicate', 'conflict', 'skip', 'error')`,
    ),
    check(
      "import_rows_error_code_check",
      sql`${table.errorCode} IS NULL OR length(btrim(${table.errorCode})) BETWEEN 1 AND 128`,
    ),
    check("import_rows_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const mappingTemplates = pgTable(
  "mapping_templates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    format: text("format").$type<MappingTemplateFormat>().notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("mapping_templates_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "mapping_templates_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("mapping_templates_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("mapping_templates_ws_scope_name_lower_uidx").on(
      table.workspaceId,
      table.scopeId,
      sql`lower(btrim(${table.name}))`,
    ),
    check(
      "mapping_templates_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "mapping_templates_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check(
      "mapping_templates_format_check",
      sql`${table.format} IN ('csv', 'xlsx')`,
    ),
    check(
      "mapping_templates_config_check",
      sql`jsonb_typeof(${table.config}) = 'object'`,
    ),
    check("mapping_templates_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const budgets = pgTable(
  "budgets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    periodKind: text("period_kind").$type<BudgetPeriodKind>().notNull(),
    limitMinor: bigint("limit_minor", { mode: "bigint" }).notNull(),
    rollover: boolean("rollover").notNull().default(false),
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    endsOn: date("ends_on", { mode: "string" }),
    thresholds: smallint("thresholds")
      .array()
      .notNull()
      .default(sql`ARRAY[80, 100]::smallint[]`),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("budgets_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "budgets_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("budgets_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("budgets_ws_scope_active_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.periodKind,
        table.name,
        table.id,
      )
      .where(sql`${table.archivedAt} IS NULL`),
    check(
      "budgets_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "budgets_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check(
      "budgets_period_kind_check",
      sql`${table.periodKind} IN ('monthly', 'quarterly', 'yearly', 'custom')`,
    ),
    check("budgets_limit_minor_check", sql`${table.limitMinor} > 0`),
    check(
      "budgets_thresholds_check",
      sql`cardinality(${table.thresholds}) BETWEEN 1 AND 2 AND ${table.thresholds} <@ ARRAY[80, 100]::smallint[]`,
    ),
    check(
      "budgets_period_dates_check",
      sql`(${table.periodKind} = 'custom' AND ${table.endsOn} IS NOT NULL AND ${table.endsOn} > ${table.startsOn}) OR (${table.periodKind} <> 'custom' AND (${table.endsOn} IS NULL OR ${table.endsOn} > ${table.startsOn}))`,
    ),
    check("budgets_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const budgetCategories = pgTable(
  "budget_categories",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    budgetId: uuid("budget_id").notNull(),
    categoryId: uuid("category_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("budget_categories_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("budget_categories_ws_scope_budget_category_unique").on(
      table.workspaceId,
      table.scopeId,
      table.budgetId,
      table.categoryId,
    ),
    foreignKey({
      name: "budget_categories_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "budget_categories_budget_fk",
      columns: [table.workspaceId, table.scopeId, table.budgetId],
      foreignColumns: [budgets.workspaceId, budgets.scopeId, budgets.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "budget_categories_category_fk",
      columns: [table.workspaceId, table.scopeId, table.categoryId],
      foreignColumns: [
        categories.workspaceId,
        categories.scopeId,
        categories.id,
      ],
    }).onDelete("restrict"),
    index("budget_categories_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("budget_categories_ws_scope_category_idx").on(
      table.workspaceId,
      table.scopeId,
      table.categoryId,
      table.budgetId,
    ),
    check(
      "budget_categories_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("budget_categories_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const budgetAlerts = pgTable(
  "budget_alerts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    budgetId: uuid("budget_id").notNull(),
    periodKey: text("period_key").notNull(),
    threshold: smallint("threshold").notNull(),
    spentMinor: bigint("spent_minor", { mode: "bigint" }).notNull(),
    effectiveLimitMinor: bigint("effective_limit_minor", {
      mode: "bigint",
    }).notNull(),
    triggeredAt: timestamp("triggered_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("budget_alerts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("budget_alerts_scope_budget_period_threshold_unique").on(
      table.workspaceId,
      table.scopeId,
      table.budgetId,
      table.periodKey,
      table.threshold,
    ),
    foreignKey({
      name: "budget_alerts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "budget_alerts_budget_fk",
      columns: [table.workspaceId, table.scopeId, table.budgetId],
      foreignColumns: [budgets.workspaceId, budgets.scopeId, budgets.id],
    }).onDelete("restrict"),
    index("budget_alerts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("budget_alerts_ws_scope_budget_period_idx").on(
      table.workspaceId,
      table.scopeId,
      table.budgetId,
      table.periodKey,
    ),
    index("budget_alerts_ws_scope_triggered_idx").on(
      table.workspaceId,
      table.scopeId,
      table.triggeredAt,
      table.id,
    ),
    check(
      "budget_alerts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "budget_alerts_period_key_check",
      sql`length(btrim(${table.periodKey})) BETWEEN 4 AND 32`,
    ),
    check("budget_alerts_threshold_check", sql`${table.threshold} IN (80, 100)`),
    check(
      "budget_alerts_effective_limit_check",
      sql`${table.effectiveLimitMinor} > 0`,
    ),
    check("budget_alerts_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const workspaceInvites = pgTable(
  "workspace_invites",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    invitedByUserId: uuid("invited_by_user_id").notNull(),
    email: text("email").notNull(),
    role: text("role").$type<Role>().notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedByUserId: uuid("accepted_by_user_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByUserId: uuid("revoked_by_user_id"),
    revokeReason: text("revoke_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("workspace_invites_token_hash_unique").on(table.tokenHash),
    index("workspace_invites_ws_created_idx").on(
      table.workspaceId,
      table.createdAt,
      table.id,
    ),
    index("workspace_invites_ws_pending_idx")
      .on(table.workspaceId, table.expiresAt)
      .where(sql`${table.acceptedAt} IS NULL AND ${table.revokedAt} IS NULL`),
    index("workspace_invites_ws_inviter_pending_idx")
      .on(table.workspaceId, table.invitedByUserId)
      .where(sql`${table.acceptedAt} IS NULL AND ${table.revokedAt} IS NULL`),
    index("workspace_invites_ws_email_pending_idx")
      .on(table.workspaceId, table.email)
      .where(sql`${table.acceptedAt} IS NULL AND ${table.revokedAt} IS NULL`),
    check(
      "workspace_invites_email_check",
      sql`length(btrim(${table.email})) BETWEEN 3 AND 320 AND ${table.email} = lower(btrim(${table.email})) AND position('@' IN ${table.email}) > 1`,
    ),
    check(
      "workspace_invites_role_check",
      sql`${table.role} IN ('owner', 'member', 'viewer')`,
    ),
    check(
      "workspace_invites_token_hash_hex_check",
      sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "workspace_invites_revoke_reason_check",
      sql`${table.revokeReason} IS NULL OR length(btrim(${table.revokeReason})) BETWEEN 1 AND 128`,
    ),
    check(
      "workspace_invites_expires_after_created_check",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
    check(
      "workspace_invites_exclusive_state_check",
      sql`NOT (${table.acceptedAt} IS NOT NULL AND ${table.revokedAt} IS NOT NULL)`,
    ),
    check(
      "workspace_invites_accepted_consistency_check",
      sql`(${table.acceptedAt} IS NULL AND ${table.acceptedByUserId} IS NULL) OR (${table.acceptedAt} IS NOT NULL AND ${table.acceptedByUserId} IS NOT NULL)`,
    ),
    check(
      "workspace_invites_revoked_consistency_check",
      sql`(${table.revokedAt} IS NULL AND ${table.revokedByUserId} IS NULL AND ${table.revokeReason} IS NULL) OR (${table.revokedAt} IS NOT NULL)`,
    ),
  ],
);

export const sharedSettlements = pgTable(
  "shared_settlements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"shared">().notNull(),
    sharedByUserId: uuid("shared_by_user_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    payloadKeyId: uuid("payload_key_id").notNull(),
    payloadKeyVersion: integer("payload_key_version").notNull(),
    payloadNonce: bytea("payload_nonce").notNull(),
    payloadTag: bytea("payload_tag").notNull(),
    payloadCiphertext: bytea("payload_ciphertext").notNull(),
    sharedDocumentId: uuid("shared_document_id"),
    shareLinkTokenHash: text("share_link_token_hash").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("shared_settlements_ws_id_unique").on(table.workspaceId, table.id),
    unique("shared_settlements_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("shared_settlements_link_token_hash_unique").on(
      table.shareLinkTokenHash,
    ),
    foreignKey({
      name: "shared_settlements_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "shared_settlements_payload_key_fk",
      columns: [table.workspaceId, table.scopeId, table.payloadKeyId],
      foreignColumns: [
        keyVersions.workspaceId,
        keyVersions.scopeId,
        keyVersions.id,
      ],
    }).onDelete("restrict"),
    index("shared_settlements_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("shared_settlements_ws_scope_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.day,
      table.createdAt,
      table.id,
    ),
    index("shared_settlements_ws_sharer_idx").on(
      table.workspaceId,
      table.sharedByUserId,
      table.id,
    ),
    index("shared_settlements_payload_key_idx").on(
      table.workspaceId,
      table.scopeId,
      table.payloadKeyId,
    ),
    check(
      "shared_settlements_visibility_check",
      sql`${table.visibility} = 'shared'`,
    ),
    check(
      "shared_settlements_payload_key_version_check",
      sql`${table.payloadKeyVersion} >= 1`,
    ),
    check(
      "shared_settlements_payload_nonce_length_check",
      sql`octet_length(${table.payloadNonce}) = 12`,
    ),
    check(
      "shared_settlements_payload_tag_length_check",
      sql`octet_length(${table.payloadTag}) = 16`,
    ),
    check(
      "shared_settlements_payload_ciphertext_check",
      sql`octet_length(${table.payloadCiphertext}) > 0`,
    ),
    check(
      "shared_settlements_link_token_hash_hex_check",
      sql`${table.shareLinkTokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check("shared_settlements_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const settlementSourceLinks = pgTable(
  "settlement_source_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull(),
    sourceTransactionId: uuid("source_transaction_id").notNull(),
    sharedSettlementId: uuid("shared_settlement_id").notNull(),
    publishedSourceRevision: bigint("published_source_revision", {
      mode: "bigint",
    }).notNull(),
    hasCustomLabel: boolean("has_custom_label").notNull().default(false),
    hasCustomAmount: boolean("has_custom_amount").notNull().default(false),
    includeReceipt: boolean("include_receipt").notNull().default(false),
    publishedAt: timestamp("published_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("settlement_source_links_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("settlement_source_links_ws_scope_tx_unique").on(
      table.workspaceId,
      table.scopeId,
      table.sourceTransactionId,
    ),
    unique("settlement_source_links_ws_share_unique").on(
      table.workspaceId,
      table.sharedSettlementId,
    ),
    foreignKey({
      name: "settlement_source_links_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "settlement_source_links_tx_fk",
      columns: [table.workspaceId, table.scopeId, table.sourceTransactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "settlement_source_links_share_fk",
      columns: [table.workspaceId, table.sharedSettlementId],
      foreignColumns: [sharedSettlements.workspaceId, sharedSettlements.id],
    }).onDelete("restrict"),
    index("settlement_source_links_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("settlement_source_links_ws_scope_share_idx").on(
      table.workspaceId,
      table.scopeId,
      table.sharedSettlementId,
    ),
    check(
      "settlement_source_links_visibility_check",
      sql`${table.visibility} = 'private'`,
    ),
    check(
      "settlement_source_links_source_revision_check",
      sql`${table.publishedSourceRevision} >= 1`,
    ),
    check("settlement_source_links_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const settlementCleanupQueue = pgTable(
  "settlement_cleanup_queue",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"shared">().notNull(),
    revokedByUserId: uuid("revoked_by_user_id").notNull(),
    sharedSettlementId: uuid("shared_settlement_id").notNull(),
    sharedDocumentId: uuid("shared_document_id"),
    shareLinkTokenHash: text("share_link_token_hash").notNull(),
    status: text("status")
      .$type<SettlementCleanupStatus>()
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    queuedAt: timestamp("queued_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("settlement_cleanup_queue_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("settlement_cleanup_queue_ws_share_unique").on(
      table.workspaceId,
      table.sharedSettlementId,
    ),
    foreignKey({
      name: "settlement_cleanup_queue_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("settlement_cleanup_queue_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("settlement_cleanup_queue_ws_pending_idx")
      .on(table.workspaceId, table.queuedAt, table.id)
      .where(sql`${table.status} = 'pending'`),
    check(
      "settlement_cleanup_queue_visibility_check",
      sql`${table.visibility} = 'shared'`,
    ),
    check(
      "settlement_cleanup_queue_token_hash_hex_check",
      sql`${table.shareLinkTokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "settlement_cleanup_queue_status_check",
      sql`${table.status} IN ('pending', 'completed', 'failed')`,
    ),
    check("settlement_cleanup_queue_attempts_check", sql`${table.attempts} >= 0`),
    check(
      "settlement_cleanup_queue_last_error_check",
      sql`${table.lastError} IS NULL OR length(btrim(${table.lastError})) <= 500`,
    ),
    check(
      "settlement_cleanup_queue_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const jobOutbox = pgTable(
  "job_outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    actorUserId: uuid("actor_user_id").notNull(),
    actorRole: text("actor_role").$type<Role>().notNull(),
    actorEpoch: bigint("actor_epoch", { mode: "bigint" }).notNull(),
    kind: text("kind").notNull(),
    moduleKey: text("module_key").$type<ModuleKey>(),
    resourceId: uuid("resource_id").notNull(),
    effectWindow: text("effect_window").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    status: text("status")
      .$type<JobOutboxStatus>()
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    timeoutMs: integer("timeout_ms").notNull().default(30000),
    pgbossJobId: uuid("pgboss_job_id"),
    availableAt: timestamp("available_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    deadLetteredAt: timestamp("dead_lettered_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    lastErrorCode: text("last_error_code"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("job_outbox_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "job_outbox_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("job_outbox_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("job_outbox_ws_scope_active_dedupe_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.kind,
        table.resourceId,
        table.effectWindow,
      )
      .where(sql`${table.status} IN ('pending', 'dispatched', 'running', 'retry')`),
    index("job_outbox_ready_relay_idx")
      .on(table.availableAt, table.createdAt, table.id)
      .where(sql`${table.status} IN ('pending', 'retry')`),
    index("job_outbox_stale_lease_idx")
      .on(table.leaseExpiresAt, table.id)
      .where(
        sql`${table.status} = 'running' AND ${table.leaseExpiresAt} IS NOT NULL`,
      ),
    index("job_outbox_dispatched_idx")
      .on(table.dispatchedAt, table.id)
      .where(sql`${table.status} = 'dispatched'`),
    index("job_outbox_ws_dead_letter_idx")
      .on(table.workspaceId, table.deadLetteredAt, table.id)
      .where(sql`${table.status} = 'dead_letter'`),
    index("job_outbox_ws_scope_kind_resource_idx").on(
      table.workspaceId,
      table.scopeId,
      table.kind,
      table.resourceId,
      table.effectWindow,
    ),
    check(
      "job_outbox_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "job_outbox_actor_role_check",
      sql`${table.actorRole} IN ('owner', 'member', 'viewer')`,
    ),
    check("job_outbox_actor_epoch_check", sql`${table.actorEpoch} >= 1`),
    check(
      "job_outbox_kind_check",
      sql`length(btrim(${table.kind})) BETWEEN 1 AND 128 AND ${table.kind} ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'`,
    ),
    check(
      "job_outbox_module_key_check",
      sql`${table.moduleKey} IS NULL OR ${table.moduleKey} IN ('budgets', 'goals', 'subscriptions_cards', 'receipts_invoices', 'investments_net_worth', 'household', 'country_packs', 'ai_assistant', 'data_health', 'inbox', 'projects', 'personal_loans', 'contracts', 'asset_costs', 'personal_inflation', 'portfolio_planning', 'broker_sync', 'emergency_vault', 'family_allowances', 'business')`,
    ),
    check(
      "job_outbox_effect_window_check",
      sql`length(btrim(${table.effectWindow})) BETWEEN 1 AND 128`,
    ),
    check(
      "job_outbox_dedupe_key_check",
      sql`length(btrim(${table.dedupeKey})) BETWEEN 1 AND 256`,
    ),
    check(
      "job_outbox_status_check",
      sql`${table.status} IN ('pending', 'dispatched', 'running', 'retry', 'completed', 'cancelled', 'dead_letter')`,
    ),
    check("job_outbox_attempts_check", sql`${table.attempts} >= 0`),
    check(
      "job_outbox_max_attempts_check",
      sql`${table.maxAttempts} BETWEEN 1 AND 20`,
    ),
    check(
      "job_outbox_timeout_ms_check",
      sql`${table.timeoutMs} BETWEEN 50 AND 3600000`,
    ),
    check("job_outbox_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const jobEffects = pgTable(
  "job_effects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    kind: text("kind").notNull(),
    resourceId: uuid("resource_id").notNull(),
    effectWindow: text("effect_window").notNull(),
    jobId: uuid("job_id").notNull(),
    actorUserId: uuid("actor_user_id").notNull(),
    committedAt: timestamp("committed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("job_effects_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("job_effects_ws_scope_kind_resource_window_unique").on(
      table.workspaceId,
      table.scopeId,
      table.kind,
      table.resourceId,
      table.effectWindow,
    ),
    foreignKey({
      name: "job_effects_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "job_effects_job_fk",
      columns: [table.workspaceId, table.scopeId, table.jobId],
      foreignColumns: [jobOutbox.workspaceId, jobOutbox.scopeId, jobOutbox.id],
    }).onDelete("restrict"),
    index("job_effects_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("job_effects_ws_scope_job_idx").on(
      table.workspaceId,
      table.scopeId,
      table.jobId,
    ),
    check(
      "job_effects_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "job_effects_kind_check",
      sql`length(btrim(${table.kind})) BETWEEN 1 AND 128 AND ${table.kind} ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'`,
    ),
    check(
      "job_effects_effect_window_check",
      sql`length(btrim(${table.effectWindow})) BETWEEN 1 AND 128`,
    ),
    check("job_effects_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const jobSchedules = pgTable(
  "job_schedules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    actorUserId: uuid("actor_user_id").notNull(),
    actorRole: text("actor_role").$type<"owner" | "member">().notNull(),
    actorEpoch: bigint("actor_epoch", { mode: "bigint" }).notNull(),
    kind: text("kind").notNull(),
    moduleKey: text("module_key").$type<ModuleKey>(),
    resourceId: uuid("resource_id").notNull(),
    scheduleKey: text("schedule_key").notNull(),
    intervalSeconds: integer("interval_seconds").notNull(),
    cronExpr: text("cron_expr"),
    timezone: text("timezone").notNull().default("UTC"),
    enabled: boolean("enabled").notNull().default(true),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull(),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastJobId: uuid("last_job_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("job_schedules_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("job_schedules_ws_scope_kind_resource_key_unique").on(
      table.workspaceId,
      table.scopeId,
      table.kind,
      table.resourceId,
      table.scheduleKey,
    ),
    foreignKey({
      name: "job_schedules_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("job_schedules_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("job_schedules_due_idx")
      .on(table.nextRunAt, table.id)
      .where(sql`${table.enabled} = true`),
    check(
      "job_schedules_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "job_schedules_actor_role_check",
      sql`${table.actorRole} IN ('owner', 'member')`,
    ),
    check("job_schedules_actor_epoch_check", sql`${table.actorEpoch} >= 1`),
    check(
      "job_schedules_kind_check",
      sql`length(btrim(${table.kind})) BETWEEN 1 AND 128 AND ${table.kind} ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'`,
    ),
    check(
      "job_schedules_module_key_check",
      sql`${table.moduleKey} IS NULL OR ${table.moduleKey} IN ('budgets', 'goals', 'subscriptions_cards', 'receipts_invoices', 'investments_net_worth', 'household', 'country_packs', 'ai_assistant', 'data_health', 'inbox', 'projects', 'personal_loans', 'contracts', 'asset_costs', 'personal_inflation', 'portfolio_planning', 'broker_sync', 'emergency_vault', 'family_allowances', 'business')`,
    ),
    check(
      "job_schedules_schedule_key_check",
      sql`length(btrim(${table.scheduleKey})) BETWEEN 1 AND 96`,
    ),
    check(
      "job_schedules_interval_seconds_check",
      sql`${table.intervalSeconds} BETWEEN 1 AND 2592000`,
    ),
    check("job_schedules_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const bankAuthStates = pgTable(
  "bank_auth_states",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    userId: uuid("user_id").notNull(),
    provider: text("provider").$type<BankProviderKind>().notNull(),
    stateHash: text("state_hash").notNull(),
    aspspName: text("aspsp_name").notNull(),
    aspspCountry: text("aspsp_country").notNull(),
    psuType: text("psu_type")
      .$type<BankPsuType>()
      .notNull()
      .default("personal"),
    redirectUrl: text("redirect_url").notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("bank_auth_states_state_hash_unique").on(table.stateHash),
    unique("bank_auth_states_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "bank_auth_states_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("bank_auth_states_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("bank_auth_states_unconsumed_expires_idx")
      .on(table.workspaceId, table.userId, table.expiresAt)
      .where(sql`${table.consumedAt} IS NULL`),
    check(
      "bank_auth_states_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "bank_auth_states_provider_check",
      sql`${table.provider} IN ('enable_banking')`,
    ),
    check(
      "bank_auth_states_state_hash_hex_check",
      sql`${table.stateHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "bank_auth_states_aspsp_name_check",
      sql`length(btrim(${table.aspspName})) BETWEEN 1 AND 200`,
    ),
    check(
      "bank_auth_states_aspsp_country_check",
      sql`${table.aspspCountry} ~ '^[A-Z]{2}$'`,
    ),
    check(
      "bank_auth_states_psu_type_check",
      sql`${table.psuType} IN ('personal', 'business')`,
    ),
    check(
      "bank_auth_states_redirect_url_check",
      sql`length(btrim(${table.redirectUrl})) BETWEEN 1 AND 512`,
    ),
    check(
      "bank_auth_states_ttl_check",
      sql`${table.expiresAt} > ${table.createdAt} AND ${table.expiresAt} <= ${table.createdAt} + interval '10 minutes'`,
    ),
    check(
      "bank_auth_states_consumed_check",
      sql`${table.consumedAt} IS NULL OR ${table.consumedAt} >= ${table.createdAt}`,
    ),
    check("bank_auth_states_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const bankConnections = pgTable(
  "bank_connections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    connectedByUserId: uuid("connected_by_user_id").notNull(),
    provider: text("provider").$type<BankProviderKind>().notNull(),
    aspspName: text("aspsp_name").notNull(),
    aspspCountry: text("aspsp_country").notNull(),
    psuType: text("psu_type")
      .$type<BankPsuType>()
      .notNull()
      .default("personal"),
    status: text("status")
      .$type<BankConnectionStatus>()
      .notNull()
      .default("active"),
    validUntil: timestamp("valid_until", { withTimezone: true }).notNull(),
    sessionKeyId: uuid("session_key_id"),
    sessionDekVersion: integer("session_dek_version"),
    sessionNonce: bytea("session_nonce"),
    sessionTag: bytea("session_tag"),
    sessionCiphertext: bytea("session_ciphertext"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    nextSyncAt: timestamp("next_sync_at", { withTimezone: true }),
    retryAfterAt: timestamp("retry_after_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    lastError: text("last_error"),
    reminderWindowsSent: integer("reminder_windows_sent")
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("bank_connections_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "bank_connections_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "bank_connections_session_key_fk",
      columns: [table.workspaceId, table.scopeId, table.sessionKeyId],
      foreignColumns: [
        keyVersions.workspaceId,
        keyVersions.scopeId,
        keyVersions.id,
      ],
    }).onDelete("restrict"),
    index("bank_connections_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("bank_connections_session_key_idx")
      .on(table.workspaceId, table.scopeId, table.sessionKeyId)
      .where(sql`${table.sessionKeyId} IS NOT NULL`),
    index("bank_connections_ws_scope_status_idx").on(
      table.workspaceId,
      table.scopeId,
      table.status,
      table.createdAt,
      table.id,
    ),
    index("bank_connections_due_sync_idx")
      .on(table.nextSyncAt, table.id)
      .where(sql`${table.status} = 'active' AND ${table.nextSyncAt} IS NOT NULL`),
    check(
      "bank_connections_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "bank_connections_provider_check",
      sql`${table.provider} IN ('enable_banking')`,
    ),
    check(
      "bank_connections_aspsp_name_check",
      sql`length(btrim(${table.aspspName})) BETWEEN 1 AND 200`,
    ),
    check(
      "bank_connections_aspsp_country_check",
      sql`${table.aspspCountry} ~ '^[A-Z]{2}$'`,
    ),
    check(
      "bank_connections_psu_type_check",
      sql`${table.psuType} IN ('personal', 'business')`,
    ),
    check(
      "bank_connections_status_check",
      sql`${table.status} IN ('active', 'revoking', 'revoked', 'expired', 'error')`,
    ),
    check(
      "bank_connections_reminder_windows_check",
      sql`${table.reminderWindowsSent} <@ ARRAY[14, 7, 1]::integer[]`,
    ),
    check("bank_connections_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const bankAccountLinks = pgTable(
  "bank_account_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    bankConnectionId: uuid("bank_connection_id").notNull(),
    remoteAccountUid: text("remote_account_uid").notNull(),
    accountId: uuid("account_id"),
    ibanMasked: text("iban_masked"),
    accountName: text("account_name").notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    syncCursor: text("sync_cursor"),
    activeSyncPassId: uuid("active_sync_pass_id"),
    activeSyncConsumedTxIds: uuid("active_sync_consumed_tx_ids").array(),
    watermarkDate: date("watermark_date", { mode: "string" }),
    lastBalanceMinor: bigint("last_balance_minor", { mode: "bigint" }),
    lastBalanceCurrency: text("last_balance_currency").$type<Currency>(),
    lastBalanceAt: timestamp("last_balance_at", { withTimezone: true }),
    pendingCount: integer("pending_count").notNull().default(0),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("bank_account_links_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("bank_account_links_conn_remote_unique").on(
      table.workspaceId,
      table.scopeId,
      table.bankConnectionId,
      table.remoteAccountUid,
    ),
    foreignKey({
      name: "bank_account_links_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "bank_account_links_conn_fk",
      columns: [table.workspaceId, table.scopeId, table.bankConnectionId],
      foreignColumns: [
        bankConnections.workspaceId,
        bankConnections.scopeId,
        bankConnections.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "bank_account_links_account_fk",
      columns: [table.workspaceId, table.scopeId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.scopeId, accounts.id],
    }).onDelete("restrict"),
    index("bank_account_links_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("bank_account_links_conn_idx").on(
      table.workspaceId,
      table.scopeId,
      table.bankConnectionId,
      table.createdAt,
      table.id,
    ),
    index("bank_account_links_account_idx")
      .on(table.workspaceId, table.scopeId, table.accountId)
      .where(sql`${table.accountId} IS NOT NULL`),
    check(
      "bank_account_links_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "bank_account_links_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "bank_account_links_pending_count_check",
      sql`${table.pendingCount} >= 0`,
    ),
    check("bank_account_links_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const bankProviderCredentials = pgTable(
  "bank_provider_credentials",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"shared">().notNull(),
    provider: text("provider").$type<BankProviderKind>().notNull(),
    appId: text("app_id").notNull(),
    redirectUrl: text("redirect_url"),
    secretKeyId: uuid("secret_key_id").notNull(),
    secretDekVersion: integer("secret_dek_version").notNull(),
    secretNonce: bytea("secret_nonce").notNull(),
    secretTag: bytea("secret_tag").notNull(),
    secretCiphertext: bytea("secret_ciphertext").notNull(),
    configuredByUserId: uuid("configured_by_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("bank_provider_credentials_ws_provider_unique").on(
      table.workspaceId,
      table.provider,
    ),
    unique("bank_provider_credentials_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "bank_provider_credentials_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "bank_provider_credentials_key_fk",
      columns: [table.workspaceId, table.scopeId, table.secretKeyId],
      foreignColumns: [
        keyVersions.workspaceId,
        keyVersions.scopeId,
        keyVersions.id,
      ],
    }).onDelete("restrict"),
    index("bank_provider_credentials_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("bank_provider_credentials_key_idx").on(
      table.workspaceId,
      table.scopeId,
      table.secretKeyId,
    ),
    check(
      "bank_provider_credentials_visibility_check",
      sql`${table.visibility} = 'shared'`,
    ),
    check(
      "bank_provider_credentials_provider_check",
      sql`${table.provider} IN ('enable_banking')`,
    ),
    check(
      "bank_provider_credentials_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const marketProviderCredentials = pgTable(
  "market_provider_credentials",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"shared">().notNull(),
    provider: text("provider").$type<MarketProviderKind>().notNull(),
    providerTier: text("provider_tier").$type<MarketProviderTier>().notNull(),
    keyHint: text("key_hint").notNull(),
    keyFingerprint: text("key_fingerprint").notNull(),
    secretKeyId: uuid("secret_key_id").notNull(),
    secretDekVersion: integer("secret_dek_version").notNull(),
    secretNonce: bytea("secret_nonce").notNull(),
    secretTag: bytea("secret_tag").notNull(),
    secretCiphertext: bytea("secret_ciphertext").notNull(),
    configuredByUserId: uuid("configured_by_user_id").notNull(),
    lastTestedAt: timestamp("last_tested_at", { withTimezone: true }),
    lastTestOk: boolean("last_test_ok"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("market_provider_credentials_ws_provider_unique").on(
      table.workspaceId,
      table.provider,
    ),
    unique("market_provider_credentials_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "market_provider_credentials_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "market_provider_credentials_key_fk",
      columns: [table.workspaceId, table.scopeId, table.secretKeyId],
      foreignColumns: [
        keyVersions.workspaceId,
        keyVersions.scopeId,
        keyVersions.id,
      ],
    }).onDelete("restrict"),
    index("market_provider_credentials_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("market_provider_credentials_key_idx").on(
      table.workspaceId,
      table.scopeId,
      table.secretKeyId,
    ),
    check(
      "market_provider_credentials_visibility_check",
      sql`${table.visibility} = 'shared'`,
    ),
    check(
      "market_provider_credentials_provider_check",
      sql`${table.provider} IN ('twelvedata', 'coingecko', 'metalpriceapi')`,
    ),
    check(
      "market_provider_credentials_provider_tier_check",
      sql`${table.providerTier} IN ('free', 'demo', 'paid', 'pro')`,
    ),
    check(
      "market_provider_credentials_provider_tier_compat_check",
      sql`(${table.provider} = 'coingecko' AND ${table.providerTier} IN ('demo', 'pro')) OR (${table.provider} IN ('twelvedata', 'metalpriceapi') AND ${table.providerTier} IN ('free', 'paid', 'pro'))`,
    ),
    check(
      "market_provider_credentials_key_hint_check",
      sql`char_length(btrim(${table.keyHint})) BETWEEN 1 AND 32`,
    ),
    check(
      "market_provider_credentials_key_fingerprint_check",
      sql`${table.keyFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "market_provider_credentials_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    paymentMethodId: uuid("payment_method_id").notNull(),
    payee: text("payee").notNull(),
    label: text("label").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    cadence: text("cadence").$type<SubscriptionCadence>().notNull(),
    anchorDay: smallint("anchor_day").notNull(),
    anchorMonth: smallint("anchor_month"),
    nextDueOn: date("next_due_on", { mode: "string" }).notNull(),
    status: text("status")
      .$type<SubscriptionStatus>()
      .notNull()
      .default("active"),
    source: text("source")
      .$type<SubscriptionSource>()
      .notNull()
      .default("manual"),
    notes: text("notes"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("subscriptions_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("subscriptions_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "subscriptions_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "subscriptions_payment_method_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.paymentMethodId,
      ],
      foreignColumns: [
        paymentMethods.workspaceId,
        paymentMethods.scopeId,
        paymentMethods.ownerUserId,
        paymentMethods.visibility,
        paymentMethods.id,
      ],
    }).onDelete("restrict"),
    index("subscriptions_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("subscriptions_ws_scope_method_idx").on(
      table.workspaceId,
      table.scopeId,
      table.paymentMethodId,
    ),
    index("subscriptions_ws_scope_due_idx")
      .on(table.workspaceId, table.scopeId, table.nextDueOn, table.id)
      .where(sql`${table.status} = 'active'`),
    check(
      "subscriptions_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "subscriptions_payee_check",
      sql`length(btrim(${table.payee})) BETWEEN 1 AND 240`,
    ),
    check(
      "subscriptions_label_check",
      sql`length(btrim(${table.label})) BETWEEN 1 AND 120`,
    ),
    check("subscriptions_amount_minor_check", sql`${table.amountMinor} > 0`),
    check("subscriptions_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      "subscriptions_cadence_check",
      sql`${table.cadence} IN ('weekly', 'monthly', 'quarterly', 'yearly')`,
    ),
    check(
      "subscriptions_anchor_day_check",
      sql`${table.anchorDay} BETWEEN 1 AND 31`,
    ),
    check(
      "subscriptions_anchor_month_check",
      sql`${table.anchorMonth} IS NULL OR ${table.anchorMonth} BETWEEN 1 AND 12`,
    ),
    check(
      "subscriptions_status_check",
      sql`${table.status} IN ('active', 'paused', 'cancelled')`,
    ),
    check(
      "subscriptions_source_check",
      sql`${table.source} IN ('manual', 'detected')`,
    ),
    check(
      "subscriptions_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check(
      "subscriptions_cancelled_at_check",
      sql`(${table.status} = 'cancelled') = (${table.cancelledAt} IS NOT NULL)`,
    ),
    check("subscriptions_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const subscriptionAlerts = pgTable(
  "subscription_alerts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    subscriptionId: uuid("subscription_id"),
    paymentMethodId: uuid("payment_method_id"),
    alertKind: text("alert_kind").$type<SubscriptionAlertKind>().notNull(),
    targetDate: date("target_date", { mode: "string" }).notNull(),
    windowDays: smallint("window_days").notNull(),
    status: text("status")
      .$type<SubscriptionAlertStatus>()
      .notNull()
      .default("pending"),
    triggeredAt: timestamp("triggered_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("subscription_alerts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "subscription_alerts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "subscription_alerts_subscription_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.subscriptionId,
      ],
      foreignColumns: [
        subscriptions.workspaceId,
        subscriptions.scopeId,
        subscriptions.ownerUserId,
        subscriptions.visibility,
        subscriptions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "subscription_alerts_payment_method_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.paymentMethodId,
      ],
      foreignColumns: [
        paymentMethods.workspaceId,
        paymentMethods.scopeId,
        paymentMethods.ownerUserId,
        paymentMethods.visibility,
        paymentMethods.id,
      ],
    }).onDelete("restrict"),
    index("subscription_alerts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("subscription_alerts_subscription_idx")
      .on(table.workspaceId, table.scopeId, table.subscriptionId)
      .where(sql`${table.subscriptionId} IS NOT NULL`),
    index("subscription_alerts_payment_method_idx")
      .on(table.workspaceId, table.scopeId, table.paymentMethodId)
      .where(sql`${table.paymentMethodId} IS NOT NULL`),
    uniqueIndex("subscription_alerts_renewal_active_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.subscriptionId,
        table.targetDate,
        table.windowDays,
      )
      .where(
        sql`${table.alertKind} = 'subscription_renewal' AND ${table.subscriptionId} IS NOT NULL AND ${table.status} <> 'cancelled'`,
      ),
    uniqueIndex("subscription_alerts_card_expiry_active_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.paymentMethodId,
        table.targetDate,
        table.windowDays,
      )
      .where(
        sql`${table.alertKind} = 'card_expiry' AND ${table.paymentMethodId} IS NOT NULL AND ${table.status} <> 'cancelled'`,
      ),
    check(
      "subscription_alerts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "subscription_alerts_kind_check",
      sql`${table.alertKind} IN ('subscription_renewal', 'card_expiry')`,
    ),
    check(
      "subscription_alerts_window_days_check",
      sql`${table.windowDays} IN (30, 7, 1)`,
    ),
    check(
      "subscription_alerts_status_check",
      sql`${table.status} IN ('pending', 'sent', 'cancelled')`,
    ),
    check(
      "subscription_alerts_target_binding_check",
      sql`(${table.alertKind} = 'subscription_renewal' AND ${table.subscriptionId} IS NOT NULL) OR (${table.alertKind} = 'card_expiry' AND ${table.paymentMethodId} IS NOT NULL AND ${table.subscriptionId} IS NULL)`,
    ),
    check(
      "subscription_alerts_status_timestamps_check",
      sql`(${table.status} <> 'cancelled' OR ${table.cancelledAt} IS NOT NULL) AND (${table.status} <> 'sent' OR ${table.triggeredAt} IS NOT NULL)`,
    ),
    check("subscription_alerts_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const scheduledFlows = pgTable(
  "scheduled_flows",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    accountId: uuid("account_id"),
    assetId: uuid("asset_id"),
    label: text("label").notNull(),
    kind: text("kind").$type<ScheduledFlowKind>().notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    cadence: text("cadence").$type<ScheduledFlowCadence>().notNull(),
    anchorDay: smallint("anchor_day"),
    startOn: date("start_on", { mode: "string" }).notNull(),
    endOn: date("end_on", { mode: "string" }),
    status: text("status")
      .$type<ScheduledFlowStatus>()
      .notNull()
      .default("active"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("scheduled_flows_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "scheduled_flows_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "scheduled_flows_account_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.accountId,
      ],
      foreignColumns: [
        accounts.workspaceId,
        accounts.scopeId,
        accounts.ownerUserId,
        accounts.visibility,
        accounts.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "scheduled_flows_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    index("scheduled_flows_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("scheduled_flows_ws_scope_account_idx")
      .on(table.workspaceId, table.scopeId, table.accountId)
      .where(sql`${table.accountId} IS NOT NULL`),
    index("scheduled_flows_ws_scope_asset_idx")
      .on(table.workspaceId, table.scopeId, table.assetId)
      .where(sql`${table.assetId} IS NOT NULL`),
    index("scheduled_flows_ws_scope_active_idx")
      .on(table.workspaceId, table.scopeId, table.startOn, table.id)
      .where(sql`${table.status} = 'active'`),
    check(
      "scheduled_flows_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "scheduled_flows_label_check",
      sql`length(btrim(${table.label})) BETWEEN 1 AND 120`,
    ),
    check(
      "scheduled_flows_kind_check",
      sql`${table.kind} IN ('income', 'expense')`,
    ),
    check("scheduled_flows_amount_minor_check", sql`${table.amountMinor} > 0`),
    check(
      "scheduled_flows_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "scheduled_flows_cadence_check",
      sql`${table.cadence} IN ('once', 'monthly', 'quarterly', 'yearly')`,
    ),
    check(
      "scheduled_flows_anchor_day_check",
      sql`${table.anchorDay} IS NULL OR ${table.anchorDay} BETWEEN 1 AND 31`,
    ),
    check(
      "scheduled_flows_status_check",
      sql`${table.status} IN ('active', 'paused', 'completed')`,
    ),
    check(
      "scheduled_flows_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check(
      "scheduled_flows_date_range_check",
      sql`${table.endOn} IS NULL OR ${table.endOn} >= ${table.startOn}`,
    ),
    check("scheduled_flows_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const goals = pgTable(
  "goals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    targetMinor: bigint("target_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    targetOn: date("target_on", { mode: "string" }),
    fundingMode: text("funding_mode")
      .$type<GoalFundingMode>()
      .notNull()
      .default("envelope"),
    dedicatedAccountId: uuid("dedicated_account_id"),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("goals_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("goals_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "goals_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "goals_dedicated_account_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.dedicatedAccountId,
      ],
      foreignColumns: [
        accounts.workspaceId,
        accounts.scopeId,
        accounts.ownerUserId,
        accounts.visibility,
        accounts.id,
      ],
    }).onDelete("restrict"),
    uniqueIndex("goals_ws_dedicated_account_active_uidx")
      .on(table.workspaceId, table.dedicatedAccountId)
      .where(
        sql`${table.dedicatedAccountId} IS NOT NULL AND ${table.archivedAt} IS NULL`,
      ),
    index("goals_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("goals_ws_scope_active_idx")
      .on(table.workspaceId, table.scopeId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    check(
      "goals_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "goals_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check("goals_target_minor_check", sql`${table.targetMinor} > 0`),
    check("goals_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      "goals_funding_mode_check",
      sql`${table.fundingMode} IN ('envelope', 'dedicated_account')`,
    ),
    check(
      "goals_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check(
      "goals_funding_account_check",
      sql`(${table.fundingMode} = 'dedicated_account' AND ${table.dedicatedAccountId} IS NOT NULL) OR (${table.fundingMode} = 'envelope' AND ${table.dedicatedAccountId} IS NULL)`,
    ),
    check("goals_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const allocations = pgTable(
  "allocations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    goalId: uuid("goal_id").notNull(),
    accountId: uuid("account_id").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    allocatedOn: date("allocated_on", { mode: "string" })
      .notNull()
      .default(sql`CURRENT_DATE`),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("allocations_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "allocations_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "allocations_goal_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.goalId,
      ],
      foreignColumns: [
        goals.workspaceId,
        goals.scopeId,
        goals.ownerUserId,
        goals.visibility,
        goals.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "allocations_account_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.accountId,
      ],
      foreignColumns: [
        accounts.workspaceId,
        accounts.scopeId,
        accounts.ownerUserId,
        accounts.visibility,
        accounts.id,
      ],
    }).onDelete("restrict"),
    index("allocations_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("allocations_ws_scope_goal_idx").on(
      table.workspaceId,
      table.scopeId,
      table.goalId,
      table.allocatedOn,
      table.id,
    ),
    index("allocations_ws_scope_account_idx").on(
      table.workspaceId,
      table.scopeId,
      table.accountId,
      table.allocatedOn,
      table.id,
    ),
    check(
      "allocations_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("allocations_amount_minor_check", sql`${table.amountMinor} <> 0`),
    check(
      "allocations_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("allocations_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    docType: text("doc_type")
      .$type<DocumentType>()
      .notNull()
      .default("receipt"),
    counterpartyTaxId: text("counterparty_tax_id"),
    netMinor: bigint("net_minor", { mode: "bigint" }),
    vatMinor: bigint("vat_minor", { mode: "bigint" }),
    vatRateBps: integer("vat_rate_bps"),
    originalFilename: text("original_filename"),
    mimeType: text("mime_type").$type<DocumentMimeType>().notNull(),
    plainSizeBytes: bigint("plain_size_bytes", { mode: "bigint" }).notNull(),
    width: integer("width"),
    height: integer("height"),
    capturedOn: date("captured_on", { mode: "string" }),
    currency: char("currency", { length: 3 }).$type<Currency>(),
    totalMinor: bigint("total_minor", { mode: "bigint" }),
    vendorName: text("vendor_name"),
    notes: text("notes"),
    warrantyUntil: date("warranty_until", { mode: "string" }),
    statutoryWarrantyUntil: date("statutory_warranty_until", { mode: "string" }),
    searchTsv: tsvector("search_tsv")
      .notNull()
      .default(sql`''::tsvector`),
    uploadedByUserId: uuid("uploaded_by_user_id").notNull(),
    sourceDocumentId: uuid("source_document_id"),
    sourceSettlementId: uuid("source_settlement_id"),
    status: text("status")
      .$type<DocumentStatus>()
      .notNull()
      .default("pending"),
    stagingState: text("staging_state")
      .$type<DocumentStagingState>()
      .notNull()
      .default("committed"),
    storageBackend: text("storage_backend")
      .$type<DocumentStorageBackend>()
      .notNull(),
    storageKey: text("storage_key").notNull(),
    cipherSizeBytes: bigint("cipher_size_bytes", { mode: "bigint" }),
    plainSha256: bytea("plain_sha256"),
    wrappedFileKey: bytea("wrapped_file_key"),
    wrapNonce: bytea("wrap_nonce"),
    wrapTag: bytea("wrap_tag"),
    contentNonce: bytea("content_nonce"),
    contentTag: bytea("content_tag"),
    keyVersion: integer("key_version").notNull().default(1),
    version: integer("version").notNull().default(1),
    assetId: uuid("asset_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("documents_storage_key_unique").on(
      table.storageBackend,
      table.storageKey,
    ),
    unique("documents_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("documents_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "documents_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "documents_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    index("documents_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("documents_ws_scope_status_created_idx").on(
      table.workspaceId,
      table.scopeId,
      table.status,
      table.createdAt,
      table.id,
    ),
    index("documents_ws_scope_doc_type_ready_idx")
      .on(table.workspaceId, table.scopeId, table.docType)
      .where(sql`${table.status} = 'ready'`),
    index("documents_orphan_cleanup_idx")
      .on(table.status, table.createdAt)
      .where(sql`${table.status} IN ('pending', 'deleted')`),
    index("documents_ws_scope_staged_idx")
      .on(table.workspaceId, table.scopeId, table.createdAt)
      .where(sql`${table.stagingState} = 'staged'`),
    index("documents_search_tsv_gin_idx").using("gin", table.searchTsv),
    index("documents_ws_scope_warranty_idx")
      .on(table.workspaceId, table.scopeId, table.warrantyUntil)
      .where(
        sql`${table.status} = 'ready' AND ${table.warrantyUntil} IS NOT NULL`,
      ),
    index("documents_ws_scope_statutory_warranty_idx")
      .on(table.workspaceId, table.scopeId, table.statutoryWarrantyUntil)
      .where(
        sql`${table.status} = 'ready' AND ${table.statutoryWarrantyUntil} IS NOT NULL`,
      ),
    index("documents_ws_scope_asset_idx")
      .on(table.workspaceId, table.scopeId, table.assetId)
      .where(sql`${table.assetId} IS NOT NULL`),
    check(
      "documents_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "documents_vendor_name_check",
      sql`${table.vendorName} IS NULL OR char_length(${table.vendorName}) <= 200`,
    ),
    check(
      "documents_notes_check",
      sql`${table.notes} IS NULL OR char_length(${table.notes}) <= 2000`,
    ),
    check(
      "documents_doc_type_check",
      sql`${table.docType} IN ('receipt', 'invoice', 'bill')`,
    ),
    check(
      "documents_counterparty_tax_id_check",
      sql`${table.counterpartyTaxId} IS NULL OR char_length(${table.counterpartyTaxId}) <= 64`,
    ),
    check(
      "documents_vat_rate_bps_check",
      sql`${table.vatRateBps} IS NULL OR (${table.vatRateBps} >= 0 AND ${table.vatRateBps} <= 10000)`,
    ),
    check(
      "documents_original_filename_check",
      sql`${table.originalFilename} IS NULL OR char_length(${table.originalFilename}) <= 255`,
    ),
    check(
      "documents_mime_type_check",
      sql`${table.mimeType} IN ('image/webp', 'application/pdf')`,
    ),
    check(
      "documents_plain_size_bytes_check",
      sql`${table.plainSizeBytes} > 0 AND ${table.plainSizeBytes} <= 20971520`,
    ),
    check(
      "documents_width_check",
      sql`${table.width} IS NULL OR ${table.width} > 0`,
    ),
    check(
      "documents_height_check",
      sql`${table.height} IS NULL OR ${table.height} > 0`,
    ),
    check(
      "documents_currency_check",
      sql`${table.currency} IS NULL OR ${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "documents_status_check",
      sql`${table.status} IN ('pending', 'ready', 'revoked', 'deleted')`,
    ),
    check(
      "documents_staging_state_check",
      sql`${table.stagingState} IN ('staged', 'committed')`,
    ),
    check(
      "documents_storage_backend_check",
      sql`${table.storageBackend} IN ('disk', 's3')`,
    ),
    check(
      "documents_storage_key_check",
      sql`char_length(${table.storageKey}) BETWEEN 16 AND 255 AND ${table.storageKey} ~ '^[a-zA-Z0-9][a-zA-Z0-9/._-]*[a-zA-Z0-9]$' AND ${table.storageKey} NOT LIKE '%..%' AND ${table.storageKey} NOT LIKE '%//%' AND ${table.storageKey} NOT LIKE '%/.%' AND ${table.storageKey} NOT LIKE '%./%'`,
    ),
    check(
      "documents_cipher_size_bytes_check",
      sql`${table.cipherSizeBytes} IS NULL OR ${table.cipherSizeBytes} >= 0`,
    ),
    check(
      "documents_plain_sha256_check",
      sql`${table.plainSha256} IS NULL OR octet_length(${table.plainSha256}) = 32`,
    ),
    check(
      "documents_wrapped_file_key_check",
      sql`${table.wrappedFileKey} IS NULL OR octet_length(${table.wrappedFileKey}) BETWEEN 16 AND 128`,
    ),
    check(
      "documents_wrap_nonce_check",
      sql`${table.wrapNonce} IS NULL OR octet_length(${table.wrapNonce}) = 12`,
    ),
    check(
      "documents_wrap_tag_check",
      sql`${table.wrapTag} IS NULL OR octet_length(${table.wrapTag}) = 16`,
    ),
    check(
      "documents_content_nonce_check",
      sql`${table.contentNonce} IS NULL OR octet_length(${table.contentNonce}) = 12`,
    ),
    check(
      "documents_content_tag_check",
      sql`${table.contentTag} IS NULL OR octet_length(${table.contentTag}) = 16`,
    ),
    check("documents_key_version_check", sql`${table.keyVersion} >= 1`),
    check("documents_version_check", sql`${table.version} >= 1`),
    check("documents_revision_check", sql`${table.revision} >= 1`),
    check(
      "documents_ready_crypto_check",
      sql`${table.status} <> 'ready' OR (${table.cipherSizeBytes} IS NOT NULL AND ${table.plainSha256} IS NOT NULL AND ${table.wrappedFileKey} IS NOT NULL AND ${table.wrapNonce} IS NOT NULL AND ${table.wrapTag} IS NOT NULL AND ${table.contentNonce} IS NOT NULL AND ${table.contentTag} IS NOT NULL)`,
    ),
  ],
);

export const documentTransactionLinks = pgTable(
  "document_transaction_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    documentId: uuid("document_id").notNull(),
    transactionId: uuid("transaction_id").notNull(),
    allocatedMinor: bigint("allocated_minor", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("document_transaction_links_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("document_transaction_links_ws_scope_doc_tx_unique").on(
      table.workspaceId,
      table.scopeId,
      table.documentId,
      table.transactionId,
    ),
    foreignKey({
      name: "document_transaction_links_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "document_transaction_links_document_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.documentId,
      ],
      foreignColumns: [
        documents.workspaceId,
        documents.scopeId,
        documents.ownerUserId,
        documents.visibility,
        documents.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "document_transaction_links_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    index("document_transaction_links_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("document_transaction_links_ws_scope_doc_idx").on(
      table.workspaceId,
      table.scopeId,
      table.documentId,
    ),
    index("document_transaction_links_ws_scope_tx_idx").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
    ),
    check(
      "document_transaction_links_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "document_transaction_links_allocated_minor_check",
      sql`${table.allocatedMinor} > 0`,
    ),
    check(
      "document_transaction_links_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const receiptItems = pgTable(
  "receipt_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    documentId: uuid("document_id").notNull(),
    lineNo: integer("line_no").notNull(),
    label: text("label").notNull(),
    quantityMilli: integer("quantity_milli").notNull().default(1000),
    grossMinor: bigint("gross_minor", { mode: "bigint" }).notNull(),
    discountMinor: bigint("discount_minor", { mode: "bigint" })
      .notNull()
      .default(0n),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    categoryId: uuid("category_id"),
    assetId: uuid("asset_id"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("receipt_items_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("receipt_items_ws_scope_doc_line_unique").on(
      table.workspaceId,
      table.scopeId,
      table.documentId,
      table.lineNo,
    ),
    foreignKey({
      name: "receipt_items_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "receipt_items_document_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.documentId,
      ],
      foreignColumns: [
        documents.workspaceId,
        documents.scopeId,
        documents.ownerUserId,
        documents.visibility,
        documents.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "receipt_items_category_fk",
      columns: [table.workspaceId, table.scopeId, table.categoryId],
      foreignColumns: [categories.workspaceId, categories.scopeId, categories.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "receipt_items_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    index("receipt_items_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("receipt_items_ws_scope_doc_line_idx").on(
      table.workspaceId,
      table.scopeId,
      table.documentId,
      table.lineNo,
    ),
    index("receipt_items_ws_scope_category_idx")
      .on(table.workspaceId, table.scopeId, table.categoryId)
      .where(sql`${table.categoryId} IS NOT NULL`),
    index("receipt_items_ws_scope_asset_idx")
      .on(table.workspaceId, table.scopeId, table.assetId)
      .where(sql`${table.assetId} IS NOT NULL`),
    check(
      "receipt_items_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("receipt_items_line_no_check", sql`${table.lineNo} >= 1`),
    check(
      "receipt_items_label_check",
      sql`char_length(btrim(${table.label})) BETWEEN 1 AND 200`,
    ),
    check("receipt_items_quantity_milli_check", sql`${table.quantityMilli} > 0`),
    check("receipt_items_gross_minor_check", sql`${table.grossMinor} >= 0`),
    check(
      "receipt_items_discount_minor_check",
      sql`${table.discountMinor} >= 0`,
    ),
    check(
      "receipt_items_amount_minor_check",
      sql`${table.amountMinor} = ${table.grossMinor} - ${table.discountMinor}`,
    ),
    check(
      "receipt_items_notes_check",
      sql`${table.notes} IS NULL OR char_length(${table.notes}) <= 500`,
    ),
    check("receipt_items_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const documentWarrantyAlerts = pgTable(
  "document_warranty_alerts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    documentId: uuid("document_id").notNull(),
    assetId: uuid("asset_id"),
    warrantyKind: text("warranty_kind").$type<DocumentWarrantyKind>().notNull(),
    dueOn: date("due_on", { mode: "string" }).notNull(),
    windowDays: integer("window_days").notNull(),
    status: text("status")
      .$type<DocumentWarrantyAlertStatus>()
      .notNull()
      .default("active"),
    notifiedAt: timestamp("notified_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("document_warranty_alerts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("document_warranty_alerts_dedup_unique").on(
      table.workspaceId,
      table.scopeId,
      table.documentId,
      table.warrantyKind,
      table.dueOn,
      table.windowDays,
    ),
    foreignKey({
      name: "document_warranty_alerts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "document_warranty_alerts_document_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.documentId,
      ],
      foreignColumns: [
        documents.workspaceId,
        documents.scopeId,
        documents.ownerUserId,
        documents.visibility,
        documents.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "document_warranty_alerts_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    index("document_warranty_alerts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("document_warranty_alerts_ws_scope_doc_idx").on(
      table.workspaceId,
      table.scopeId,
      table.documentId,
    ),
    index("document_warranty_alerts_ws_scope_active_due_idx")
      .on(table.workspaceId, table.scopeId, table.dueOn, table.id)
      .where(sql`${table.status} = 'active'`),
    index("document_warranty_alerts_ws_scope_asset_idx")
      .on(table.workspaceId, table.scopeId, table.assetId)
      .where(sql`${table.assetId} IS NOT NULL`),
    check(
      "document_warranty_alerts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "document_warranty_alerts_kind_check",
      sql`${table.warrantyKind} IN ('warranty', 'statutory')`,
    ),
    check(
      "document_warranty_alerts_window_days_check",
      sql`${table.windowDays} IN (30, 7)`,
    ),
    check(
      "document_warranty_alerts_status_check",
      sql`${table.status} IN ('active', 'acknowledged', 'cancelled')`,
    ),
    check(
      "document_warranty_alerts_cancelled_at_check",
      sql`(${table.status} = 'cancelled') = (${table.cancelledAt} IS NOT NULL)`,
    ),
    check(
      "document_warranty_alerts_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const aiSettings = pgTable(
  "ai_settings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull(),
    consentReceiptOcr: boolean("consent_receipt_ocr").notNull().default(false),
    consentCategorySuggestions: boolean("consent_category_suggestions")
      .notNull()
      .default(false),
    consentBankPdfPreview: boolean("consent_bank_pdf_preview")
      .notNull()
      .default(false),
    consentAssistant: boolean("consent_assistant").notNull().default(false),
    consentUpdatedAt: timestamp("consent_updated_at", { withTimezone: true }),
    providerMode: text("provider_mode")
      .$type<AiProviderMode>()
      .notNull()
      .default("disabled"),
    cloudProvider: text("cloud_provider").$type<AiCloudProvider>(),
    cloudBaseUrl: text("cloud_base_url"),
    cloudProtocolProfile: text(
      "cloud_protocol_profile",
    ).$type<AiCloudProtocolProfile>(),
    modelName: text("model_name"),
    localModelName: text("local_model_name"),
    apiKeyVersionId: uuid("api_key_version_id"),
    apiKeyVersion: integer("api_key_version"),
    apiKeyNonce: bytea("api_key_nonce"),
    apiKeyTag: bytea("api_key_tag"),
    apiKeyCiphertext: bytea("api_key_ciphertext"),
    apiKeyHint: text("api_key_hint"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("ai_settings_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("ai_settings_ws_scope_owner_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
    ),
    foreignKey({
      name: "ai_settings_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "ai_settings_api_key_version_fk",
      columns: [table.workspaceId, table.scopeId, table.apiKeyVersionId],
      foreignColumns: [keyVersions.workspaceId, keyVersions.scopeId, keyVersions.id],
    }).onDelete("restrict"),
    index("ai_settings_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("ai_settings_api_key_version_idx")
      .on(table.workspaceId, table.scopeId, table.apiKeyVersionId)
      .where(sql`${table.apiKeyVersionId} IS NOT NULL`),
    check("ai_settings_visibility_check", sql`${table.visibility} = 'private'`),
    check(
      "ai_settings_provider_mode_check",
      sql`${table.providerMode} IN ('disabled', 'cloud_byok', 'local_operator')`,
    ),
    check(
      "ai_settings_cloud_provider_check",
      sql`${table.cloudProvider} IS NULL OR ${table.cloudProvider} IN ('openai', 'anthropic', 'gemini', 'openai_compatible')`,
    ),
    check(
      "ai_settings_cloud_protocol_profile_check",
      sql`${table.cloudProtocolProfile} IS NULL OR ${table.cloudProtocolProfile} IN ('openai_responses', 'openai_chat_completions', 'anthropic_messages', 'gemini_generate_content')`,
    ),
    check(
      "ai_settings_native_provider_base_url_check",
      sql`${table.cloudProvider} IS NULL OR ${table.cloudProvider} NOT IN ('anthropic', 'gemini') OR ${table.cloudBaseUrl} IS NULL`,
    ),
    check(
      "ai_settings_cloud_protocol_profile_compat_check",
      sql`${table.cloudProtocolProfile} IS NULL OR ((${table.cloudProvider} = 'anthropic' AND ${table.cloudProtocolProfile} = 'anthropic_messages') OR (${table.cloudProvider} = 'gemini' AND ${table.cloudProtocolProfile} = 'gemini_generate_content') OR ((${table.cloudProvider} IN ('openai', 'openai_compatible') OR ${table.cloudProvider} IS NULL) AND ${table.cloudProtocolProfile} IN ('openai_responses', 'openai_chat_completions')))`,
    ),
    check(
      "ai_settings_cloud_base_url_check",
      sql`${table.cloudBaseUrl} IS NULL OR (char_length(${table.cloudBaseUrl}) <= 255 AND ${table.cloudBaseUrl} ~ '^https://')`,
    ),
    check(
      "ai_settings_model_name_check",
      sql`${table.modelName} IS NULL OR char_length(btrim(${table.modelName})) BETWEEN 1 AND 128`,
    ),
    check(
      "ai_settings_local_model_name_check",
      sql`${table.localModelName} IS NULL OR char_length(btrim(${table.localModelName})) BETWEEN 1 AND 128`,
    ),
    check(
      "ai_settings_api_key_version_check",
      sql`${table.apiKeyVersion} IS NULL OR ${table.apiKeyVersion} >= 1`,
    ),
    check(
      "ai_settings_api_key_nonce_check",
      sql`${table.apiKeyNonce} IS NULL OR octet_length(${table.apiKeyNonce}) = 12`,
    ),
    check(
      "ai_settings_api_key_tag_check",
      sql`${table.apiKeyTag} IS NULL OR octet_length(${table.apiKeyTag}) = 16`,
    ),
    check(
      "ai_settings_api_key_ciphertext_check",
      sql`${table.apiKeyCiphertext} IS NULL OR octet_length(${table.apiKeyCiphertext}) > 0`,
    ),
    check(
      "ai_settings_api_key_hint_check",
      sql`${table.apiKeyHint} IS NULL OR char_length(${table.apiKeyHint}) <= 16`,
    ),
    check(
      "ai_settings_api_key_envelope_completeness_check",
      sql`(${table.apiKeyVersionId} IS NULL AND ${table.apiKeyVersion} IS NULL AND ${table.apiKeyNonce} IS NULL AND ${table.apiKeyTag} IS NULL AND ${table.apiKeyCiphertext} IS NULL AND ${table.apiKeyHint} IS NULL) OR (${table.apiKeyVersionId} IS NOT NULL AND ${table.apiKeyVersion} IS NOT NULL AND ${table.apiKeyNonce} IS NOT NULL AND ${table.apiKeyTag} IS NOT NULL AND ${table.apiKeyCiphertext} IS NOT NULL)`,
    ),
    check("ai_settings_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const aiDrafts = pgTable(
  "ai_drafts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    draftKind: text("draft_kind").$type<AiDraftKind>().notNull(),
    documentId: uuid("document_id"),
    transactionId: uuid("transaction_id"),
    status: text("status")
      .$type<AiDraftStatus>()
      .notNull()
      .default("pending"),
    providerMode: text("provider_mode")
      .$type<Exclude<AiProviderMode, "disabled">>()
      .notNull(),
    modelName: text("model_name").notNull(),
    payloadJson: jsonb("payload_json")
      .$type<Record<string, unknown>>()
      .notNull(),
    createdByUserId: uuid("created_by_user_id").notNull(),
    decidedByUserId: uuid("decided_by_user_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("ai_drafts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "ai_drafts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "ai_drafts_document_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.documentId,
      ],
      foreignColumns: [
        documents.workspaceId,
        documents.scopeId,
        documents.ownerUserId,
        documents.visibility,
        documents.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "ai_drafts_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [transactions.workspaceId, transactions.scopeId, transactions.id],
    }).onDelete("restrict"),
    index("ai_drafts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("ai_drafts_ws_scope_status_expires_idx").on(
      table.workspaceId,
      table.scopeId,
      table.status,
      table.expiresAt,
    ),
    index("ai_drafts_ws_scope_doc_idx")
      .on(table.workspaceId, table.scopeId, table.documentId)
      .where(sql`${table.documentId} IS NOT NULL`),
    index("ai_drafts_ws_scope_tx_idx")
      .on(table.workspaceId, table.scopeId, table.transactionId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    check(
      "ai_drafts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "ai_drafts_draft_kind_check",
      sql`${table.draftKind} IN ('receipt_ocr', 'category_suggestion', 'bank_pdf_preview')`,
    ),
    check(
      "ai_drafts_status_check",
      sql`${table.status} IN ('pending', 'approved', 'rejected', 'expired')`,
    ),
    check(
      "ai_drafts_provider_mode_check",
      sql`${table.providerMode} IN ('cloud_byok', 'local_operator')`,
    ),
    check(
      "ai_drafts_model_name_check",
      sql`char_length(btrim(${table.modelName})) BETWEEN 1 AND 128`,
    ),
    check(
      "ai_drafts_expires_at_check",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
    check("ai_drafts_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const aiProposals = pgTable(
  "ai_proposals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    proposalKind: text("proposal_kind").$type<AiProposalKind>().notNull(),
    status: text("status")
      .$type<AiProposalStatus>()
      .notNull()
      .default("pending"),
    sourceMode: text("source_mode")
      .$type<AiProposalSourceMode>()
      .notNull()
      .default("assistant_llm"),
    title: text("title").notNull(),
    rationale: text("rationale").notNull(),
    payloadJson: jsonb("payload_json")
      .$type<Record<string, unknown>>()
      .notNull(),
    approvedOverridesJson: jsonb("approved_overrides_json").$type<
      Record<string, unknown>
    >(),
    createdByUserId: uuid("created_by_user_id").notNull(),
    decidedByUserId: uuid("decided_by_user_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    appliedResourceId: uuid("applied_resource_id"),
    appliedResourceKind: text("applied_resource_kind"),
    appliedScopeId: uuid("applied_scope_id"),
    appliedSummaryJson: jsonb("applied_summary_json").$type<
      Record<string, unknown>
    >(),
    stagedDocumentId: uuid("staged_document_id"),
    applyingStartedAt: timestamp("applying_started_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("ai_proposals_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "ai_proposals_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("ai_proposals_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("ai_proposals_ws_scope_status_expires_idx").on(
      table.workspaceId,
      table.scopeId,
      table.status,
      table.expiresAt,
    ),
    foreignKey({
      name: "ai_proposals_staged_document_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.stagedDocumentId,
      ],
      foreignColumns: [
        documents.workspaceId,
        documents.scopeId,
        documents.ownerUserId,
        documents.visibility,
        documents.id,
      ],
    }),
    index("ai_proposals_staged_doc_idx")
      .on(table.workspaceId, table.scopeId, table.stagedDocumentId)
      .where(sql`${table.stagedDocumentId} IS NOT NULL`),
    index("ai_proposals_pending_scope_idx")
      .on(table.workspaceId, table.scopeId, table.expiresAt)
      .where(sql`${table.status} IN ('pending', 'applying')`),
    check(
      "ai_proposals_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "ai_proposals_source_mode_check",
      sql`${table.sourceMode} IN ('assistant_llm', 'local_command', 'local_quick_action', 'chat_receipt', 'mcp_external')`,
    ),
    check(
      "ai_proposals_proposal_kind_check",
      sql`${table.proposalKind} IN ('propose_rule', 'propose_budget', 'propose_goal', 'propose_transaction', 'propose_transaction_update', 'propose_receipt_commit', 'propose_refresh_free_quotes', 'propose_account', 'propose_account_archive', 'propose_category', 'propose_tag', 'propose_subscription', 'propose_subscription_update', 'propose_contract', 'propose_contract_update', 'propose_project', 'propose_personal_loan', 'propose_household_settlement', 'propose_inbox_book', 'propose_manual_valuation', 'propose_crypto_holding', 'propose_metal_holding', 'propose_bond_lot', 'propose_portfolio_trade', 'propose_property_asset', 'propose_asset_cost', 'propose_business_cost', 'propose_budget_update', 'propose_goal_update', 'propose_rule_update', 'propose_workspace_modules')`,
    ),
    check(
      "ai_proposals_status_check",
      sql`${table.status} IN ('pending', 'applying', 'approved', 'rejected')`,
    ),
    check(
      "ai_proposals_applying_started_check",
      sql`(${table.status} = 'applying') = (${table.applyingStartedAt} IS NOT NULL)`,
    ),
    check(
      "ai_proposals_title_check",
      sql`char_length(btrim(${table.title})) BETWEEN 1 AND 200`,
    ),
    check(
      "ai_proposals_rationale_check",
      sql`char_length(btrim(${table.rationale})) BETWEEN 1 AND 1000`,
    ),
    check(
      "ai_proposals_expires_at_check",
      sql`${table.expiresAt} > ${table.createdAt} AND ${table.expiresAt} <= ${table.createdAt} + interval '7 days'`,
    ),
    check("ai_proposals_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const instruments = pgTable(
  "instruments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    isin: text("isin"),
    mic: text("mic"),
    symbol: text("symbol").notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<InstrumentKind>().notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    scale: smallint("scale").notNull().default(8),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("instruments_isin_mic_ccy_uidx")
      .on(table.isin, sql`COALESCE(${table.mic}, '')`, table.currency)
      .where(sql`${table.isin} IS NOT NULL`),
    uniqueIndex("instruments_symbol_mic_ccy_kind_uidx")
      .on(
        table.symbol,
        sql`COALESCE(${table.mic}, '')`,
        table.currency,
        table.kind,
      )
      .where(sql`${table.isin} IS NULL`),
    index("instruments_isin_idx")
      .on(table.isin)
      .where(sql`${table.isin} IS NOT NULL`),
    index("instruments_symbol_idx").on(table.symbol),
    check(
      "instruments_isin_check",
      sql`${table.isin} IS NULL OR (${table.isin} = upper(btrim(${table.isin})) AND length(${table.isin}) BETWEEN 2 AND 32)`,
    ),
    check(
      "instruments_mic_check",
      sql`${table.mic} IS NULL OR (${table.mic} = upper(btrim(${table.mic})) AND length(${table.mic}) BETWEEN 2 AND 16)`,
    ),
    check(
      "instruments_symbol_check",
      sql`length(btrim(${table.symbol})) BETWEEN 1 AND 64`,
    ),
    check(
      "instruments_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 200`,
    ),
    check(
      "instruments_kind_check",
      sql`${table.kind} IN ('equity', 'etf', 'fund', 'bond', 'crypto', 'metal', 'other')`,
    ),
    check("instruments_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check("instruments_scale_check", sql`${table.scale} BETWEEN 0 AND 18`),
  ],
);

export const portfolios = pgTable(
  "portfolios",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    taxWrapper: text("tax_wrapper")
      .$type<PortfolioTaxWrapper>()
      .notNull()
      .default("taxable"),
    assetClass: text("asset_class")
      .$type<PortfolioAssetClass>()
      .notNull()
      .default("mixed"),
    currency: text("currency").$type<Currency>().notNull(),
    brokerName: text("broker_name"),
    settlementAccountId: uuid("settlement_account_id"),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("portfolios_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("portfolios_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "portfolios_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "portfolios_settlement_account_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.settlementAccountId,
      ],
      foreignColumns: [
        accounts.workspaceId,
        accounts.scopeId,
        accounts.ownerUserId,
        accounts.visibility,
        accounts.id,
      ],
    }).onDelete("restrict"),
    index("portfolios_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("portfolios_ws_scope_active_idx")
      .on(table.workspaceId, table.scopeId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    index("portfolios_ws_scope_settlement_idx")
      .on(table.workspaceId, table.scopeId, table.settlementAccountId)
      .where(sql`${table.settlementAccountId} IS NOT NULL`),
    uniqueIndex("portfolios_oki_settlement_account_uidx")
      .on(table.workspaceId, table.scopeId, table.settlementAccountId)
      .where(
        sql`${table.taxWrapper} = 'oki' AND ${table.settlementAccountId} IS NOT NULL`,
      ),
    check(
      "portfolios_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "portfolios_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check(
      "portfolios_tax_wrapper_check",
      sql`${table.taxWrapper} IN ('taxable', 'ike', 'ikze', 'oipe', 'ppe', 'ppk', 'oki', 'other')`,
    ),
    check(
      "portfolios_asset_class_check",
      sql`${table.assetClass} IN ('mixed', 'equity', 'etf', 'fund', 'bond', 'crypto', 'metal')`,
    ),
    check("portfolios_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      "portfolios_broker_name_check",
      sql`${table.brokerName} IS NULL OR length(btrim(${table.brokerName})) BETWEEN 1 AND 120`,
    ),
    check(
      "portfolios_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("portfolios_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const trades = pgTable(
  "trades",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    portfolioId: uuid("portfolio_id").notNull(),
    instrumentId: uuid("instrument_id").references(() => instruments.id, {
      onDelete: "restrict",
    }),
    kind: text("kind").$type<TradeKind>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    sequence: integer("sequence").notNull().default(0),
    taxDay: date("tax_day", { mode: "string" }).notNull(),
    qtyAtoms: numeric("qty_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    qtyScale: smallint("qty_scale"),
    grossMinor: bigint("gross_minor", { mode: "bigint" }),
    grossCurrency: text("gross_currency").$type<Currency>(),
    feeMinor: bigint("fee_minor", { mode: "bigint" }).notNull().default(0n),
    feeCurrency: text("fee_currency").$type<Currency>(),
    splitN: numeric("split_n", { precision: 78, scale: 0, mode: "bigint" }),
    splitD: numeric("split_d", { precision: 78, scale: 0, mode: "bigint" }),
    externalId: text("external_id"),
    settlementAccountId: uuid("settlement_account_id"),
    linkedTransactionId: uuid("linked_transaction_id"),
    cashPosted: boolean("cash_posted").notNull().default(false),
    status: text("status").$type<TradeStatus>().notNull().default("active"),
    version: integer("version").notNull().default(1),
    supersedesTradeId: uuid("supersedes_trade_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("trades_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "trades_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "trades_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "trades_settlement_account_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.settlementAccountId,
      ],
      foreignColumns: [
        accounts.workspaceId,
        accounts.scopeId,
        accounts.ownerUserId,
        accounts.visibility,
        accounts.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "trades_linked_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.linkedTransactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "trades_supersedes_fk",
      columns: [table.workspaceId, table.scopeId, table.supersedesTradeId],
      foreignColumns: [table.workspaceId, table.scopeId, table.id],
    }).onDelete("restrict"),
    index("trades_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("trades_ws_scope_portfolio_order_idx").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
      table.occurredAt,
      table.sequence,
      table.id,
    ),
    index("trades_ws_scope_portfolio_inst_order_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.portfolioId,
        table.instrumentId,
        table.occurredAt,
        table.sequence,
        table.id,
      )
      .where(sql`${table.instrumentId} IS NOT NULL`),
    index("trades_ws_scope_settlement_idx")
      .on(table.workspaceId, table.scopeId, table.settlementAccountId)
      .where(sql`${table.settlementAccountId} IS NOT NULL`),
    uniqueIndex("trades_ws_scope_portfolio_external_active_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.portfolioId,
        table.externalId,
      )
      .where(
        sql`${table.externalId} IS NOT NULL AND ${table.status} = 'active'`,
      ),
    uniqueIndex("trades_ws_scope_portfolio_external_version_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.portfolioId,
        table.externalId,
        table.version,
      )
      .where(sql`${table.externalId} IS NOT NULL`),
    uniqueIndex("trades_ws_scope_linked_tx_uidx")
      .on(table.workspaceId, table.scopeId, table.linkedTransactionId)
      .where(sql`${table.linkedTransactionId} IS NOT NULL`),
    check(
      "trades_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "trades_kind_check",
      sql`${table.kind} IN ('buy', 'sell', 'split', 'fee', 'dividend', 'deposit', 'withdrawal')`,
    ),
    check("trades_sequence_check", sql`${table.sequence} >= 0`),
    check("trades_fee_minor_check", sql`${table.feeMinor} >= 0`),
    check(
      "trades_gross_currency_check",
      sql`${table.grossCurrency} IS NULL OR ${table.grossCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "trades_fee_currency_check",
      sql`${table.feeCurrency} IS NULL OR ${table.feeCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "trades_external_id_check",
      sql`${table.externalId} IS NULL OR length(btrim(${table.externalId})) BETWEEN 1 AND 256`,
    ),
    check(
      "trades_status_check",
      sql`${table.status} IN ('active', 'superseded', 'voided')`,
    ),
    check("trades_version_check", sql`${table.version} >= 1`),
    check("trades_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const contributionLimits = pgTable(
  "contribution_limits",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    country: text("country").notNull().default("PL"),
    year: integer("year").notNull(),
    kind: text("kind").$type<ContributionKind>().notNull(),
    employmentProfile: text("employment_profile").notNull().default("standard"),
    allowedMinor: bigint("allowed_minor", { mode: "bigint" }),
    rateBps: integer("rate_bps"),
    currency: text("currency").$type<Currency>().notNull().default("PLN"),
    source: text("source").notNull(),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("contribution_limits_country_year_kind_profile_version_unique").on(
      table.country,
      table.year,
      table.kind,
      table.employmentProfile,
      table.version,
    ),
    index("contribution_limits_lookup_idx").on(
      table.country,
      table.year,
      table.kind,
      table.employmentProfile,
      table.version,
    ),
    check("contribution_limits_country_check", sql`${table.country} ~ '^[A-Z]{2}$'`),
    check(
      "contribution_limits_year_check",
      sql`${table.year} BETWEEN 1999 AND 2100`,
    ),
    check(
      "contribution_limits_kind_check",
      sql`${table.kind} IN ('ike', 'ikze', 'oipe', 'ppe', 'ppk')`,
    ),
    check(
      "contribution_limits_employment_profile_check",
      sql`length(btrim(${table.employmentProfile})) BETWEEN 1 AND 64`,
    ),
    check(
      "contribution_limits_allowed_minor_check",
      sql`${table.allowedMinor} IS NULL OR ${table.allowedMinor} >= 0`,
    ),
    check(
      "contribution_limits_rate_bps_check",
      sql`${table.rateBps} IS NULL OR (${table.rateBps} >= 0 AND ${table.rateBps} <= 10000)`,
    ),
    check(
      "contribution_limits_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "contribution_limits_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 128`,
    ),
    check("contribution_limits_version_check", sql`${table.version} >= 1`),
  ],
);

export const contributions = pgTable(
  "contributions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    portfolioId: uuid("portfolio_id"),
    year: integer("year").notNull(),
    kind: text("kind").$type<ContributionKind>().notNull(),
    employmentProfile: text("employment_profile").notNull().default("standard"),
    party: text("party").$type<ContributionParty>().notNull().default("self"),
    paidMinor: bigint("paid_minor", { mode: "bigint" }).notNull(),
    payrollMinor: bigint("payroll_minor", { mode: "bigint" }),
    currency: text("currency").$type<Currency>().notNull().default("PLN"),
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    source: text("source").notNull().default("manual"),
    version: integer("version").notNull().default(1),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("contributions_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "contributions_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "contributions_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    index("contributions_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("contributions_ws_scope_year_kind_idx").on(
      table.workspaceId,
      table.scopeId,
      table.year,
      table.kind,
      table.occurredOn,
      table.id,
    ),
    index("contributions_ws_scope_portfolio_idx")
      .on(table.workspaceId, table.scopeId, table.portfolioId)
      .where(sql`${table.portfolioId} IS NOT NULL`),
    check(
      "contributions_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("contributions_year_check", sql`${table.year} BETWEEN 1999 AND 2100`),
    check(
      "contributions_kind_check",
      sql`${table.kind} IN ('ike', 'ikze', 'oipe', 'ppe', 'ppk')`,
    ),
    check(
      "contributions_employment_profile_check",
      sql`length(btrim(${table.employmentProfile})) BETWEEN 1 AND 64`,
    ),
    check(
      "contributions_party_check",
      sql`${table.party} IN ('employee', 'employer', 'self')`,
    ),
    check("contributions_paid_minor_check", sql`${table.paidMinor} > 0`),
    check(
      "contributions_payroll_minor_check",
      sql`${table.payrollMinor} IS NULL OR ${table.payrollMinor} >= 0`,
    ),
    check(
      "contributions_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "contributions_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 128`,
    ),
    check("contributions_version_check", sql`${table.version} >= 1`),
    check(
      "contributions_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("contributions_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const lotRuns = pgTable(
  "lot_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    portfolioId: uuid("portfolio_id").notNull(),
    generation: integer("generation").notNull(),
    isCurrent: boolean("is_current").notNull().default(true),
    reason: text("reason").$type<LotRunReason>().notNull().default("initial"),
    triggerTradeId: uuid("trigger_trade_id"),
    calcVersion: text("calc_version").notNull().default("fifo.v1"),
    fxPendingCount: integer("fx_pending_count").notNull().default(0),
    eventCount: integer("event_count").notNull().default(0),
    lotCount: integer("lot_count").notNull().default(0),
    matchCount: integer("match_count").notNull().default(0),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("lot_runs_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("lot_runs_ws_scope_port_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
      table.id,
    ),
    unique("lot_runs_ws_scope_port_gen_unique").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
      table.generation,
    ),
    foreignKey({
      name: "lot_runs_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "lot_runs_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "lot_runs_trigger_trade_fk",
      columns: [table.workspaceId, table.scopeId, table.triggerTradeId],
      foreignColumns: [trades.workspaceId, trades.scopeId, trades.id],
    }).onDelete("restrict"),
    index("lot_runs_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("lot_runs_ws_scope_port_current_uidx")
      .on(table.workspaceId, table.scopeId, table.portfolioId)
      .where(sql`${table.isCurrent} = true`),
    index("lot_runs_ws_scope_port_gen_idx").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
      table.generation,
    ),
    index("lot_runs_ws_scope_trigger_trade_idx")
      .on(table.workspaceId, table.scopeId, table.triggerTradeId)
      .where(sql`${table.triggerTradeId} IS NOT NULL`),
    check(
      "lot_runs_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("lot_runs_generation_check", sql`${table.generation} >= 1`),
    check(
      "lot_runs_reason_check",
      sql`${table.reason} IN ('initial', 'trade_inserted', 'backdated_trade', 'supersede', 'void', 'fx_revision', 'manual')`,
    ),
    check(
      "lot_runs_calc_version_check",
      sql`length(btrim(${table.calcVersion})) BETWEEN 1 AND 64`,
    ),
    check("lot_runs_fx_pending_count_check", sql`${table.fxPendingCount} >= 0`),
    check("lot_runs_event_count_check", sql`${table.eventCount} >= 0`),
    check("lot_runs_lot_count_check", sql`${table.lotCount} >= 0`),
    check("lot_runs_match_count_check", sql`${table.matchCount} >= 0`),
    check("lot_runs_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const lots = pgTable(
  "lots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    runId: uuid("run_id").notNull(),
    recalcGeneration: integer("recalc_generation").notNull(),
    isCurrent: boolean("is_current").notNull().default(true),
    portfolioId: uuid("portfolio_id").notNull(),
    instrumentId: uuid("instrument_id")
      .notNull()
      .references(() => instruments.id, { onDelete: "restrict" }),
    buyTradeId: uuid("buy_trade_id").notNull(),
    lotIndex: integer("lot_index").notNull().default(0),
    acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull(),
    acquiredSequence: integer("acquired_sequence").notNull().default(0),
    taxDay: date("tax_day", { mode: "string" }).notNull(),
    originalQtyAtoms: numeric("original_qty_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    basisQtyAtoms: numeric("basis_qty_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    remainingQtyAtoms: numeric("remaining_qty_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    qtyScale: smallint("qty_scale").notNull(),
    buyGrossPln: bigint("buy_gross_pln", { mode: "bigint" }).notNull(),
    buyFeePln: bigint("buy_fee_pln", { mode: "bigint" }).notNull().default(0n),
    costBasisPln: bigint("cost_basis_pln", { mode: "bigint" }).notNull(),
    basisCostPln: bigint("basis_cost_pln", { mode: "bigint" }).notNull(),
    remainingCostBasisPln: bigint("remaining_cost_basis_pln", {
      mode: "bigint",
    }).notNull(),
    grossFxTableNumber: text("gross_fx_table_number"),
    grossFxEffectiveDay: date("gross_fx_effective_day", { mode: "string" }),
    grossFxRateN: numeric("gross_fx_rate_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    grossFxRateD: numeric("gross_fx_rate_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    feeFxTableNumber: text("fee_fx_table_number"),
    feeFxEffectiveDay: date("fee_fx_effective_day", { mode: "string" }),
    feeFxRateN: numeric("fee_fx_rate_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    feeFxRateD: numeric("fee_fx_rate_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    calcVersion: text("calc_version").notNull().default("fifo.v1"),
    fxPending: boolean("fx_pending").notNull().default(false),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("lots_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("lots_ws_scope_port_run_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
      table.runId,
      table.id,
    ),
    unique("lots_ws_scope_run_buy_idx_unique").on(
      table.workspaceId,
      table.scopeId,
      table.runId,
      table.buyTradeId,
      table.lotIndex,
    ),
    foreignKey({
      name: "lots_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "lots_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "lots_run_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.portfolioId,
        table.runId,
      ],
      foreignColumns: [
        lotRuns.workspaceId,
        lotRuns.scopeId,
        lotRuns.portfolioId,
        lotRuns.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "lots_buy_trade_fk",
      columns: [table.workspaceId, table.scopeId, table.buyTradeId],
      foreignColumns: [trades.workspaceId, trades.scopeId, trades.id],
    }).onDelete("restrict"),
    index("lots_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("lots_ws_scope_run_idx").on(
      table.workspaceId,
      table.scopeId,
      table.runId,
    ),
    index("lots_ws_scope_port_inst_current_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.portfolioId,
        table.instrumentId,
        table.acquiredAt,
        table.acquiredSequence,
        table.buyTradeId,
      )
      .where(sql`${table.isCurrent} = true`),
    uniqueIndex("lots_ws_scope_port_buy_current_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.portfolioId,
        table.buyTradeId,
        table.lotIndex,
      )
      .where(sql`${table.isCurrent} = true`),
    index("lots_ws_scope_buy_trade_idx").on(
      table.workspaceId,
      table.scopeId,
      table.buyTradeId,
    ),
    index("lots_instrument_idx").on(table.instrumentId),
    check(
      "lots_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("lots_recalc_generation_check", sql`${table.recalcGeneration} >= 1`),
    check("lots_lot_index_check", sql`${table.lotIndex} >= 0`),
    check("lots_acquired_sequence_check", sql`${table.acquiredSequence} >= 0`),
    check("lots_original_qty_atoms_check", sql`${table.originalQtyAtoms} > 0`),
    check("lots_basis_qty_atoms_check", sql`${table.basisQtyAtoms} > 0`),
    check(
      "lots_remaining_qty_atoms_check",
      sql`${table.remainingQtyAtoms} >= 0`,
    ),
    check("lots_qty_scale_check", sql`${table.qtyScale} BETWEEN 0 AND 18`),
    check("lots_buy_gross_pln_check", sql`${table.buyGrossPln} >= 0`),
    check("lots_buy_fee_pln_check", sql`${table.buyFeePln} >= 0`),
    check(
      "lots_cost_basis_pln_check",
      sql`${table.costBasisPln} >= 0 AND ${table.costBasisPln} = ${table.buyGrossPln} + ${table.buyFeePln}`,
    ),
    check("lots_basis_cost_pln_check", sql`${table.basisCostPln} >= 0`),
    check(
      "lots_remaining_cost_basis_pln_check",
      sql`${table.remainingCostBasisPln} >= 0`,
    ),
    check(
      "lots_calc_version_check",
      sql`length(btrim(${table.calcVersion})) BETWEEN 1 AND 64`,
    ),
    check("lots_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const lotMatches = pgTable(
  "lot_matches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    runId: uuid("run_id").notNull(),
    recalcGeneration: integer("recalc_generation").notNull(),
    isCurrent: boolean("is_current").notNull().default(true),
    portfolioId: uuid("portfolio_id").notNull(),
    instrumentId: uuid("instrument_id")
      .notNull()
      .references(() => instruments.id, { onDelete: "restrict" }),
    lotId: uuid("lot_id").notNull(),
    buyTradeId: uuid("buy_trade_id").notNull(),
    sellTradeId: uuid("sell_trade_id").notNull(),
    matchKind: text("match_kind")
      .$type<LotMatchKind>()
      .notNull()
      .default("sell"),
    matchIndex: integer("match_index").notNull(),
    acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull(),
    acquiredTaxDay: date("acquired_tax_day", { mode: "string" }).notNull(),
    disposedAt: timestamp("disposed_at", { withTimezone: true }).notNull(),
    disposedTaxDay: date("disposed_tax_day", { mode: "string" }).notNull(),
    matchedQtyAtoms: numeric("matched_qty_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    qtyScale: smallint("qty_scale").notNull(),
    fractionalNum: numeric("fractional_num", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    fractionalDen: numeric("fractional_den", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    costBasisPln: bigint("cost_basis_pln", { mode: "bigint" }).notNull(),
    grossProceedsPln: bigint("gross_proceeds_pln", {
      mode: "bigint",
    }).notNull(),
    sellFeePln: bigint("sell_fee_pln", { mode: "bigint" })
      .notNull()
      .default(0n),
    netProceedsPln: bigint("net_proceeds_pln", { mode: "bigint" }).notNull(),
    realizedGainPln: bigint("realized_gain_pln", { mode: "bigint" }).notNull(),
    grossFxTableNumber: text("gross_fx_table_number"),
    grossFxEffectiveDay: date("gross_fx_effective_day", { mode: "string" }),
    grossFxRateN: numeric("gross_fx_rate_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    grossFxRateD: numeric("gross_fx_rate_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    feeFxTableNumber: text("fee_fx_table_number"),
    feeFxEffectiveDay: date("fee_fx_effective_day", { mode: "string" }),
    feeFxRateN: numeric("fee_fx_rate_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    feeFxRateD: numeric("fee_fx_rate_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    calcVersion: text("calc_version").notNull().default("fifo.v1"),
    fxPending: boolean("fx_pending").notNull().default(false),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("lot_matches_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("lot_matches_ws_scope_run_match_idx_unique").on(
      table.workspaceId,
      table.scopeId,
      table.runId,
      table.matchIndex,
    ),
    foreignKey({
      name: "lot_matches_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "lot_matches_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "lot_matches_run_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.portfolioId,
        table.runId,
      ],
      foreignColumns: [
        lotRuns.workspaceId,
        lotRuns.scopeId,
        lotRuns.portfolioId,
        lotRuns.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "lot_matches_lot_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.portfolioId,
        table.runId,
        table.lotId,
      ],
      foreignColumns: [
        lots.workspaceId,
        lots.scopeId,
        lots.portfolioId,
        lots.runId,
        lots.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "lot_matches_buy_trade_fk",
      columns: [table.workspaceId, table.scopeId, table.buyTradeId],
      foreignColumns: [trades.workspaceId, trades.scopeId, trades.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "lot_matches_sell_trade_fk",
      columns: [table.workspaceId, table.scopeId, table.sellTradeId],
      foreignColumns: [trades.workspaceId, trades.scopeId, trades.id],
    }).onDelete("restrict"),
    index("lot_matches_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("lot_matches_ws_scope_run_idx").on(
      table.workspaceId,
      table.scopeId,
      table.runId,
      table.matchIndex,
    ),
    index("lot_matches_ws_scope_port_current_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.portfolioId,
        table.disposedTaxDay,
        table.matchIndex,
      )
      .where(sql`${table.isCurrent} = true`),
    index("lot_matches_ws_scope_port_history_idx").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
      table.recalcGeneration,
      table.matchIndex,
    ),
    index("lot_matches_ws_scope_lot_idx").on(
      table.workspaceId,
      table.scopeId,
      table.lotId,
    ),
    index("lot_matches_ws_scope_buy_trade_idx").on(
      table.workspaceId,
      table.scopeId,
      table.buyTradeId,
    ),
    index("lot_matches_ws_scope_sell_trade_idx").on(
      table.workspaceId,
      table.scopeId,
      table.sellTradeId,
    ),
    index("lot_matches_instrument_idx").on(table.instrumentId),
    check(
      "lot_matches_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "lot_matches_recalc_generation_check",
      sql`${table.recalcGeneration} >= 1`,
    ),
    check(
      "lot_matches_kind_check",
      sql`${table.matchKind} IN ('sell', 'cash_in_lieu')`,
    ),
    check("lot_matches_match_index_check", sql`${table.matchIndex} >= 0`),
    check(
      "lot_matches_matched_qty_atoms_check",
      sql`${table.matchedQtyAtoms} >= 0`,
    ),
    check(
      "lot_matches_qty_scale_check",
      sql`${table.qtyScale} BETWEEN 0 AND 18`,
    ),
    check("lot_matches_cost_basis_pln_check", sql`${table.costBasisPln} >= 0`),
    check(
      "lot_matches_gross_proceeds_pln_check",
      sql`${table.grossProceedsPln} >= 0`,
    ),
    check("lot_matches_sell_fee_pln_check", sql`${table.sellFeePln} >= 0`),
    check(
      "lot_matches_net_consistency_check",
      sql`${table.netProceedsPln} = ${table.grossProceedsPln} - ${table.sellFeePln}`,
    ),
    check(
      "lot_matches_gain_consistency_check",
      sql`${table.realizedGainPln} = ${table.netProceedsPln} - ${table.costBasisPln}`,
    ),
    check(
      "lot_matches_calc_version_check",
      sql`length(btrim(${table.calcVersion})) BETWEEN 1 AND 64`,
    ),
    check("lot_matches_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const dividends = pgTable(
  "dividends",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    portfolioId: uuid("portfolio_id").notNull(),
    instrumentId: uuid("instrument_id")
      .notNull()
      .references(() => instruments.id, { onDelete: "restrict" }),
    country: text("country").notNull(),
    exDay: date("ex_day", { mode: "string" }),
    payDay: date("pay_day", { mode: "string" }).notNull(),
    withholdingTaxDay: date("withholding_tax_day", {
      mode: "string",
    }).notNull(),
    feeTaxDay: date("fee_tax_day", { mode: "string" }).notNull(),
    grossMinor: bigint("gross_minor", { mode: "bigint" }).notNull(),
    grossCurrency: text("gross_currency").$type<Currency>().notNull(),
    withheldMinor: bigint("withheld_minor", { mode: "bigint" })
      .notNull()
      .default(0n),
    withheldCurrency: text("withheld_currency").$type<Currency>().notNull(),
    feeMinor: bigint("fee_minor", { mode: "bigint" }).notNull().default(0n),
    feeCurrency: text("fee_currency").$type<Currency>().notNull(),
    netMinor: bigint("net_minor", { mode: "bigint" }).notNull(),
    netCurrency: text("net_currency").$type<Currency>().notNull(),
    grossPln: bigint("gross_pln", { mode: "bigint" }),
    withheldPln: bigint("withheld_pln", { mode: "bigint" }),
    feePln: bigint("fee_pln", { mode: "bigint" }),
    netPln: bigint("net_pln", { mode: "bigint" }),
    grossFxSource: text("gross_fx_source"),
    grossFxTableNumber: text("gross_fx_table_number"),
    grossFxEffectiveDay: date("gross_fx_effective_day", { mode: "string" }),
    grossFxRateN: numeric("gross_fx_rate_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    grossFxRateD: numeric("gross_fx_rate_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    withheldFxSource: text("withheld_fx_source"),
    withheldFxTableNumber: text("withheld_fx_table_number"),
    withheldFxEffectiveDay: date("withheld_fx_effective_day", {
      mode: "string",
    }),
    withheldFxRateN: numeric("withheld_fx_rate_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    withheldFxRateD: numeric("withheld_fx_rate_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    feeFxSource: text("fee_fx_source"),
    feeFxTableNumber: text("fee_fx_table_number"),
    feeFxEffectiveDay: date("fee_fx_effective_day", { mode: "string" }),
    feeFxRateN: numeric("fee_fx_rate_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    feeFxRateD: numeric("fee_fx_rate_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    calcVersion: text("calc_version")
      .notNull()
      .default("pl.taxfx.art11a.v1"),
    fxPending: boolean("fx_pending").notNull().default(false),
    reinvestTradeId: uuid("reinvest_trade_id"),
    externalId: text("external_id"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("dividends_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "dividends_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "dividends_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "dividends_reinvest_trade_fk",
      columns: [table.workspaceId, table.scopeId, table.reinvestTradeId],
      foreignColumns: [trades.workspaceId, trades.scopeId, trades.id],
    }).onDelete("restrict"),
    index("dividends_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("dividends_ws_scope_port_pay_idx").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
      table.payDay,
      table.createdAt,
      table.id,
    ),
    index("dividends_instrument_idx").on(table.instrumentId),
    uniqueIndex("dividends_ws_scope_reinvest_trade_uidx")
      .on(table.workspaceId, table.scopeId, table.reinvestTradeId)
      .where(sql`${table.reinvestTradeId} IS NOT NULL`),
    uniqueIndex("dividends_ws_scope_port_external_uidx")
      .on(table.workspaceId, table.scopeId, table.portfolioId, table.externalId)
      .where(sql`${table.externalId} IS NOT NULL`),
    check(
      "dividends_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("dividends_country_check", sql`${table.country} ~ '^[A-Z]{2}$'`),
    check("dividends_gross_minor_check", sql`${table.grossMinor} > 0`),
    check(
      "dividends_gross_currency_check",
      sql`${table.grossCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check("dividends_withheld_minor_check", sql`${table.withheldMinor} >= 0`),
    check(
      "dividends_withheld_currency_check",
      sql`${table.withheldCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check("dividends_fee_minor_check", sql`${table.feeMinor} >= 0`),
    check(
      "dividends_fee_currency_check",
      sql`${table.feeCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check("dividends_net_minor_check", sql`${table.netMinor} >= 0`),
    check(
      "dividends_net_currency_check",
      sql`${table.netCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "dividends_net_consistency_check",
      sql`${table.netCurrency} = ${table.grossCurrency} AND (${table.withheldMinor} = 0 OR ${table.withheldCurrency} = ${table.grossCurrency}) AND (${table.feeMinor} = 0 OR ${table.feeCurrency} = ${table.grossCurrency}) AND ${table.netMinor} = ${table.grossMinor} - ${table.withheldMinor} - ${table.feeMinor}`,
    ),
    check(
      "dividends_calc_version_check",
      sql`length(btrim(${table.calcVersion})) BETWEEN 1 AND 64`,
    ),
    check("dividends_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const cryptoAddresses = pgTable(
  "crypto_addresses",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    chain: text("chain").$type<CryptoChain>().notNull(),
    address: text("address").notNull(),
    canonicalAddress: text("canonical_address").notNull(),
    label: text("label").notNull(),
    coingeckoId: text("coingecko_id").notNull(),
    nativeSymbol: text("native_symbol").notNull(),
    disclosureAcknowledgedAt: timestamp("disclosure_acknowledged_at", {
      withTimezone: true,
    }).notNull(),
    latestAtoms: numeric("latest_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }),
    latestScale: smallint("latest_scale"),
    latestObservedAt: timestamp("latest_observed_at", { withTimezone: true }),
    latestProvider: text("latest_provider"),
    reconciliationStatus: text("reconciliation_status")
      .$type<CryptoAddressReconcileStatus>()
      .notNull()
      .default("pending_observation"),
    reconciliationChoice: text(
      "reconciliation_choice",
    ).$type<CryptoReconciliationChoice>(),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("crypto_addresses_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("crypto_addresses_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "crypto_addresses_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("crypto_addresses_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("crypto_addresses_ws_scope_active_uidx")
      .on(table.workspaceId, table.scopeId, table.chain, table.canonicalAddress)
      .where(sql`${table.archivedAt} IS NULL`),
    index("crypto_addresses_ws_scope_lookup_idx").on(
      table.workspaceId,
      table.scopeId,
      table.chain,
      table.coingeckoId,
      table.createdAt,
      table.id,
    ),
    check("crypto_addresses_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const cryptoBalanceObservations = pgTable(
  "crypto_balance_observations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    addressId: uuid("address_id").notNull(),
    chain: text("chain").$type<CryptoChain>().notNull(),
    coingeckoId: text("coingecko_id").notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    atoms: numeric("atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    scale: smallint("scale").notNull(),
    provider: text("provider").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("crypto_balance_observations_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "crypto_balance_observations_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "crypto_balance_observations_address_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.addressId,
      ],
      foreignColumns: [
        cryptoAddresses.workspaceId,
        cryptoAddresses.scopeId,
        cryptoAddresses.ownerUserId,
        cryptoAddresses.visibility,
        cryptoAddresses.id,
      ],
    }).onDelete("restrict"),
    index("crypto_balance_observations_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("crypto_balance_observations_addr_time_idx").on(
      table.workspaceId,
      table.scopeId,
      table.addressId,
      table.observedAt,
      table.createdAt,
      table.id,
    ),
    check(
      "crypto_balance_observations_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const cryptoManualPositions = pgTable(
  "crypto_manual_positions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    source: text("source").$type<CryptoManualSource>().notNull(),
    tradeKind: text("trade_kind")
      .$type<CryptoManualTradeKind>()
      .notNull()
      .default("buy"),
    chain: text("chain").$type<CryptoManualChain>().notNull(),
    coingeckoId: text("coingecko_id").notNull(),
    symbol: text("symbol").notNull(),
    atoms: numeric("atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    scale: smallint("scale").notNull(),
    costBasisMinor: bigint("cost_basis_minor", { mode: "bigint" }),
    costBasisCurrency: text("cost_basis_currency").$type<Currency>(),
    feeMinor: bigint("fee_minor", { mode: "bigint" }).notNull().default(0n),
    feeCurrency: text("fee_currency").$type<Currency>(),
    acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull(),
    taxDay: date("tax_day", { mode: "string" }).notNull(),
    externalId: text("external_id"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("crypto_manual_positions_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "crypto_manual_positions_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("crypto_manual_positions_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("crypto_manual_positions_ws_scope_asset_idx").on(
      table.workspaceId,
      table.scopeId,
      table.chain,
      table.coingeckoId,
      table.acquiredAt,
      table.id,
    ),
    uniqueIndex("crypto_manual_positions_ws_scope_external_uidx")
      .on(table.workspaceId, table.scopeId, table.externalId)
      .where(sql`${table.externalId} IS NOT NULL`),
    check(
      "crypto_manual_positions_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const cryptoReconciliations = pgTable(
  "crypto_reconciliations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    chain: text("chain").$type<CryptoChain>().notNull(),
    coingeckoId: text("coingecko_id").notNull(),
    choice: text("choice").$type<CryptoReconciliationChoice>().notNull(),
    manualAtoms: numeric("manual_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    observedAtoms: numeric("observed_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    deltaAtoms: numeric("delta_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    scale: smallint("scale").notNull(),
    reconciledAt: timestamp("reconciled_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("crypto_reconciliations_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("crypto_reconciliations_ws_scope_asset_unique").on(
      table.workspaceId,
      table.scopeId,
      table.chain,
      table.coingeckoId,
    ),
    foreignKey({
      name: "crypto_reconciliations_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("crypto_reconciliations_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    check(
      "crypto_reconciliations_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const metalLots = pgTable(
  "metal_lots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    metalCode: text("metal_code").$type<PreciousMetalCode>().notNull(),
    name: text("name").notNull(),
    form: text("form").$type<MetalForm>().notNull(),
    units: integer("units").notNull(),
    grossGramsN: numeric("gross_grams_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    grossGramsD: numeric("gross_grams_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    purityPerMilleN: numeric("purity_per_mille_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    purityPerMilleD: numeric("purity_per_mille_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    acquiredOn: date("acquired_on", { mode: "string" }).notNull(),
    costMinor: bigint("cost_minor", { mode: "bigint" }).notNull(),
    costCurrency: text("cost_currency").$type<Currency>().notNull(),
    spreadBps: bigint("spread_bps", { mode: "bigint" }).notNull().default(0n),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("metal_lots_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "metal_lots_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("metal_lots_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("metal_lots_ws_scope_lookup_idx").on(
      table.workspaceId,
      table.scopeId,
      table.metalCode,
      table.acquiredOn,
      table.createdAt,
      table.id,
    ),
    index("metal_lots_ws_scope_active_idx")
      .on(table.workspaceId, table.scopeId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    check(
      "metal_lots_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "metal_lots_metal_code_check",
      sql`${table.metalCode} IN ('XAU', 'XAG', 'XPT', 'XPD')`,
    ),
    check(
      "metal_lots_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check(
      "metal_lots_form_check",
      sql`${table.form} IN ('coin', 'bar', 'other')`,
    ),
    check("metal_lots_units_check", sql`${table.units} >= 1`),
    check("metal_lots_gross_grams_n_check", sql`${table.grossGramsN} > 0`),
    check("metal_lots_gross_grams_d_check", sql`${table.grossGramsD} > 0`),
    check("metal_lots_purity_n_check", sql`${table.purityPerMilleN} > 0`),
    check(
      "metal_lots_purity_d_check",
      sql`${table.purityPerMilleD} > 0 AND ${table.purityPerMilleN} <= ${table.purityPerMilleD} * 1000`,
    ),
    check("metal_lots_cost_minor_check", sql`${table.costMinor} >= 0`),
    check(
      "metal_lots_cost_currency_check",
      sql`${table.costCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "metal_lots_spread_bps_check",
      sql`${table.spreadBps} BETWEEN 0 AND 10000`,
    ),
    check(
      "metal_lots_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("metal_lots_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const properties = pgTable(
  "properties",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    assetKind: text("asset_kind").$type<PropertyAssetKind>().notNull(),
    name: text("name").notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    acquiredOn: date("acquired_on", { mode: "string" }).notNull(),
    acquisitionCostMinor: bigint("acquisition_cost_minor", {
      mode: "bigint",
    }).notNull(),
    disposedOn: date("disposed_on", { mode: "string" }),
    disposalProceedsMinor: bigint("disposal_proceeds_minor", {
      mode: "bigint",
    }),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("properties_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("properties_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "properties_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("properties_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("properties_ws_scope_active_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.acquiredOn,
        table.createdAt,
        table.id,
      )
      .where(sql`${table.archivedAt} IS NULL`),
    check(
      "properties_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "properties_asset_kind_check",
      sql`${table.assetKind} IN ('real_estate', 'vehicle')`,
    ),
    check(
      "properties_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check(
      "properties_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "properties_acquisition_cost_check",
      sql`${table.acquisitionCostMinor} >= 0`,
    ),
    check(
      "properties_disposal_proceeds_check",
      sql`${table.disposalProceedsMinor} IS NULL OR ${table.disposalProceedsMinor} >= 0`,
    ),
    check(
      "properties_disposal_date_check",
      sql`${table.disposedOn} IS NULL OR ${table.disposedOn} >= ${table.acquiredOn}`,
    ),
    check(
      "properties_disposal_consistency_check",
      sql`${table.disposalProceedsMinor} IS NULL OR ${table.disposedOn} IS NOT NULL`,
    ),
    check(
      "properties_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("properties_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const appraisals = pgTable(
  "appraisals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    propertyId: uuid("property_id").notNull(),
    valuedOn: date("valued_on", { mode: "string" }).notNull(),
    valueMinor: bigint("value_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    method: text("method").$type<AppraisalMethod>().notNull().default("manual"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("appraisals_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "appraisals_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "appraisals_property_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.propertyId,
      ],
      foreignColumns: [
        properties.workspaceId,
        properties.scopeId,
        properties.ownerUserId,
        properties.visibility,
        properties.id,
      ],
    }).onDelete("restrict"),
    index("appraisals_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("appraisals_ws_scope_prop_valued_idx").on(
      table.workspaceId,
      table.scopeId,
      table.propertyId,
      table.valuedOn,
      table.createdAt,
      table.id,
    ),
    check(
      "appraisals_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("appraisals_value_minor_check", sql`${table.valueMinor} >= 0`),
    check(
      "appraisals_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "appraisals_method_check",
      sql`${table.method} IN ('manual', 'appraisal', 'market_index', 'purchase', 'disposal')`,
    ),
    check(
      "appraisals_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("appraisals_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const loans = pgTable(
  "loans",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    propertyId: uuid("property_id"),
    name: text("name").notNull(),
    lender: text("lender"),
    loanKind: text("loan_kind").$type<LoanKind>().notNull().default("other"),
    currency: text("currency").$type<Currency>().notNull(),
    principalMinor: bigint("principal_minor", { mode: "bigint" }).notNull(),
    currentBalanceMinor: bigint("current_balance_minor", {
      mode: "bigint",
    }).notNull(),
    annualRateBps: integer("annual_rate_bps").notNull(),
    termMonths: integer("term_months").notNull(),
    remainingMonths: integer("remaining_months").notNull(),
    prepaymentMode: text("prepayment_mode")
      .$type<LoanScheduleMode>()
      .notNull()
      .default("shorten"),
    scheduledPaymentMinor: bigint("scheduled_payment_minor", {
      mode: "bigint",
    }).notNull(),
    startedOn: date("started_on", { mode: "string" }).notNull(),
    notes: text("notes"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("loans_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("loans_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "loans_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "loans_property_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.propertyId,
      ],
      foreignColumns: [
        properties.workspaceId,
        properties.scopeId,
        properties.ownerUserId,
        properties.visibility,
        properties.id,
      ],
    }).onDelete("restrict"),
    index("loans_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("loans_ws_scope_active_idx")
      .on(table.workspaceId, table.scopeId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    index("loans_ws_scope_property_idx")
      .on(table.workspaceId, table.scopeId, table.propertyId)
      .where(sql`${table.propertyId} IS NOT NULL`),
    check(
      "loans_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "loans_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check(
      "loans_lender_check",
      sql`${table.lender} IS NULL OR length(btrim(${table.lender})) BETWEEN 1 AND 120`,
    ),
    check(
      "loans_loan_kind_check",
      sql`${table.loanKind} IN ('mortgage', 'auto', 'personal', 'credit_card', 'student', 'other')`,
    ),
    check("loans_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check("loans_principal_minor_check", sql`${table.principalMinor} > 0`),
    check(
      "loans_current_balance_check",
      sql`${table.currentBalanceMinor} >= 0`,
    ),
    check(
      "loans_annual_rate_bps_check",
      sql`${table.annualRateBps} BETWEEN 0 AND 100000`,
    ),
    check("loans_term_months_check", sql`${table.termMonths} BETWEEN 1 AND 1200`),
    check(
      "loans_remaining_months_check",
      sql`${table.remainingMonths} >= 0 AND ${table.remainingMonths} <= ${table.termMonths}`,
    ),
    check(
      "loans_prepayment_mode_check",
      sql`${table.prepaymentMode} IN ('shorten', 'reduce')`,
    ),
    check(
      "loans_scheduled_payment_check",
      sql`${table.scheduledPaymentMinor} > 0`,
    ),
    check(
      "loans_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("loans_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const installments = pgTable(
  "installments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    loanId: uuid("loan_id").notNull(),
    paidOn: date("paid_on", { mode: "string" }).notNull(),
    openingBalanceMinor: bigint("opening_balance_minor", {
      mode: "bigint",
    }).notNull(),
    principalMinor: bigint("principal_minor", { mode: "bigint" }).notNull(),
    interestMinor: bigint("interest_minor", { mode: "bigint" }).notNull(),
    extraMinor: bigint("extra_minor", { mode: "bigint" }).notNull().default(0n),
    totalMinor: bigint("total_minor", { mode: "bigint" }).notNull(),
    outstandingMinor: bigint("outstanding_minor", { mode: "bigint" }).notNull(),
    annualRateBps: integer("annual_rate_bps").notNull(),
    linkedTransactionId: uuid("linked_transaction_id"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("installments_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "installments_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "installments_loan_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.loanId,
      ],
      foreignColumns: [
        loans.workspaceId,
        loans.scopeId,
        loans.ownerUserId,
        loans.visibility,
        loans.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "installments_linked_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.linkedTransactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    index("installments_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("installments_ws_scope_loan_paid_idx").on(
      table.workspaceId,
      table.scopeId,
      table.loanId,
      table.paidOn,
      table.createdAt,
      table.id,
    ),
    uniqueIndex("installments_ws_scope_linked_tx_uidx")
      .on(table.workspaceId, table.scopeId, table.linkedTransactionId)
      .where(sql`${table.linkedTransactionId} IS NOT NULL`),
    check(
      "installments_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "installments_opening_balance_check",
      sql`${table.openingBalanceMinor} >= 0`,
    ),
    check(
      "installments_principal_minor_check",
      sql`${table.principalMinor} >= 0`,
    ),
    check(
      "installments_interest_minor_check",
      sql`${table.interestMinor} >= 0`,
    ),
    check("installments_extra_minor_check", sql`${table.extraMinor} >= 0`),
    check("installments_total_minor_check", sql`${table.totalMinor} > 0`),
    check(
      "installments_outstanding_minor_check",
      sql`${table.outstandingMinor} >= 0`,
    ),
    check(
      "installments_annual_rate_bps_check",
      sql`${table.annualRateBps} BETWEEN 0 AND 100000`,
    ),
    check(
      "installments_total_conservation_check",
      sql`${table.totalMinor} = ${table.principalMinor} + ${table.interestMinor} + ${table.extraMinor}`,
    ),
    check(
      "installments_balance_conservation_check",
      sql`${table.outstandingMinor} = ${table.openingBalanceMinor} - ${table.principalMinor} - ${table.extraMinor}`,
    ),
    check(
      "installments_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("installments_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const valuationRuns = pgTable(
  "valuation_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    state: text("state").$type<ValuationRunState>().notNull(),
    baseCurrency: text("base_currency").$type<Currency>().notNull(),
    fromDay: date("from_day", { mode: "string" }).notNull(),
    toDay: date("to_day", { mode: "string" }).notNull(),
    earliestDirtyDay: date("earliest_dirty_day", { mode: "string" }),
    sourceRevision: text("source_revision").notNull(),
    membershipEpoch: bigint("membership_epoch", { mode: "bigint" }).notNull(),
    missingCount: integer("missing_count").notNull().default(0),
    missingSummary: jsonb("missing_summary").$type<unknown[]>().notNull().default([]),
    isActive: boolean("is_active").notNull().default(false),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("valuation_runs_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("valuation_runs_ws_scope_ccy_gen_unique").on(
      table.workspaceId,
      table.scopeId,
      table.baseCurrency,
      table.generation,
    ),
    foreignKey({
      name: "valuation_runs_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("valuation_runs_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("valuation_runs_ws_scope_ccy_active_uidx")
      .on(table.workspaceId, table.scopeId, table.baseCurrency)
      .where(sql`${table.isActive} = true`),
    index("valuation_runs_ws_scope_ccy_gen_idx").on(
      table.workspaceId,
      table.scopeId,
      table.baseCurrency,
      table.generation,
    ),
    check(
      "valuation_runs_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("valuation_runs_generation_check", sql`${table.generation} >= 1`),
    check(
      "valuation_runs_state_check",
      sql`${table.state} IN ('pending', 'running', 'ready', 'published', 'superseded', 'failed', 'aborted')`,
    ),
    check(
      "valuation_runs_base_currency_check",
      sql`${table.baseCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "valuation_runs_day_range_check",
      sql`${table.toDay} >= ${table.fromDay}`,
    ),
    check(
      "valuation_runs_source_revision_check",
      sql`length(btrim(${table.sourceRevision})) BETWEEN 1 AND 128`,
    ),
    check(
      "valuation_runs_membership_epoch_check",
      sql`${table.membershipEpoch} >= 1`,
    ),
    check(
      "valuation_runs_missing_count_check",
      sql`${table.missingCount} >= 0`,
    ),
    check(
      "valuation_runs_missing_summary_check",
      sql`jsonb_typeof(${table.missingSummary}) = 'array'`,
    ),
    check(
      "valuation_runs_active_state_check",
      sql`NOT ${table.isActive} OR (${table.state} = 'published' AND ${table.publishedAt} IS NOT NULL)`,
    ),
    check("valuation_runs_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const wealthDays = pgTable(
  "wealth_days",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    runId: uuid("run_id").notNull(),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    day: date("day", { mode: "string" }).notNull(),
    baseCurrency: text("base_currency").$type<Currency>().notNull(),
    cashMinor: bigint("cash_minor", { mode: "bigint" }).notNull(),
    brokerMinor: bigint("broker_minor", { mode: "bigint" }).notNull(),
    walletMinor: bigint("wallet_minor", { mode: "bigint" }),
    manualCryptoMinor: bigint("manual_crypto_minor", { mode: "bigint" })
      .notNull()
      .default(0n),
    metalsMinor: bigint("metals_minor", { mode: "bigint" }).notNull(),
    propertyMinor: bigint("property_minor", { mode: "bigint" }).notNull(),
    bondsMinor: bigint("bonds_minor", { mode: "bigint" }).notNull().default(0n),
    receivablesMinor: bigint("receivables_minor", { mode: "bigint" })
      .notNull()
      .default(0n),
    loansMinor: bigint("loans_minor", { mode: "bigint" }).notNull(),
    payablesMinor: bigint("payables_minor", { mode: "bigint" })
      .notNull()
      .default(0n),
    assetsMinor: bigint("assets_minor", { mode: "bigint" }).notNull(),
    liabilitiesMinor: bigint("liabilities_minor", { mode: "bigint" }).notNull(),
    totalMinor: bigint("total_minor", { mode: "bigint" }).notNull(),
    isComplete: boolean("is_complete").notNull(),
    missing: jsonb("missing").$type<unknown[]>().notNull().default([]),
    sourceRevision: text("source_revision").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("wealth_days_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("wealth_days_ws_scope_ccy_gen_day_unique").on(
      table.workspaceId,
      table.scopeId,
      table.baseCurrency,
      table.generation,
      table.day,
    ),
    foreignKey({
      name: "wealth_days_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "wealth_days_run_fk",
      columns: [table.workspaceId, table.scopeId, table.runId],
      foreignColumns: [
        valuationRuns.workspaceId,
        valuationRuns.scopeId,
        valuationRuns.id,
      ],
    }).onDelete("restrict"),
    index("wealth_days_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("wealth_days_ws_scope_run_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.runId,
      table.day,
    ),
    index("wealth_days_ws_scope_ccy_gen_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.baseCurrency,
      table.generation,
      table.day,
    ),
    check(
      "wealth_days_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("wealth_days_generation_check", sql`${table.generation} >= 1`),
    check(
      "wealth_days_base_currency_check",
      sql`${table.baseCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "wealth_days_receivables_minor_check",
      sql`${table.receivablesMinor} >= 0`,
    ),
    check(
      "wealth_days_payables_minor_check",
      sql`${table.payablesMinor} >= 0`,
    ),
    check(
      "wealth_days_total_balance_check",
      sql`${table.totalMinor} = ${table.assetsMinor} - ${table.liabilitiesMinor}`,
    ),
    check(
      "wealth_days_assets_sum_check",
      sql`${table.assetsMinor} = ${table.cashMinor} + ${table.brokerMinor} + COALESCE(${table.walletMinor}, 0) + ${table.manualCryptoMinor} + ${table.metalsMinor} + ${table.propertyMinor} + ${table.bondsMinor} + ${table.receivablesMinor}`,
    ),
    check(
      "wealth_days_liabilities_loans_check",
      sql`${table.liabilitiesMinor} = ${table.loansMinor} + ${table.payablesMinor}`,
    ),
    check(
      "wealth_days_missing_check",
      sql`jsonb_typeof(${table.missing}) = 'array'`,
    ),
    check(
      "wealth_days_source_revision_check",
      sql`length(btrim(${table.sourceRevision})) BETWEEN 1 AND 128`,
    ),
    check("wealth_days_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const issueTerms = pgTable(
  "issue_terms",
  {
    series: text("series").primaryKey(),
    country: text("country").notNull(),
    family: text("family").notNull(),
    terms: jsonb("terms").$type<Record<string, unknown>>().notNull(),
    sourceUrl: text("source_url").notNull(),
    letterRef: text("letter_ref").notNull(),
    version: text("version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("issue_terms_country_family_idx").on(table.country, table.family),
    check("issue_terms_series_check", sql`${table.series} ~ '^[A-Z0-9_-]{3,32}$'`),
    check("issue_terms_country_check", sql`${table.country} ~ '^[a-z]{2}$'`),
    check(
      "issue_terms_family_check",
      sql`${table.family} IN ('OTS', 'ROR', 'DOR', 'TOS', 'COI', 'EDO', 'ROS', 'ROD')`,
    ),
    check(
      "issue_terms_source_url_check",
      sql`length(${table.sourceUrl}) <= 512 AND ${table.sourceUrl} ~ '^https://'`,
    ),
    check(
      "issue_terms_letter_ref_check",
      sql`length(btrim(${table.letterRef})) BETWEEN 1 AND 160`,
    ),
    check(
      "issue_terms_version_check",
      sql`length(btrim(${table.version})) BETWEEN 1 AND 64`,
    ),
  ],
);

export const bondPositions = pgTable(
  "bond_positions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),

    portfolioId: uuid("portfolio_id"),
    series: text("series").notNull(),
    units: integer("units").notNull(),
    boughtOn: date("bought_on", { mode: "string" }).notNull(),
    redeemedOn: date("redeemed_on", { mode: "string" }),
    earlyRedeemed: boolean("early_redeemed").notNull().default(false),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    unique("bond_positions_ws_scope_id_uniq").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "bond_positions_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "bond_positions_portfolio_fk",
      columns: [table.workspaceId, table.scopeId, table.portfolioId],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    index("bond_positions_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("bond_positions_portfolio_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
    ),
    index("bond_positions_ws_scope_bought_idx").on(
      table.workspaceId,
      table.scopeId,
      table.boughtOn,
      table.createdAt,
      table.id,
    ),
    index("bond_positions_ws_scope_series_idx").on(
      table.workspaceId,
      table.scopeId,
      table.series,
    ),
    check(
      "bond_positions_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("bond_positions_revision_check", sql`${table.revision} >= 1`),
    check(
      "bond_positions_series_check",
      sql`${table.series} ~ '^[A-Z0-9_-]{3,32}$'`,
    ),
    check("bond_positions_units_check", sql`${table.units} >= 1`),
    check(
      "bond_positions_redeemed_on_check",
      sql`${table.redeemedOn} IS NULL OR ${table.redeemedOn} >= ${table.boughtOn}`,
    ),
    check(
      "bond_positions_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
  ],
);

export const rulePackEntries = pgTable(
  "rule_pack_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    packId: text("pack_id").notNull(),
    packVersion: text("pack_version").notNull(),
    ruleKey: text("rule_key").notNull(),
    ruleId: uuid("rule_id"),
    installedRevision: bigint("installed_revision", { mode: "bigint" }).notNull(),
    categoryKey: text("category_key").notNull(),
    state: text("state")
      .$type<RulePackEntryStateDb>()
      .notNull()
      .default("active"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("rule_pack_entries_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("rule_pack_entries_ws_scope_pack_rule_unique").on(
      table.workspaceId,
      table.scopeId,
      table.packId,
      table.ruleKey,
    ),
    foreignKey({
      name: "rule_pack_entries_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "rule_pack_entries_rule_fk",
      columns: [table.workspaceId, table.scopeId, table.ruleId],
      foreignColumns: [rules.workspaceId, rules.scopeId, rules.id],
    }).onDelete("restrict"),
    index("rule_pack_entries_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("rule_pack_entries_ws_scope_rule_uidx")
      .on(table.workspaceId, table.scopeId, table.ruleId)
      .where(sql`${table.ruleId} IS NOT NULL`),
    index("rule_pack_entries_ws_scope_pack_state_idx").on(
      table.workspaceId,
      table.scopeId,
      table.packId,
      table.state,
    ),
    check(
      "rule_pack_entries_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "rule_pack_entries_pack_id_check",
      sql`length(btrim(${table.packId})) BETWEEN 1 AND 120`,
    ),
    check(
      "rule_pack_entries_pack_version_check",
      sql`length(btrim(${table.packVersion})) BETWEEN 1 AND 64`,
    ),
    check(
      "rule_pack_entries_rule_key_check",
      sql`length(btrim(${table.ruleKey})) BETWEEN 1 AND 128`,
    ),
    check(
      "rule_pack_entries_installed_revision_check",
      sql`${table.installedRevision} >= 1`,
    ),
    check(
      "rule_pack_entries_category_key_check",
      sql`length(btrim(${table.categoryKey})) BETWEEN 1 AND 80`,
    ),
    check(
      "rule_pack_entries_state_check",
      sql`${table.state} IN ('active', 'disabled', 'detached')`,
    ),
    check(
      "rule_pack_entries_state_rule_check",
      sql`${table.state} = 'detached' OR ${table.ruleId} IS NOT NULL`,
    ),
    check("rule_pack_entries_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const categoryOrigins = pgTable(
  "category_origins",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    transactionId: uuid("transaction_id").notNull(),
    ruleId: uuid("rule_id"),
    packId: text("pack_id"),
    packVersion: text("pack_version"),
    assignedRevision: bigint("assigned_revision", { mode: "bigint" }).notNull(),
    previousCategoryId: uuid("previous_category_id"),
    categoryId: uuid("category_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("category_origins_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("category_origins_ws_scope_tx_unique").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
    ),
    foreignKey({
      name: "category_origins_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "category_origins_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "category_origins_rule_fk",
      columns: [table.workspaceId, table.scopeId, table.ruleId],
      foreignColumns: [rules.workspaceId, rules.scopeId, rules.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "category_origins_previous_category_fk",
      columns: [table.workspaceId, table.scopeId, table.previousCategoryId],
      foreignColumns: [
        categories.workspaceId,
        categories.scopeId,
        categories.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "category_origins_category_fk",
      columns: [table.workspaceId, table.scopeId, table.categoryId],
      foreignColumns: [
        categories.workspaceId,
        categories.scopeId,
        categories.id,
      ],
    }).onDelete("restrict"),
    index("category_origins_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("category_origins_ws_scope_rule_idx")
      .on(table.workspaceId, table.scopeId, table.ruleId)
      .where(sql`${table.ruleId} IS NOT NULL`),
    index("category_origins_ws_scope_pack_idx")
      .on(table.workspaceId, table.scopeId, table.packId, table.packVersion)
      .where(sql`${table.packId} IS NOT NULL`),
    index("category_origins_ws_scope_category_idx").on(
      table.workspaceId,
      table.scopeId,
      table.categoryId,
    ),
    index("category_origins_ws_scope_prev_category_idx")
      .on(table.workspaceId, table.scopeId, table.previousCategoryId)
      .where(sql`${table.previousCategoryId} IS NOT NULL`),
    check(
      "category_origins_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "category_origins_pack_id_check",
      sql`${table.packId} IS NULL OR length(btrim(${table.packId})) BETWEEN 1 AND 120`,
    ),
    check(
      "category_origins_pack_version_check",
      sql`${table.packVersion} IS NULL OR length(btrim(${table.packVersion})) BETWEEN 1 AND 64`,
    ),
    check(
      "category_origins_pack_pair_check",
      sql`(${table.packId} IS NULL) = (${table.packVersion} IS NULL)`,
    ),
    check(
      "category_origins_assigned_revision_check",
      sql`${table.assignedRevision} >= 1`,
    ),
    check("category_origins_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const importEffects = pgTable(
  "import_effects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    batchId: uuid("batch_id").notNull(),
    rowId: uuid("row_id"),
    kind: text("kind").$type<EffectKind>().notNull(),
    transactionId: uuid("transaction_id"),
    pairId: uuid("pair_id"),
    accountId: uuid("account_id"),
    beforeSourceId: text("before_source_id"),
    beforeFingerprint: text("before_fingerprint"),
    beforeOpeningMinor: bigint("before_opening_minor", { mode: "bigint" }),
    beforeOpeningOn: date("before_opening_on", { mode: "string" }),
    beforeOpeningState: text("before_opening_state").$type<OpeningState>(),
    afterRevision: bigint("after_revision", { mode: "bigint" }).notNull(),
    afterDigest: text("after_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("import_effects_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "import_effects_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "import_effects_batch_fk",
      columns: [table.workspaceId, table.scopeId, table.batchId],
      foreignColumns: [
        importBatches.workspaceId,
        importBatches.scopeId,
        importBatches.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "import_effects_row_fk",
      columns: [table.workspaceId, table.scopeId, table.rowId],
      foreignColumns: [
        importRows.workspaceId,
        importRows.scopeId,
        importRows.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "import_effects_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "import_effects_pair_fk",
      columns: [table.workspaceId, table.scopeId, table.pairId],
      foreignColumns: [
        transferPairs.workspaceId,
        transferPairs.scopeId,
        transferPairs.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "import_effects_account_fk",
      columns: [table.workspaceId, table.scopeId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.scopeId, accounts.id],
    }).onDelete("restrict"),
    index("import_effects_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("import_effects_ws_scope_batch_kind_idx").on(
      table.workspaceId,
      table.scopeId,
      table.batchId,
      table.kind,
      table.id,
    ),
    index("import_effects_ws_scope_tx_idx")
      .on(table.workspaceId, table.scopeId, table.transactionId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    index("import_effects_ws_scope_pair_idx")
      .on(table.workspaceId, table.scopeId, table.pairId)
      .where(sql`${table.pairId} IS NOT NULL`),
    index("import_effects_ws_scope_account_idx")
      .on(table.workspaceId, table.scopeId, table.accountId)
      .where(sql`${table.accountId} IS NOT NULL`),
    index("import_effects_ws_scope_row_idx")
      .on(table.workspaceId, table.scopeId, table.rowId)
      .where(sql`${table.rowId} IS NOT NULL`),
    uniqueIndex("import_effects_ws_scope_batch_tx_uidx")
      .on(table.workspaceId, table.scopeId, table.batchId, table.transactionId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    uniqueIndex("import_effects_ws_scope_batch_pair_uidx")
      .on(table.workspaceId, table.scopeId, table.batchId, table.pairId)
      .where(sql`${table.pairId} IS NOT NULL`),
    uniqueIndex("import_effects_ws_scope_batch_account_uidx")
      .on(table.workspaceId, table.scopeId, table.batchId, table.accountId)
      .where(sql`${table.accountId} IS NOT NULL`),
    check(
      "import_effects_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "import_effects_kind_check",
      sql`${table.kind} IN ('created', 'source_backfill', 'proposal', 'opening', 'restored', 'bank_match')`,
    ),
    check(
      "import_effects_before_source_id_check",
      sql`${table.beforeSourceId} IS NULL OR length(btrim(${table.beforeSourceId})) BETWEEN 1 AND 256`,
    ),
    check(
      "import_effects_before_fingerprint_check",
      sql`${table.beforeFingerprint} IS NULL OR length(btrim(${table.beforeFingerprint})) BETWEEN 1 AND 128`,
    ),
    check(
      "import_effects_before_opening_state_check",
      sql`${table.beforeOpeningState} IS NULL OR ${table.beforeOpeningState} IN ('known', 'unknown')`,
    ),
    check(
      "import_effects_after_revision_check",
      sql`${table.afterRevision} >= 1`,
    ),
    check(
      "import_effects_after_digest_check",
      sql`${table.afterDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "import_effects_kind_target_check",
      sql`(${table.kind} = 'created' AND ${table.transactionId} IS NOT NULL AND ${table.pairId} IS NULL AND ${table.accountId} IS NULL AND ${table.beforeSourceId} IS NULL AND ${table.beforeFingerprint} IS NULL AND ${table.beforeOpeningMinor} IS NULL AND ${table.beforeOpeningOn} IS NULL AND ${table.beforeOpeningState} IS NULL) OR (${table.kind} = 'source_backfill' AND ${table.transactionId} IS NOT NULL AND ${table.pairId} IS NULL AND ${table.accountId} IS NULL AND ${table.beforeOpeningMinor} IS NULL AND ${table.beforeOpeningOn} IS NULL AND ${table.beforeOpeningState} IS NULL) OR (${table.kind} = 'proposal' AND ${table.pairId} IS NOT NULL AND ${table.transactionId} IS NULL AND ${table.accountId} IS NULL AND ${table.beforeSourceId} IS NULL AND ${table.beforeFingerprint} IS NULL AND ${table.beforeOpeningMinor} IS NULL AND ${table.beforeOpeningOn} IS NULL AND ${table.beforeOpeningState} IS NULL) OR (${table.kind} = 'opening' AND ${table.accountId} IS NOT NULL AND ${table.rowId} IS NULL AND ${table.transactionId} IS NULL AND ${table.pairId} IS NULL AND ${table.beforeSourceId} IS NULL AND ${table.beforeFingerprint} IS NULL AND ${table.beforeOpeningOn} IS NOT NULL AND ${table.beforeOpeningState} IS NOT NULL AND ((${table.beforeOpeningState} = 'known' AND ${table.beforeOpeningMinor} IS NOT NULL) OR (${table.beforeOpeningState} = 'unknown' AND (${table.beforeOpeningMinor} IS NULL OR ${table.beforeOpeningMinor} = 0)))) OR (${table.kind} IN ('restored', 'bank_match') AND ${table.transactionId} IS NOT NULL AND ${table.pairId} IS NULL AND ${table.accountId} IS NULL AND ${table.beforeOpeningMinor} IS NULL AND ${table.beforeOpeningOn} IS NULL AND ${table.beforeOpeningState} IS NULL)`,
    ),
    check("import_effects_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const bookingConfirmations = pgTable(
  "booking_confirmations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    transactionId: uuid("transaction_id"),
    batchId: uuid("batch_id"),
    bookingId: uuid("booking_id"),
    state: text("state")
      .$type<BookingConfirmationState>()
      .notNull()
      .default("confirmed"),
    accountId: uuid("account_id"),
    source: text("source").notNull(),
    sourceRef: text("source_ref").notNull(),
    rowRef: text("row_ref"),
    pageRef: text("page_ref"),
    bankRowVersion: integer("bank_row_version"),
    bankRowPayload: jsonb("bank_row_payload").$type<Record<string, unknown> | null>(),
    resolvesConfirmationId: uuid("resolves_confirmation_id"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("booking_confirmations_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "booking_confirmations_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "booking_confirmations_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "booking_confirmations_batch_fk",
      columns: [table.workspaceId, table.scopeId, table.batchId],
      foreignColumns: [
        importBatches.workspaceId,
        importBatches.scopeId,
        importBatches.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "booking_confirmations_booking_fk",
      columns: [table.workspaceId, table.scopeId, table.bookingId],
      foreignColumns: [
        inboxBookings.workspaceId,
        inboxBookings.scopeId,
        inboxBookings.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "booking_confirmations_account_fk",
      columns: [table.workspaceId, table.scopeId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.scopeId, accounts.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "booking_confirmations_resolves_fk",
      columns: [table.workspaceId, table.scopeId, table.resolvesConfirmationId],
      foreignColumns: [table.workspaceId, table.scopeId, table.id],
    }).onDelete("restrict"),
    index("booking_confirmations_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("booking_confirmations_ws_scope_tx_confirmed_idx").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
      table.confirmedAt,
      table.id,
    ),
    index("booking_confirmations_ws_scope_batch_idx")
      .on(table.workspaceId, table.scopeId, table.batchId)
      .where(sql`${table.batchId} IS NOT NULL`),
    index("booking_confirmations_ws_scope_booking_idx")
      .on(table.workspaceId, table.scopeId, table.bookingId)
      .where(sql`${table.bookingId} IS NOT NULL`),
    index("booking_confirmations_ws_scope_account_source_ref_idx").on(
      table.workspaceId,
      table.scopeId,
      table.accountId,
      table.source,
      table.sourceRef,
      table.confirmedAt,
      table.id,
    ),
    uniqueIndex("booking_confirmations_ws_scope_tx_batch_source_ref_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.transactionId,
        table.batchId,
        table.source,
        table.sourceRef,
      )
      .where(sql`${table.batchId} IS NOT NULL`),
    uniqueIndex("booking_confirmations_ws_scope_tx_source_ref_no_batch_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.transactionId,
        table.source,
        table.sourceRef,
      )
      .where(sql`${table.batchId} IS NULL`),
    uniqueIndex("booking_confirmations_ws_scope_resolves_uidx")
      .on(table.workspaceId, table.scopeId, table.resolvesConfirmationId)
      .where(sql`${table.resolvesConfirmationId} IS NOT NULL`),
    uniqueIndex("booking_confirmations_ws_scope_acc_source_review_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.accountId,
        table.source,
        table.sourceRef,
        table.rowRef,
      )
      .where(sql`${table.state} = 'review_required' AND ${table.batchId} IS NULL`),
    uniqueIndex("booking_confirmations_ws_scope_acc_batch_review_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.accountId,
        table.batchId,
        table.source,
        table.sourceRef,
        table.rowRef,
      )
      .where(
        sql`${table.state} = 'review_required' AND ${table.batchId} IS NOT NULL`,
      ),
    check(
      "booking_confirmations_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "booking_confirmations_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 64`,
    ),
    check(
      "booking_confirmations_source_ref_check",
      sql`length(btrim(${table.sourceRef})) BETWEEN 1 AND 256`,
    ),
    check(
      "booking_confirmations_state_check",
      sql`${table.state} IN ('confirmed', 'review_required', 'dismissed')`,
    ),
    check(
      "booking_confirmations_state_tx_check",
      sql`(${table.state} = 'review_required' AND ${table.transactionId} IS NULL) OR (${table.state} <> 'review_required' AND ${table.transactionId} IS NOT NULL)`,
    ),
    check(
      "booking_confirmations_booking_tx_presence_check",
      sql`${table.bookingId} IS NULL OR ${table.transactionId} IS NOT NULL`,
    ),
    check(
      "booking_confirmations_review_account_check",
      sql`${table.state} <> 'review_required' OR ${table.accountId} IS NOT NULL`,
    ),
    check(
      "booking_confirmations_row_ref_check",
      sql`${table.rowRef} IS NULL OR (length(btrim(${table.rowRef})) BETWEEN 1 AND 256 AND ${table.rowRef} = btrim(${table.rowRef}))`,
    ),
    check(
      "booking_confirmations_review_row_ref_check",
      sql`${table.state} <> 'review_required' OR ${table.rowRef} IS NOT NULL`,
    ),
    check(
      "booking_confirmations_page_ref_check",
      sql`${table.pageRef} IS NULL OR (length(btrim(${table.pageRef})) BETWEEN 1 AND 512 AND ${table.pageRef} = btrim(${table.pageRef}))`,
    ),
    check(
      "booking_confirmations_bank_row_pair_check",
      sql`(${table.bankRowVersion} IS NULL AND ${table.bankRowPayload} IS NULL) OR (${table.bankRowVersion} IS NOT NULL AND ${table.bankRowVersion} = 1 AND ${table.bankRowPayload} IS NOT NULL AND jsonb_typeof(${table.bankRowPayload}) = 'object')`,
    ),
    check(
      "booking_confirmations_review_bank_row_check",
      sql`${table.state} <> 'review_required' OR (${table.bankRowVersion} IS NOT NULL AND ${table.bankRowPayload} IS NOT NULL)`,
    ),
    check(
      "booking_confirmations_resolves_not_self_check",
      sql`${table.resolvesConfirmationId} IS NULL OR ${table.resolvesConfirmationId} <> ${table.id}`,
    ),
    check(
      "booking_confirmations_review_no_resolves_check",
      sql`${table.state} <> 'review_required' OR ${table.resolvesConfirmationId} IS NULL`,
    ),
    check("booking_confirmations_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const importReversals = pgTable(
  "import_reversals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    batchId: uuid("batch_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    mode: text("mode").$type<ImportRollbackMode>().notNull(),
    digest: text("digest").notNull(),
    reversedCount: integer("reversed_count").notNull(),
    blockedCount: integer("blocked_count").notNull(),
    reasonCounts: jsonb("reason_counts")
      .$type<Record<string, number>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("import_reversals_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "import_reversals_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "import_reversals_batch_fk",
      columns: [table.workspaceId, table.scopeId, table.batchId],
      foreignColumns: [
        importBatches.workspaceId,
        importBatches.scopeId,
        importBatches.id,
      ],
    }).onDelete("restrict"),
    index("import_reversals_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("import_reversals_ws_scope_batch_created_idx").on(
      table.workspaceId,
      table.scopeId,
      table.batchId,
      table.createdAt,
      table.id,
    ),
    check(
      "import_reversals_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("import_reversals_mode_check", sql`${table.mode} IN ('full', 'safe')`),
    check(
      "import_reversals_digest_check",
      sql`${table.digest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "import_reversals_reversed_count_check",
      sql`${table.reversedCount} >= 0`,
    ),
    check(
      "import_reversals_blocked_count_check",
      sql`${table.blockedCount} >= 0`,
    ),
    check(
      "import_reversals_reason_counts_check",
      sql`jsonb_typeof(${table.reasonCounts}) = 'object'`,
    ),
    check(
      "import_reversals_full_mode_no_blocked_check",
      sql`${table.mode} <> 'full' OR ${table.blockedCount} = 0`,
    ),
    check("import_reversals_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const reversalEffects = pgTable(
  "reversal_effects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    reversalId: uuid("reversal_id").notNull(),
    effectId: uuid("effect_id").notNull(),
    voidRevision: bigint("void_revision", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("reversal_effects_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("reversal_effects_ws_scope_effect_unique").on(
      table.workspaceId,
      table.scopeId,
      table.effectId,
    ),
    foreignKey({
      name: "reversal_effects_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "reversal_effects_reversal_fk",
      columns: [table.workspaceId, table.scopeId, table.reversalId],
      foreignColumns: [
        importReversals.workspaceId,
        importReversals.scopeId,
        importReversals.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "reversal_effects_effect_fk",
      columns: [table.workspaceId, table.scopeId, table.effectId],
      foreignColumns: [
        importEffects.workspaceId,
        importEffects.scopeId,
        importEffects.id,
      ],
    }).onDelete("restrict"),
    index("reversal_effects_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("reversal_effects_ws_scope_reversal_idx").on(
      table.workspaceId,
      table.scopeId,
      table.reversalId,
      table.id,
    ),
    check(
      "reversal_effects_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "reversal_effects_void_revision_check",
      sql`${table.voidRevision} >= 1`,
    ),
    check("reversal_effects_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const statementCoverage = pgTable(
  "statement_coverage",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    accountId: uuid("account_id").notNull(),
    batchId: uuid("batch_id").notNull(),
    fromDay: date("from_day", { mode: "string" }).notNull(),
    toDay: date("to_day", { mode: "string" }).notNull(),
    confirmed: boolean("confirmed").notNull().default(false),
    closingMinor: bigint("closing_minor", { mode: "bigint" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("statement_coverage_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("statement_coverage_ws_scope_batch_unique").on(
      table.workspaceId,
      table.scopeId,
      table.batchId,
    ),
    foreignKey({
      name: "statement_coverage_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "statement_coverage_account_fk",
      columns: [table.workspaceId, table.scopeId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.scopeId, accounts.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "statement_coverage_batch_fk",
      columns: [table.workspaceId, table.scopeId, table.batchId],
      foreignColumns: [
        importBatches.workspaceId,
        importBatches.scopeId,
        importBatches.id,
      ],
    }).onDelete("restrict"),
    index("statement_coverage_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("statement_coverage_ws_scope_account_days_idx").on(
      table.workspaceId,
      table.scopeId,
      table.accountId,
      table.fromDay,
      table.toDay,
      table.id,
    ),
    check(
      "statement_coverage_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "statement_coverage_day_order_check",
      sql`${table.fromDay} <= ${table.toDay}`,
    ),
    check("statement_coverage_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const flowOccurrences = pgTable(
  "flow_occurrences",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    occurrenceKey: text("occurrence_key").notNull(),
    dueOn: date("due_on", { mode: "string" }).notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    state: text("state").$type<DueState>().notNull().default("planned"),
    scheduledFlowId: uuid("scheduled_flow_id"),
    subscriptionId: uuid("subscription_id"),
    loanId: uuid("loan_id"),
    okiStatementId: uuid("oki_statement_id"),
    okiTaxYear: integer("oki_tax_year"),
    contractPaymentId: uuid("contract_payment_id"),
    rentDueId: uuid("rent_due_id"),
    businessReserveId: uuid("business_reserve_id"),
    transactionId: uuid("transaction_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("flow_occurrences_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("flow_occurrences_ws_scope_key_due_unique").on(
      table.workspaceId,
      table.scopeId,
      table.occurrenceKey,
      table.dueOn,
    ),
    foreignKey({
      name: "flow_occurrences_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "flow_occurrences_scheduled_flow_fk",
      columns: [table.workspaceId, table.scopeId, table.scheduledFlowId],
      foreignColumns: [
        scheduledFlows.workspaceId,
        scheduledFlows.scopeId,
        scheduledFlows.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "flow_occurrences_subscription_fk",
      columns: [table.workspaceId, table.scopeId, table.subscriptionId],
      foreignColumns: [
        subscriptions.workspaceId,
        subscriptions.scopeId,
        subscriptions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "flow_occurrences_loan_fk",
      columns: [table.workspaceId, table.scopeId, table.loanId],
      foreignColumns: [loans.workspaceId, loans.scopeId, loans.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "flow_occurrences_oki_statement_fk",
      columns: [table.workspaceId, table.scopeId, table.okiStatementId],
      foreignColumns: [
        okiStatements.workspaceId,
        okiStatements.scopeId,
        okiStatements.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "flow_occurrences_contract_payment_fk",
      columns: [table.workspaceId, table.scopeId, table.contractPaymentId],
      foreignColumns: [
        contractPayments.workspaceId,
        contractPayments.scopeId,
        contractPayments.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "flow_occurrences_rent_due_fk",
      columns: [table.workspaceId, table.scopeId, table.rentDueId],
      foreignColumns: [
        rentDues.workspaceId,
        rentDues.scopeId,
        rentDues.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "flow_occurrences_business_reserve_fk",
      columns: [table.workspaceId, table.scopeId, table.businessReserveId],
      foreignColumns: [
        businessReserves.workspaceId,
        businessReserves.scopeId,
        businessReserves.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "flow_occurrences_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    index("flow_occurrences_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("flow_occurrences_ws_scope_due_idx").on(
      table.workspaceId,
      table.scopeId,
      table.dueOn,
      table.occurrenceKey,
      table.id,
    ),
    index("flow_occurrences_ws_scope_scheduled_flow_idx")
      .on(table.workspaceId, table.scopeId, table.scheduledFlowId)
      .where(sql`${table.scheduledFlowId} IS NOT NULL`),
    index("flow_occurrences_ws_scope_subscription_idx")
      .on(table.workspaceId, table.scopeId, table.subscriptionId)
      .where(sql`${table.subscriptionId} IS NOT NULL`),
    index("flow_occurrences_ws_scope_loan_idx")
      .on(table.workspaceId, table.scopeId, table.loanId)
      .where(sql`${table.loanId} IS NOT NULL`),
    index("flow_occurrences_ws_scope_oki_statement_idx")
      .on(table.workspaceId, table.scopeId, table.okiStatementId)
      .where(sql`${table.okiStatementId} IS NOT NULL`),
    uniqueIndex("flow_occurrences_ws_scope_oki_year_uidx")
      .on(table.workspaceId, table.scopeId, table.okiTaxYear)
      .where(sql`${table.okiTaxYear} IS NOT NULL`),
    index("flow_occurrences_ws_scope_contract_payment_idx")
      .on(table.workspaceId, table.scopeId, table.contractPaymentId)
      .where(sql`${table.contractPaymentId} IS NOT NULL`),
    uniqueIndex("flow_occurrences_ws_scope_rent_due_uidx")
      .on(table.workspaceId, table.scopeId, table.rentDueId)
      .where(sql`${table.rentDueId} IS NOT NULL`),
    uniqueIndex("flow_occurrences_ws_scope_business_reserve_uidx")
      .on(table.workspaceId, table.scopeId, table.businessReserveId)
      .where(sql`${table.businessReserveId} IS NOT NULL`),
    index("flow_occurrences_ws_scope_tx_idx")
      .on(table.workspaceId, table.scopeId, table.transactionId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    check(
      "flow_occurrences_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "flow_occurrences_key_check",
      sql`length(btrim(${table.occurrenceKey})) BETWEEN 1 AND 240 AND ${table.occurrenceKey} = btrim(${table.occurrenceKey})`,
    ),
    check(
      "flow_occurrences_amount_minor_check",
      sql`${table.amountMinor} <> 0`,
    ),
    check(
      "flow_occurrences_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "flow_occurrences_state_check",
      sql`${table.state} IN ('planned', 'paid', 'cancelled')`,
    ),
    check(
      "flow_occurrences_oki_tax_year_check",
      sql`${table.okiTaxYear} IS NULL OR ${table.okiTaxYear} BETWEEN 2027 AND 2100`,
    ),
    check(
      "flow_occurrences_oki_statement_requires_year_check",
      sql`${table.okiStatementId} IS NULL OR ${table.okiTaxYear} IS NOT NULL`,
    ),
    check(
      "flow_occurrences_oki_private_check",
      sql`${table.okiTaxYear} IS NULL OR (${table.visibility} = 'private' AND ${table.currency} = 'PLN' AND ${table.amountMinor} < 0 AND ${table.dueOn} = pg_catalog.make_date(${table.okiTaxYear} + 1, 5, 31))`,
    ),
    check(
      "flow_occurrences_source_check",
      sql`${table.scheduledFlowId} IS NOT NULL OR ${table.subscriptionId} IS NOT NULL OR ${table.loanId} IS NOT NULL OR ${table.okiStatementId} IS NOT NULL OR ${table.okiTaxYear} IS NOT NULL OR ${table.contractPaymentId} IS NOT NULL OR ${table.rentDueId} IS NOT NULL OR ${table.businessReserveId} IS NOT NULL`,
    ),
    check(
      "flow_occurrences_tx_state_check",
      sql`${table.transactionId} IS NULL OR ${table.state} = 'paid'`,
    ),
    check("flow_occurrences_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const okiAccounts = pgTable(
  "oki_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    portfolioId: uuid("portfolio_id").notNull(),
    taxpayerUserId: uuid("taxpayer_user_id").notNull(),
    taxpayerConfirmed: boolean("taxpayer_confirmed").notNull().default(false),
    institutionName: text("institution_name").notNull(),
    accountForm: text("account_form").$type<OkiAccountForm>().notNull(),
    openedOn: date("opened_on", { mode: "string" }).notNull(),
    closedOn: date("closed_on", { mode: "string" }),
    fundException: boolean("fund_exception").notNull().default(false),
    fundExceptionBasis: text("fund_exception_basis"),
    fundExceptionSource: text("fund_exception_source"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("oki_accounts_portfolio_unique").on(table.portfolioId),
    unique("oki_accounts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("oki_accounts_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    unique("oki_accounts_ws_scope_portfolio_unique").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
    ),
    foreignKey({
      name: "oki_accounts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_accounts_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_accounts_taxpayer_membership_fk",
      columns: [table.workspaceId, table.taxpayerUserId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }).onDelete("restrict"),
    index("oki_accounts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("oki_accounts_ws_taxpayer_idx").on(
      table.workspaceId,
      table.taxpayerUserId,
      table.openedOn,
      table.id,
    ),
    index("oki_accounts_ws_scope_opened_idx").on(
      table.workspaceId,
      table.scopeId,
      table.openedOn,
      table.id,
    ),
    check(
      "oki_accounts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "oki_accounts_institution_name_check",
      sql`length(btrim(${table.institutionName})) BETWEEN 1 AND 160 AND ${table.institutionName} = btrim(${table.institutionName})`,
    ),
    check(
      "oki_accounts_account_form_check",
      sql`${table.accountForm} IN ('brokerage', 'bank_deposit', 'treasury_bonds', 'investment_fund', 'insurance', 'other')`,
    ),
    check(
      "oki_accounts_closed_on_check",
      sql`${table.closedOn} IS NULL OR ${table.closedOn} >= ${table.openedOn}`,
    ),
    check(
      "oki_accounts_private_taxpayer_check",
      sql`${table.visibility} <> 'private' OR ${table.taxpayerUserId} = ${table.ownerUserId}`,
    ),
    check(
      "oki_accounts_shared_confirmed_check",
      sql`${table.visibility} <> 'shared' OR ${table.taxpayerConfirmed} = true`,
    ),
    check(
      "oki_accounts_fund_exception_basis_check",
      sql`${table.fundExceptionBasis} IS NULL OR length(btrim(${table.fundExceptionBasis})) BETWEEN 1 AND 200`,
    ),
    check(
      "oki_accounts_fund_exception_source_check",
      sql`${table.fundExceptionSource} IS NULL OR length(btrim(${table.fundExceptionSource})) BETWEEN 1 AND 200`,
    ),
    check(
      "oki_accounts_fund_exception_form_check",
      sql`NOT ${table.fundException} OR ${table.accountForm} = 'investment_fund'`,
    ),
    check(
      "oki_accounts_fund_exception_evidence_check",
      sql`NOT ${table.fundException} OR (${table.fundExceptionBasis} IS NOT NULL AND length(btrim(${table.fundExceptionBasis})) BETWEEN 1 AND 200 AND ${table.fundExceptionSource} IS NOT NULL AND length(btrim(${table.fundExceptionSource})) BETWEEN 1 AND 200)`,
    ),
    check(
      "oki_accounts_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("oki_accounts_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const okiClassifications = pgTable(
  "oki_classifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    okiAccountId: uuid("oki_account_id").notNull(),
    instrumentId: uuid("instrument_id").references(() => instruments.id, {
      onDelete: "restrict",
    }),
    bondPositionId: uuid("bond_position_id"),
    cashKind: text("cash_kind").$type<OkiCashKind>(),
    validFrom: date("valid_from", { mode: "string" }).notNull(),
    validTo: date("valid_to", { mode: "string" }),
    okiGroup: text("oki_group").$type<OkiGroup>().notNull(),
    legalArticle: text("legal_article"),
    source: text("source").notNull(),
    confirmed: boolean("confirmed").notNull().default(false),
    valuationBasis: text("valuation_basis").$type<
      "issue_price" | "linear_discount"
    >(),
    issuePriceMinor: bigint("issue_price_minor", { mode: "bigint" }),
    nominalMinor: bigint("nominal_minor", { mode: "bigint" }),
    issueOn: date("issue_on", { mode: "string" }),
    maturityOn: date("maturity_on", { mode: "string" }),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("oki_classifications_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "oki_classifications_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_classifications_oki_account_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.okiAccountId,
      ],
      foreignColumns: [
        okiAccounts.workspaceId,
        okiAccounts.scopeId,
        okiAccounts.ownerUserId,
        okiAccounts.visibility,
        okiAccounts.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_classifications_bond_position_fk",
      columns: [table.workspaceId, table.scopeId, table.bondPositionId],
      foreignColumns: [
        bondPositions.workspaceId,
        bondPositions.scopeId,
        bondPositions.id,
      ],
    }).onDelete("restrict"),
    index("oki_classifications_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("oki_classifications_account_idx").on(
      table.workspaceId,
      table.scopeId,
      table.okiAccountId,
      table.validFrom,
      table.id,
    ),
    index("oki_classifications_instrument_idx")
      .on(table.workspaceId, table.scopeId, table.okiAccountId, table.instrumentId)
      .where(sql`${table.instrumentId} IS NOT NULL`),
    index("oki_classifications_bond_position_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.okiAccountId,
        table.bondPositionId,
      )
      .where(sql`${table.bondPositionId} IS NOT NULL`),
    index("oki_classifications_cash_kind_idx")
      .on(table.workspaceId, table.scopeId, table.okiAccountId, table.cashKind)
      .where(sql`${table.cashKind} IS NOT NULL`),
    index("oki_classifications_bond_position_fk_idx")
      .on(table.workspaceId, table.scopeId, table.bondPositionId)
      .where(sql`${table.bondPositionId} IS NOT NULL`),
    index("oki_classifications_instrument_fk_idx")
      .on(table.instrumentId)
      .where(sql`${table.instrumentId} IS NOT NULL`),
    check(
      "oki_classifications_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "oki_classifications_cash_kind_check",
      sql`${table.cashKind} IS NULL OR ${table.cashKind} IN ('pln_cash', 'foreign_cash', 'pln_deposit', 'foreign_deposit', 'settlement_receivable')`,
    ),
    check(
      "oki_classifications_exactly_one_target_check",
      sql`((${table.instrumentId} IS NOT NULL)::integer + (${table.bondPositionId} IS NOT NULL)::integer + (${table.cashKind} IS NOT NULL)::integer) = 1`,
    ),
    check(
      "oki_classifications_valid_range_check",
      sql`${table.validTo} IS NULL OR ${table.validTo} >= ${table.validFrom}`,
    ),
    check(
      "oki_classifications_group_check",
      sql`${table.okiGroup} IN ('savings', 'investment', 'non_exempt', 'unclassified')`,
    ),
    check(
      "oki_classifications_legal_article_check",
      sql`${table.legalArticle} IS NULL OR length(btrim(${table.legalArticle})) BETWEEN 1 AND 160`,
    ),
    check(
      "oki_classifications_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 200`,
    ),
    check(
      "oki_classifications_confirmed_art26_check",
      sql`NOT ${table.confirmed} OR ${table.okiGroup} = 'unclassified' OR (${table.legalArticle} IS NOT NULL AND ${table.legalArticle} ~* '(^|[^[:alnum:]])art\\.?[[:space:]]*26([^[:alnum:]]|$)')`,
    ),
    check(
      "oki_classifications_cash_kind_group_check",
      sql`${table.cashKind} IS NULL OR (${table.cashKind} IN ('foreign_cash', 'foreign_deposit') AND ${table.okiGroup} IN ('non_exempt', 'unclassified')) OR (${table.cashKind} IN ('pln_cash', 'pln_deposit') AND ${table.okiGroup} IN ('savings', 'non_exempt', 'unclassified')) OR ${table.cashKind} = 'settlement_receivable'`,
    ),
    check(
      "oki_classifications_valuation_basis_check",
      sql`${table.valuationBasis} IS NULL OR ${table.valuationBasis} IN ('issue_price', 'linear_discount')`,
    ),
    check(
      "oki_classifications_valuation_spec_check",
      sql`(${table.valuationBasis} IS NULL AND ${table.issuePriceMinor} IS NULL AND ${table.nominalMinor} IS NULL AND ${table.issueOn} IS NULL AND ${table.maturityOn} IS NULL) OR (${table.instrumentId} IS NOT NULL AND ${table.valuationBasis} IS NOT NULL AND ${table.valuationBasis} = 'issue_price' AND ${table.issuePriceMinor} IS NOT NULL AND ${table.issuePriceMinor} > 0 AND ${table.nominalMinor} IS NULL AND ${table.issueOn} IS NOT NULL AND ${table.maturityOn} IS NULL) OR (${table.instrumentId} IS NOT NULL AND ${table.valuationBasis} IS NOT NULL AND ${table.valuationBasis} = 'linear_discount' AND ${table.issuePriceMinor} IS NOT NULL AND ${table.issuePriceMinor} > 0 AND ${table.nominalMinor} IS NOT NULL AND ${table.nominalMinor} > 0 AND ${table.issueOn} IS NOT NULL AND ${table.maturityOn} IS NOT NULL AND ${table.maturityOn} > ${table.issueOn})`,
    ),
    check(
      "oki_classifications_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("oki_classifications_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const okiCashEvents = pgTable(
  "oki_cash_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    okiAccountId: uuid("oki_account_id").notNull(),
    portfolioId: uuid("portfolio_id").notNull(),
    transactionId: uuid("transaction_id"),
    eventKind: text("event_kind").$type<OkiCashEventKind>().notNull(),
    eventDay: date("event_day", { mode: "string" }).notNull(),
    lastValuationDay: date("last_valuation_day", { mode: "string" }),
    settledOn: date("settled_on", { mode: "string" }),
    cashKind: text("cash_kind")
      .$type<OkiCashKind>()
      .notNull()
      .default("pln_cash"),
    currency: text("currency").$type<Currency>().notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    plnMinor: bigint("pln_minor", { mode: "bigint" }),
    fxRateDay: date("fx_rate_day", { mode: "string" }),
    confirmed: boolean("confirmed").notNull().default(true),
    source: text("source").notNull(),
    externalRef: text("external_ref"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("oki_cash_events_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "oki_cash_events_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_cash_events_oki_account_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.okiAccountId,
      ],
      foreignColumns: [
        okiAccounts.workspaceId,
        okiAccounts.scopeId,
        okiAccounts.ownerUserId,
        okiAccounts.visibility,
        okiAccounts.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_cash_events_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_cash_events_tx_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    index("oki_cash_events_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("oki_cash_events_oki_account_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.okiAccountId,
    ),
    index("oki_cash_events_portfolio_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.portfolioId,
    ),
    uniqueIndex("oki_cash_events_ws_scope_tx_uidx")
      .on(table.workspaceId, table.scopeId, table.transactionId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    index("oki_cash_events_account_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.okiAccountId,
      table.eventDay,
      table.id,
    ),
    index("oki_cash_events_portfolio_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
      table.eventDay,
      table.id,
    ),
    uniqueIndex("oki_cash_events_account_ext_ref_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.okiAccountId,
        table.externalRef,
      )
      .where(sql`${table.externalRef} IS NOT NULL`),
    check(
      "oki_cash_events_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "oki_cash_events_kind_check",
      sql`${table.eventKind} IN ('deposit', 'withdrawal', 'receivable', 'transfer_in', 'transfer_out')`,
    ),
    check(
      "oki_cash_events_cash_kind_check",
      sql`${table.cashKind} IN ('pln_cash', 'foreign_cash', 'pln_deposit', 'foreign_deposit', 'settlement_receivable')`,
    ),
    check(
      "oki_cash_events_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check("oki_cash_events_amount_minor_check", sql`${table.amountMinor} > 0`),
    check(
      "oki_cash_events_pln_minor_check",
      sql`${table.plnMinor} IS NULL OR ${table.plnMinor} > 0`,
    ),
    check(
      "oki_cash_events_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 200`,
    ),
    check(
      "oki_cash_events_external_ref_check",
      sql`${table.externalRef} IS NULL OR length(btrim(${table.externalRef})) BETWEEN 1 AND 200`,
    ),
    check(
      "oki_cash_events_notes_check",
      sql`${table.notes} IS NULL OR length(${table.notes}) <= 500`,
    ),
    check("oki_cash_events_revision_check", sql`${table.revision} >= 1`),
    check(
      "oki_cash_events_settled_on_check",
      sql`${table.settledOn} IS NULL OR ${table.settledOn} >= ${table.eventDay}`,
    ),
    check(
      "oki_cash_events_last_val_day_check",
      sql`${table.lastValuationDay} IS NULL OR ${table.eventKind} IN ('transfer_in', 'transfer_out')`,
    ),
    check(
      "oki_cash_events_fx_rate_day_check",
      sql`${table.fxRateDay} IS NULL OR (${table.currency} <> 'PLN' AND ${table.fxRateDay} < ${table.eventDay})`,
    ),
    check(
      "oki_cash_events_pln_consistency_check",
      sql`${table.currency} <> 'PLN' OR ${table.plnMinor} IS NULL OR ${table.plnMinor} = ${table.amountMinor}`,
    ),
    check(
      "oki_cash_events_receivable_cash_kind_check",
      sql`(${table.eventKind} = 'receivable') = (${table.cashKind} = 'settlement_receivable')`,
    ),
  ],
);

export const okiDayComponents = pgTable(
  "oki_day_components",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    runId: uuid("run_id").notNull(),
    okiAccountId: uuid("oki_account_id").notNull(),
    portfolioId: uuid("portfolio_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    componentKey: text("component_key").notNull(),
    instrumentId: uuid("instrument_id").references(() => instruments.id, {
      onDelete: "restrict",
    }),
    bondPositionId: uuid("bond_position_id"),
    accountId: uuid("account_id"),
    cashEventId: uuid("cash_event_id"),
    quantityAtoms: numeric("quantity_atoms", { precision: 78, scale: 0 }),
    quantityScale: smallint("quantity_scale"),
    minor: bigint("minor", { mode: "bigint" }),
    valuationBasis: text("valuation_basis")
      .$type<OkiValuationBasis>()
      .notNull(),
    sourceDay: date("source_day", { mode: "string" }),
    okiGroup: text("oki_group").$type<OkiGroup>().notNull(),
    fxRateDay: date("fx_rate_day", { mode: "string" }),
    missingCodes: text("missing_codes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("oki_day_components_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("oki_day_components_run_portfolio_day_key_unique").on(
      table.workspaceId,
      table.scopeId,
      table.runId,
      table.portfolioId,
      table.day,
      table.componentKey,
    ),
    foreignKey({
      name: "oki_day_components_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_day_components_run_fk",
      columns: [table.workspaceId, table.scopeId, table.runId],
      foreignColumns: [
        valuationRuns.workspaceId,
        valuationRuns.scopeId,
        valuationRuns.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_day_components_oki_account_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.okiAccountId,
      ],
      foreignColumns: [
        okiAccounts.workspaceId,
        okiAccounts.scopeId,
        okiAccounts.ownerUserId,
        okiAccounts.visibility,
        okiAccounts.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_day_components_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_day_components_bond_position_fk",
      columns: [table.workspaceId, table.scopeId, table.bondPositionId],
      foreignColumns: [
        bondPositions.workspaceId,
        bondPositions.scopeId,
        bondPositions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_day_components_account_fk",
      columns: [table.workspaceId, table.scopeId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.scopeId, accounts.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_day_components_cash_event_fk",
      columns: [table.workspaceId, table.scopeId, table.cashEventId],
      foreignColumns: [
        okiCashEvents.workspaceId,
        okiCashEvents.scopeId,
        okiCashEvents.id,
      ],
    }).onDelete("restrict"),
    index("oki_day_components_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("oki_day_components_run_portfolio_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.runId,
      table.portfolioId,
      table.day,
    ),
    index("oki_day_components_oki_account_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.okiAccountId,
    ),
    index("oki_day_components_portfolio_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.portfolioId,
    ),
    index("oki_day_components_instrument_fk_idx")
      .on(table.instrumentId)
      .where(sql`${table.instrumentId} IS NOT NULL`),
    index("oki_day_components_bond_position_fk_idx")
      .on(table.workspaceId, table.scopeId, table.bondPositionId)
      .where(sql`${table.bondPositionId} IS NOT NULL`),
    index("oki_day_components_account_fk_idx")
      .on(table.workspaceId, table.scopeId, table.accountId)
      .where(sql`${table.accountId} IS NOT NULL`),
    index("oki_day_components_cash_event_fk_idx")
      .on(table.workspaceId, table.scopeId, table.cashEventId)
      .where(sql`${table.cashEventId} IS NOT NULL`),
    check(
      "oki_day_components_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "oki_day_components_key_check",
      sql`length(btrim(${table.componentKey})) BETWEEN 1 AND 160`,
    ),
    check(
      "oki_day_components_basis_check",
      sql`${table.valuationBasis} IN ('eod_cash', 'receivable', 'market_close', 'issue_price', 'linear_discount', 'fund_unit', 'savings_bond_art24', 'transfer_carry')`,
    ),
    check(
      "oki_day_components_group_check",
      sql`${table.okiGroup} IN ('savings', 'investment', 'non_exempt', 'unclassified')`,
    ),
    check("oki_day_components_revision_check", sql`${table.revision} >= 1`),
    check(
      "oki_day_components_qty_consistency_check",
      sql`(${table.quantityAtoms} IS NULL AND ${table.quantityScale} IS NULL) OR (${table.quantityAtoms} IS NOT NULL AND ${table.quantityScale} IS NOT NULL AND ${table.quantityScale} BETWEEN 0 AND 18)`,
    ),
    check(
      "oki_day_components_source_day_check",
      sql`${table.sourceDay} IS NULL OR ${table.sourceDay} <= ${table.day}`,
    ),
    check(
      "oki_day_components_fx_rate_day_check",
      sql`${table.fxRateDay} IS NULL OR ${table.fxRateDay} < ${table.day}`,
    ),
    check(
      "oki_day_components_outage_check",
      sql`${table.minor} IS NOT NULL OR cardinality(${table.missingCodes}) > 0`,
    ),
  ],
);

export const okiDays = pgTable(
  "oki_days",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    runId: uuid("run_id").notNull(),
    portfolioId: uuid("portfolio_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    okiGroup: text("oki_group").$type<OkiGroup>().notNull(),
    minor: bigint("minor", { mode: "bigint" }),
    sourceDay: date("source_day", { mode: "string" }),
    missingCodes: text("missing_codes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("oki_days_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("oki_days_run_portfolio_day_group_unique").on(
      table.workspaceId,
      table.scopeId,
      table.runId,
      table.portfolioId,
      table.day,
      table.okiGroup,
    ),
    foreignKey({
      name: "oki_days_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_days_run_fk",
      columns: [table.workspaceId, table.scopeId, table.runId],
      foreignColumns: [
        valuationRuns.workspaceId,
        valuationRuns.scopeId,
        valuationRuns.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_days_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_days_oki_portfolio_fk",
      columns: [table.workspaceId, table.scopeId, table.portfolioId],
      foreignColumns: [
        okiAccounts.workspaceId,
        okiAccounts.scopeId,
        okiAccounts.portfolioId,
      ],
    }).onDelete("restrict"),
    index("oki_days_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("oki_days_run_portfolio_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.runId,
      table.portfolioId,
      table.day,
    ),
    index("oki_days_portfolio_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.portfolioId,
    ),
    index("oki_days_portfolio_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.portfolioId,
      table.day,
      table.okiGroup,
    ),
    check(
      "oki_days_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "oki_days_group_check",
      sql`${table.okiGroup} IN ('savings', 'investment', 'non_exempt', 'unclassified')`,
    ),
    check("oki_days_revision_check", sql`${table.revision} >= 1`),
    check(
      "oki_days_source_day_check",
      sql`${table.sourceDay} IS NULL OR ${table.sourceDay} <= ${table.day}`,
    ),
    check(
      "oki_days_outage_check",
      sql`${table.minor} IS NOT NULL OR cardinality(${table.missingCodes}) > 0`,
    ),
  ],
);

export const okiStatements = pgTable(
  "oki_statements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull(),
    institutionRef: text("institution_ref").notNull(),
    accountRef: text("account_ref").notNull(),
    year: integer("year").notNull(),
    version: integer("version").notNull(),
    supersedesId: uuid("supersedes_id"),
    statementKind: text("statement_kind")
      .$type<OkiStatementKind>()
      .notNull()
      .default("oki_in"),
    meanS: bigint("mean_s", { mode: "bigint" }).notNull(),
    meanI: bigint("mean_i", { mode: "bigint" }).notNull(),
    meanN: bigint("mean_n", { mode: "bigint" }).notNull(),
    source: text("source").notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("oki_statements_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    uniqueIndex("oki_statements_ws_scope_inst_acc_year_ver_uidx").on(
      table.workspaceId,
      table.scopeId,
      sql`lower(btrim(${table.institutionRef}))`,
      sql`lower(btrim(${table.accountRef}))`,
      table.year,
      table.version,
    ),
    foreignKey({
      name: "oki_statements_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "oki_statements_supersedes_fk",
      columns: [table.workspaceId, table.scopeId, table.supersedesId],
      foreignColumns: [table.workspaceId, table.scopeId, table.id],
    }).onDelete("restrict"),
    index("oki_statements_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("oki_statements_ws_scope_year_idx").on(
      table.workspaceId,
      table.scopeId,
      table.year,
      table.institutionRef,
      table.accountRef,
      table.version,
    ),
    uniqueIndex("oki_statements_supersedes_uidx")
      .on(table.workspaceId, table.scopeId, table.supersedesId)
      .where(sql`${table.supersedesId} IS NOT NULL`),
    check(
      "oki_statements_visibility_check",
      sql`${table.visibility} = 'private'`,
    ),
    check(
      "oki_statements_institution_ref_check",
      sql`length(btrim(${table.institutionRef})) BETWEEN 1 AND 160 AND ${table.institutionRef} = btrim(${table.institutionRef})`,
    ),
    check(
      "oki_statements_account_ref_check",
      sql`length(btrim(${table.accountRef})) BETWEEN 1 AND 160 AND ${table.accountRef} = btrim(${table.accountRef})`,
    ),
    check(
      "oki_statements_year_check",
      sql`${table.year} BETWEEN 2000 AND 2100`,
    ),
    check("oki_statements_version_check", sql`${table.version} >= 1`),
    check(
      "oki_statements_kind_check",
      sql`${table.statementKind} IN ('oki_in', 'account_reconciliation', 'external_manual')`,
    ),
    check("oki_statements_mean_s_check", sql`${table.meanS} >= 0`),
    check("oki_statements_mean_i_check", sql`${table.meanI} >= 0`),
    check("oki_statements_mean_n_check", sql`${table.meanN} >= 0`),
    check(
      "oki_statements_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 200 AND ${table.source} = btrim(${table.source})`,
    ),
    check("oki_statements_revision_check", sql`${table.revision} >= 1`),
    check(
      "oki_statements_supersedes_not_self_check",
      sql`${table.supersedesId} IS NULL OR ${table.supersedesId} <> ${table.id}`,
    ),
  ],
);

export const inboxAliases = pgTable(
  "inbox_aliases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull(),
    alias: text("alias").notNull(),
    accountId: uuid("account_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("inbox_aliases_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("inbox_aliases_ws_scope_alias_unique").on(
      table.workspaceId,
      table.scopeId,
      table.alias,
    ),
    foreignKey({
      name: "inbox_aliases_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "inbox_aliases_account_fk",
      columns: [table.workspaceId, table.scopeId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.scopeId, accounts.id],
    }).onDelete("restrict"),
    index("inbox_aliases_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("inbox_aliases_ws_scope_account_idx").on(
      table.workspaceId,
      table.scopeId,
      table.accountId,
    ),
    check(
      "inbox_aliases_visibility_check",
      sql`${table.visibility} = 'private'`,
    ),
    check(
      "inbox_aliases_alias_check",
      sql`length(btrim(${table.alias})) BETWEEN 1 AND 64 AND ${table.alias} = btrim(${table.alias}) AND ${table.alias} ~ '^[a-z0-9][a-z0-9._-]{0,63}$'`,
    ),
    check("inbox_aliases_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const inboxEvents = pgTable(
  "inbox_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull(),
    aliasId: uuid("alias_id").notNull(),
    source: text("source").notNull(),
    externalEventId: text("external_event_id").notNull(),
    ingestionDigest: text("ingestion_digest").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    merchant: text("merchant").notNull(),
    state: text("state")
      .$type<InboxEventState>()
      .notNull()
      .default("pending"),
    bookingRef: uuid("booking_ref"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("inbox_events_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("inbox_events_ws_scope_source_ext_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.source,
      table.externalEventId,
    ),
    foreignKey({
      name: "inbox_events_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "inbox_events_alias_fk",
      columns: [table.workspaceId, table.scopeId, table.aliasId],
      foreignColumns: [
        inboxAliases.workspaceId,
        inboxAliases.scopeId,
        inboxAliases.id,
      ],
    }).onDelete("restrict"),
    index("inbox_events_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("inbox_events_ws_scope_alias_idx").on(
      table.workspaceId,
      table.scopeId,
      table.aliasId,
    ),
    index("inbox_events_ws_scope_state_occurred_idx").on(
      table.workspaceId,
      table.scopeId,
      table.state,
      table.occurredAt,
      table.id,
    ),
    index("inbox_events_pending_expires_idx")
      .on(table.workspaceId, table.scopeId, table.expiresAt)
      .where(sql`${table.state} = 'pending'`),
    uniqueIndex("inbox_events_ws_scope_booking_ref_uidx")
      .on(table.workspaceId, table.scopeId, table.bookingRef)
      .where(sql`${table.bookingRef} IS NOT NULL`),
    check(
      "inbox_events_visibility_check",
      sql`${table.visibility} = 'private'`,
    ),
    check(
      "inbox_events_source_check",
      sql`length(btrim(${table.source})) BETWEEN 1 AND 64 AND ${table.source} = btrim(${table.source}) AND ${table.source} ~ '^[a-z0-9][a-z0-9._-]{0,63}$'`,
    ),
    check(
      "inbox_events_external_event_id_check",
      sql`length(btrim(${table.externalEventId})) BETWEEN 1 AND 128 AND ${table.externalEventId} = btrim(${table.externalEventId})`,
    ),
    check(
      "inbox_events_ingestion_digest_check",
      sql`${table.ingestionDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "inbox_events_amount_minor_check",
      sql`${table.amountMinor} <> 0`,
    ),
    check(
      "inbox_events_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "inbox_events_merchant_check",
      sql`length(btrim(${table.merchant})) BETWEEN 1 AND 160 AND ${table.merchant} = btrim(${table.merchant})`,
    ),
    check(
      "inbox_events_state_check",
      sql`${table.state} IN ('pending', 'accepted', 'matched', 'review_required', 'rejected', 'expired')`,
    ),
    check(
      "inbox_events_booking_ref_state_check",
      sql`${table.state} NOT IN ('pending', 'rejected', 'expired') OR ${table.bookingRef} IS NULL`,
    ),
    check(
      "inbox_events_booking_ref_distinct_id_check",
      sql`${table.bookingRef} IS NULL OR ${table.bookingRef} <> ${table.id}`,
    ),
    check("inbox_events_revision_check", sql`${table.revision} >= 1`),
    check(
      "inbox_events_expires_after_created_check",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
);

export const inboxBookings = pgTable(
  "inbox_bookings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    transactionId: uuid("transaction_id").notNull(),
    eventId: uuid("event_id"),
    bookingRef: uuid("booking_ref").notNull(),
    reconciliationState: text("reconciliation_state")
      .$type<InboxBookingReconciliationState>()
      .notNull()
      .default("awaiting_bank"),
    settledOn: date("settled_on"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("inbox_bookings_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("inbox_bookings_ws_scope_tx_unique").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
    ),
    unique("inbox_bookings_ws_booking_ref_unique").on(
      table.workspaceId,
      table.bookingRef,
    ),
    foreignKey({
      name: "inbox_bookings_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "inbox_bookings_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "inbox_bookings_event_fk",
      columns: [table.workspaceId, table.scopeId, table.eventId],
      foreignColumns: [
        inboxEvents.workspaceId,
        inboxEvents.scopeId,
        inboxEvents.id,
      ],
    }).onDelete("restrict"),
    index("inbox_bookings_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    uniqueIndex("inbox_bookings_ws_scope_event_uidx")
      .on(table.workspaceId, table.scopeId, table.eventId)
      .where(sql`${table.eventId} IS NOT NULL`),
    index("inbox_bookings_ws_scope_state_idx").on(
      table.workspaceId,
      table.scopeId,
      table.reconciliationState,
      table.createdAt,
      table.id,
    ),
    check(
      "inbox_bookings_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "inbox_bookings_reconciliation_state_check",
      sql`${table.reconciliationState} IN ('awaiting_bank', 'matched', 'review_required')`,
    ),
    check(
      "inbox_bookings_visibility_event_check",
      sql`(${table.visibility} = 'private' AND ${table.eventId} IS NOT NULL) OR (${table.visibility} = 'shared' AND ${table.eventId} IS NULL)`,
    ),
    check(
      "inbox_bookings_ref_distinct_check",
      sql`${table.bookingRef} <> ${table.id} AND ${table.bookingRef} <> ${table.transactionId} AND (${table.eventId} IS NULL OR ${table.bookingRef} <> ${table.eventId})`,
    ),
    check(
      "inbox_bookings_settled_on_state_check",
      sql`${table.reconciliationState} <> 'awaiting_bank' OR ${table.settledOn} IS NULL`,
    ),
    check("inbox_bookings_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const bookingReviewDismissals = pgTable(
  "booking_review_dismissals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    confirmationId: uuid("confirmation_id").notNull(),
    transactionId: uuid("transaction_id"),
    reason: text("reason").notNull().default("user_dismissed"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("booking_review_dismissals_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("booking_review_dismissals_ws_scope_confirmation_unique").on(
      table.workspaceId,
      table.scopeId,
      table.confirmationId,
    ),
    foreignKey({
      name: "booking_review_dismissals_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "booking_review_dismissals_confirmation_fk",
      columns: [table.workspaceId, table.scopeId, table.confirmationId],
      foreignColumns: [
        bookingConfirmations.workspaceId,
        bookingConfirmations.scopeId,
        bookingConfirmations.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "booking_review_dismissals_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    index("booking_review_dismissals_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("booking_review_dismissals_ws_scope_tx_idx")
      .on(table.workspaceId, table.scopeId, table.transactionId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    check(
      "booking_review_dismissals_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "booking_review_dismissals_reason_check",
      sql`length(btrim(${table.reason})) BETWEEN 1 AND 128 AND ${table.reason} = btrim(${table.reason})`,
    ),
    check(
      "booking_review_dismissals_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    icon: text("icon"),
    color: text("color"),
    startsOn: date("starts_on"),
    endsOn: date("ends_on"),
    currency: text("currency").$type<Currency>().notNull(),
    budgetMinor: bigint("budget_minor", { mode: "bigint" }).notNull(),
    status: text("status")
      .$type<ProjectLifecycleStatus>()
      .notNull()
      .default("active"),
    assetId: uuid("asset_id"),
    excludeTypical: boolean("exclude_typical").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("projects_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "projects_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "projects_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    index("projects_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("projects_ws_scope_status_idx").on(
      table.workspaceId,
      table.scopeId,
      table.status,
      table.createdAt,
      table.id,
    ),
    index("projects_ws_scope_asset_idx")
      .on(table.workspaceId, table.scopeId, table.assetId)
      .where(sql`${table.assetId} IS NOT NULL`),
    index("projects_ws_scope_exclude_typical_idx")
      .on(table.workspaceId, table.scopeId, table.id)
      .where(sql`${table.excludeTypical} = true`),
    check(
      "projects_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "projects_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120`,
    ),
    check(
      "projects_currency_check",
      sql`${table.currency} IN ('PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF', 'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR', 'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR', 'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH')`,
    ),
    check("projects_budget_minor_check", sql`${table.budgetMinor} >= 0`),
    check(
      "projects_status_check",
      sql`${table.status} IN ('planned', 'active', 'completed', 'archived')`,
    ),
    check(
      "projects_date_range_check",
      sql`${table.startsOn} IS NULL OR ${table.endsOn} IS NULL OR ${table.endsOn} >= ${table.startsOn}`,
    ),
    check("projects_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const projectLimits = pgTable(
  "project_limits",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    projectId: uuid("project_id").notNull(),
    categoryId: uuid("category_id").notNull(),
    limitMinor: bigint("limit_minor", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("project_limits_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("project_limits_ws_scope_project_cat_unique").on(
      table.workspaceId,
      table.scopeId,
      table.projectId,
      table.categoryId,
    ),
    foreignKey({
      name: "project_limits_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_limits_project_fk",
      columns: [table.workspaceId, table.scopeId, table.projectId],
      foreignColumns: [projects.workspaceId, projects.scopeId, projects.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_limits_category_fk",
      columns: [table.workspaceId, table.scopeId, table.categoryId],
      foreignColumns: [categories.workspaceId, categories.scopeId, categories.id],
    }).onDelete("restrict"),
    index("project_limits_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("project_limits_ws_scope_category_idx").on(
      table.workspaceId,
      table.scopeId,
      table.categoryId,
    ),
    check(
      "project_limits_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("project_limits_limit_minor_check", sql`${table.limitMinor} >= 0`),
    check("project_limits_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const projectParts = pgTable(
  "project_parts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    projectId: uuid("project_id").notNull(),
    partKind: text("part_kind").$type<ProjectPartKind>().notNull(),
    transactionId: uuid("transaction_id"),
    splitId: uuid("split_id"),
    categoryId: uuid("category_id"),
    label: text("label"),
    occurredOn: date("occurred_on").notNull(),
    originalMinor: bigint("original_minor", { mode: "bigint" }).notNull(),
    originalCurrency: text("original_currency").$type<Currency>().notNull(),
    projectMinor: bigint("project_minor", { mode: "bigint" }),
    baseMinor: bigint("base_minor", { mode: "bigint" }),
    baseCurrency: text("base_currency").$type<Currency>(),
    projectFxN: numeric("project_fx_n", { precision: 78, scale: 0 }),
    projectFxD: numeric("project_fx_d", { precision: 78, scale: 0 }),
    projectFxSource: text("project_fx_source"),
    projectFxAsOf: date("project_fx_as_of"),
    baseFxN: numeric("base_fx_n", { precision: 78, scale: 0 }),
    baseFxD: numeric("base_fx_d", { precision: 78, scale: 0 }),
    baseFxSource: text("base_fx_source"),
    baseFxAsOf: date("base_fx_as_of"),
    scenarioFxN: numeric("scenario_fx_n", { precision: 78, scale: 0 }),
    scenarioFxD: numeric("scenario_fx_d", { precision: 78, scale: 0 }),
    scenarioFxSource: text("scenario_fx_source"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("project_parts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "project_parts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_parts_project_fk",
      columns: [table.workspaceId, table.scopeId, table.projectId],
      foreignColumns: [projects.workspaceId, projects.scopeId, projects.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_parts_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_parts_split_fk",
      columns: [table.workspaceId, table.scopeId, table.splitId],
      foreignColumns: [splits.workspaceId, splits.scopeId, splits.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_parts_category_fk",
      columns: [table.workspaceId, table.scopeId, table.categoryId],
      foreignColumns: [categories.workspaceId, categories.scopeId, categories.id],
    }).onDelete("restrict"),
    index("project_parts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("project_parts_ws_scope_project_idx").on(
      table.workspaceId,
      table.scopeId,
      table.projectId,
      table.occurredOn,
      table.id,
    ),
    index("project_parts_ws_scope_tx_idx")
      .on(table.workspaceId, table.scopeId, table.transactionId, table.splitId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    index("project_parts_ws_scope_split_idx")
      .on(table.workspaceId, table.scopeId, table.splitId)
      .where(sql`${table.splitId} IS NOT NULL`),
    index("project_parts_ws_scope_category_idx")
      .on(table.workspaceId, table.scopeId, table.categoryId)
      .where(sql`${table.categoryId} IS NOT NULL`),
    check(
      "project_parts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "project_parts_part_kind_check",
      sql`${table.partKind} IN ('expense', 'refund', 'planned_expense', 'expected_refund')`,
    ),
    check("project_parts_original_minor_check", sql`${table.originalMinor} > 0`),
    check(
      "project_parts_original_currency_check",
      sql`${table.originalCurrency} IN ('PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF', 'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR', 'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR', 'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH')`,
    ),
    check(
      "project_parts_base_currency_check",
      sql`${table.baseCurrency} IS NULL OR ${table.baseCurrency} IN ('PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF', 'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR', 'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR', 'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH')`,
    ),
    check("project_parts_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const projectDocuments = pgTable(
  "project_documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    projectId: uuid("project_id").notNull(),
    documentId: uuid("document_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("project_documents_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("project_documents_ws_scope_project_doc_unique").on(
      table.workspaceId,
      table.scopeId,
      table.projectId,
      table.documentId,
    ),
    foreignKey({
      name: "project_documents_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_documents_project_fk",
      columns: [table.workspaceId, table.scopeId, table.projectId],
      foreignColumns: [projects.workspaceId, projects.scopeId, projects.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_documents_document_fk",
      columns: [table.workspaceId, table.scopeId, table.documentId],
      foreignColumns: [documents.workspaceId, documents.scopeId, documents.id],
    }).onDelete("restrict"),
    index("project_documents_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("project_documents_ws_scope_doc_idx").on(
      table.workspaceId,
      table.scopeId,
      table.documentId,
    ),
    check(
      "project_documents_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("project_documents_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const localParties = pgTable(
  "local_parties",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    alias: text("alias").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("local_parties_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "local_parties_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("local_parties_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    check(
      "local_parties_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "local_parties_alias_check",
      sql`length(btrim(${table.alias})) BETWEEN 1 AND 120`,
    ),
    check(
      "local_parties_note_check",
      sql`${table.note} IS NULL OR length(btrim(${table.note})) BETWEEN 1 AND 500`,
    ),
    check("local_parties_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const personalLoans = pgTable(
  "personal_loans",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    partyId: uuid("party_id").notNull(),
    kind: text("kind").$type<PersonalLoanKind>().notNull(),
    principalMinor: bigint("principal_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    dueOn: date("due_on"),
    transactionId: uuid("transaction_id"),
    splitId: uuid("split_id"),
    ownMinor: bigint("own_minor", { mode: "bigint" }).notNull().default(0n),
    occurredOn: date("occurred_on").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("personal_loans_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "personal_loans_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "personal_loans_party_fk",
      columns: [table.workspaceId, table.scopeId, table.partyId],
      foreignColumns: [
        localParties.workspaceId,
        localParties.scopeId,
        localParties.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "personal_loans_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "personal_loans_split_fk",
      columns: [table.workspaceId, table.scopeId, table.splitId],
      foreignColumns: [splits.workspaceId, splits.scopeId, splits.id],
    }).onDelete("restrict"),
    index("personal_loans_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("personal_loans_ws_scope_party_idx").on(
      table.workspaceId,
      table.scopeId,
      table.partyId,
      table.occurredOn,
      table.id,
    ),
    index("personal_loans_ws_scope_tx_idx")
      .on(table.workspaceId, table.scopeId, table.transactionId, table.splitId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    index("personal_loans_ws_scope_split_idx")
      .on(table.workspaceId, table.scopeId, table.splitId)
      .where(sql`${table.splitId} IS NOT NULL`),
    index("personal_loans_ws_scope_due_idx")
      .on(table.workspaceId, table.scopeId, table.dueOn, table.id)
      .where(sql`${table.dueOn} IS NOT NULL`),
    check(
      "personal_loans_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "personal_loans_kind_check",
      sql`${table.kind} IN ('expense', 'lent', 'borrowed')`,
    ),
    check(
      "personal_loans_principal_minor_check",
      sql`${table.principalMinor} > 0`,
    ),
    check("personal_loans_own_minor_check", sql`${table.ownMinor} >= 0`),
    check(
      "personal_loans_own_minor_kind_check",
      sql`(${table.kind} = 'expense' AND ${table.ownMinor} >= 0) OR (${table.kind} IN ('lent', 'borrowed') AND ${table.ownMinor} = 0)`,
    ),
    check(
      "personal_loans_split_requires_tx_check",
      sql`${table.splitId} IS NULL OR ${table.transactionId} IS NOT NULL`,
    ),
    check("personal_loans_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const personalSettlements = pgTable(
  "personal_settlements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    claimId: uuid("claim_id").notNull(),
    counterClaimId: uuid("counter_claim_id"),
    kind: text("kind").$type<PersonalSettlementKindDb>().notNull(),
    settledOn: date("settled_on").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    settledClaimMinor: bigint("settled_claim_minor", {
      mode: "bigint",
    }).notNull(),
    baseMinor: bigint("base_minor", { mode: "bigint" }),
    fxSnapshotId: uuid("fx_snapshot_id"),
    fxN: numeric("fx_n", { precision: 78, scale: 0, mode: "bigint" }),
    fxD: numeric("fx_d", { precision: 78, scale: 0, mode: "bigint" }),
    fxSource: text("fx_source"),
    fxAsOf: date("fx_as_of"),
    transactionId: uuid("transaction_id"),
    categoryId: uuid("category_id"),
    surplusAction: text("surplus_action").$type<
      PersonalSettlementSurplusActionDb | null
    >(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("personal_settlements_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "personal_settlements_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "personal_settlements_claim_fk",
      columns: [table.workspaceId, table.scopeId, table.claimId],
      foreignColumns: [
        personalLoans.workspaceId,
        personalLoans.scopeId,
        personalLoans.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "personal_settlements_counter_claim_fk",
      columns: [table.workspaceId, table.scopeId, table.counterClaimId],
      foreignColumns: [
        personalLoans.workspaceId,
        personalLoans.scopeId,
        personalLoans.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "personal_settlements_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "personal_settlements_fx_snapshot_fk",
      columns: [table.workspaceId, table.scopeId, table.fxSnapshotId],
      foreignColumns: [
        fxSnapshots.workspaceId,
        fxSnapshots.scopeId,
        fxSnapshots.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "personal_settlements_category_fk",
      columns: [table.workspaceId, table.scopeId, table.categoryId],
      foreignColumns: [
        categories.workspaceId,
        categories.scopeId,
        categories.id,
      ],
    }).onDelete("restrict"),
    index("personal_settlements_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("personal_settlements_ws_scope_claim_idx").on(
      table.workspaceId,
      table.scopeId,
      table.claimId,
      table.settledOn,
      table.id,
    ),
    index("personal_settlements_ws_scope_counter_claim_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.counterClaimId,
        table.settledOn,
        table.id,
      )
      .where(sql`${table.counterClaimId} IS NOT NULL`),
    index("personal_settlements_ws_scope_tx_idx")
      .on(table.workspaceId, table.scopeId, table.transactionId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    index("personal_settlements_ws_scope_settled_idx").on(
      table.workspaceId,
      table.scopeId,
      table.settledOn,
      table.id,
    ),
    check(
      "personal_settlements_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "personal_settlements_kind_check",
      sql`${table.kind} IN ('bank', 'cash', 'offset', 'write_off')`,
    ),
    check(
      "personal_settlements_amount_minor_check",
      sql`${table.amountMinor} > 0`,
    ),
    check(
      "personal_settlements_settled_claim_minor_check",
      sql`${table.settledClaimMinor} > 0`,
    ),
    check(
      "personal_settlements_kind_links_check",
      sql`(${table.kind} IN ('bank', 'cash') AND ${table.transactionId} IS NOT NULL AND ${table.counterClaimId} IS NULL) OR (${table.kind} = 'offset' AND ${table.counterClaimId} IS NOT NULL AND ${table.counterClaimId} <> ${table.claimId} AND ${table.transactionId} IS NULL) OR (${table.kind} = 'write_off' AND ${table.transactionId} IS NULL AND ${table.counterClaimId} IS NULL)`,
    ),
    check(
      "personal_settlements_write_off_base_minor_check",
      sql`(${table.kind} = 'write_off' AND ${table.baseMinor} IS NOT NULL AND ${table.baseMinor} > 0) OR (${table.kind} <> 'write_off' AND ${table.baseMinor} IS NULL)`,
    ),
    check(
      "personal_settlements_fx_pair_check",
      sql`(${table.fxSnapshotId} IS NULL AND ${table.fxN} IS NULL AND ${table.fxD} IS NULL AND ${table.fxSource} IS NULL AND ${table.fxAsOf} IS NULL) OR (${table.fxN} IS NOT NULL AND ${table.fxN} > 0 AND ${table.fxD} IS NOT NULL AND ${table.fxD} > 0 AND ${table.fxSource} IS NOT NULL AND length(btrim(${table.fxSource})) BETWEEN 1 AND 64 AND ${table.fxAsOf} IS NOT NULL)`,
    ),
    check(
      "personal_settlements_category_kind_check",
      sql`${table.categoryId} IS NULL OR ${table.kind} = 'write_off'`,
    ),
    check(
      "personal_settlements_surplus_action_check",
      sql`${table.surplusAction} IS NULL OR (${table.kind} IN ('bank', 'cash') AND ${table.surplusAction} IN ('separate', 'return'))`,
    ),
    check("personal_settlements_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const claimValuations = pgTable(
  "claim_valuations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    claimId: uuid("claim_id").notNull(),
    asOf: date("as_of").notNull(),
    recoverableMinor: bigint("recoverable_minor", { mode: "bigint" }).notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("claim_valuations_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("claim_valuations_ws_scope_claim_as_of_unique").on(
      table.workspaceId,
      table.scopeId,
      table.claimId,
      table.asOf,
    ),
    foreignKey({
      name: "claim_valuations_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "claim_valuations_claim_fk",
      columns: [table.workspaceId, table.scopeId, table.claimId],
      foreignColumns: [
        personalLoans.workspaceId,
        personalLoans.scopeId,
        personalLoans.id,
      ],
    }).onDelete("restrict"),
    index("claim_valuations_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("claim_valuations_ws_scope_claim_as_of_idx").on(
      table.workspaceId,
      table.scopeId,
      table.claimId,
      table.asOf,
      table.id,
    ),
    check(
      "claim_valuations_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "claim_valuations_recoverable_minor_check",
      sql`${table.recoverableMinor} >= 0`,
    ),
    check("claim_valuations_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const contracts = pgTable(
  "contracts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    provider: text("provider"),
    policyNumber: text("policy_number"),
    kind: text("kind").$type<ContractKind>().notNull(),
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    endsOn: date("ends_on", { mode: "string" }),
    autoRenew: boolean("auto_renew").notNull().default(false),
    renewalMinor: bigint("renewal_minor", { mode: "bigint" }),
    renewalCurrency: text("renewal_currency").$type<Currency>(),
    noticeOpens: date("notice_opens", { mode: "string" }),
    noticeCount: integer("notice_count"),
    noticeUnit: text("notice_unit")
      .$type<ContractNoticeUnit>()
      .notNull()
      .default("manual"),
    noticeOverride: date("notice_override", { mode: "string" }),
    noticeSentOn: date("notice_sent_on", { mode: "string" }),
    noticeConfirmedOn: date("notice_confirmed_on", { mode: "string" }),
    decision: text("decision")
      .$type<ContractDecision>()
      .notNull()
      .default("undecided"),
    verified: boolean("verified").notNull().default(true),
    suggestionSource: text("suggestion_source").$type<
      ContractSuggestionSource | null
    >(),
    reminderOpenOffsets: integer("reminder_open_offsets")
      .array()
      .notNull()
      .default(sql`ARRAY[45]::integer[]`),
    reminderLastOffsets: integer("reminder_last_offsets")
      .array()
      .notNull()
      .default(sql`ARRAY[30, 7, 0]::integer[]`),
    documentId: uuid("document_id"),
    assetId: uuid("asset_id"),
    accountId: uuid("account_id"),
    subscriptionId: uuid("subscription_id"),
    notes: text("notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("contracts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "contracts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "contracts_document_fk",
      columns: [table.workspaceId, table.scopeId, table.documentId],
      foreignColumns: [
        documents.workspaceId,
        documents.scopeId,
        documents.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "contracts_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [
        properties.workspaceId,
        properties.scopeId,
        properties.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "contracts_account_fk",
      columns: [table.workspaceId, table.scopeId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.scopeId, accounts.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "contracts_subscription_fk",
      columns: [table.workspaceId, table.scopeId, table.subscriptionId],
      foreignColumns: [
        subscriptions.workspaceId,
        subscriptions.scopeId,
        subscriptions.id,
      ],
    }).onDelete("restrict"),
    index("contracts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("contracts_ws_scope_ends_idx")
      .on(table.workspaceId, table.scopeId, table.endsOn, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    index("contracts_ws_scope_document_idx")
      .on(table.workspaceId, table.scopeId, table.documentId)
      .where(sql`${table.documentId} IS NOT NULL`),
    index("contracts_ws_scope_asset_idx")
      .on(table.workspaceId, table.scopeId, table.assetId)
      .where(sql`${table.assetId} IS NOT NULL`),
    index("contracts_ws_scope_account_idx")
      .on(table.workspaceId, table.scopeId, table.accountId)
      .where(sql`${table.accountId} IS NOT NULL`),
    index("contracts_ws_scope_subscription_idx")
      .on(table.workspaceId, table.scopeId, table.subscriptionId)
      .where(sql`${table.subscriptionId} IS NOT NULL`),
    check(
      "contracts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "contracts_kind_check",
      sql`${table.kind} IN ('life_insurance', 'home_insurance', 'auto_insurance', 'telecom', 'utilities', 'lease', 'loyalty', 'other')`,
    ),
    check(
      "contracts_notice_unit_check",
      sql`${table.noticeUnit} IN ('days', 'months', 'manual')`,
    ),
    check(
      "contracts_decision_check",
      sql`${table.decision} IN ('undecided', 'keep', 'cancel', 'renewed')`,
    ),
    check("contracts_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const contractPayments = pgTable(
  "contract_payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    contractId: uuid("contract_id").notNull(),
    scheduledFlowId: uuid("scheduled_flow_id"),
    subscriptionId: uuid("subscription_id"),
    inheritContractSubscription: boolean("inherit_contract_subscription")
      .notNull()
      .default(true),
    label: text("label").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    cadence: text("cadence").$type<ContractPaymentCadence>().notNull(),
    startsOn: date("starts_on", { mode: "string" }).notNull(),
    endsOn: date("ends_on", { mode: "string" }),
    nextDueOn: date("next_due_on", { mode: "string" }).notNull(),
    obligationEndsOn: date("obligation_ends_on", { mode: "string" }),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("contract_payments_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "contract_payments_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "contract_payments_contract_fk",
      columns: [table.workspaceId, table.scopeId, table.contractId],
      foreignColumns: [contracts.workspaceId, contracts.scopeId, contracts.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "contract_payments_scheduled_flow_fk",
      columns: [table.workspaceId, table.scopeId, table.scheduledFlowId],
      foreignColumns: [
        scheduledFlows.workspaceId,
        scheduledFlows.scopeId,
        scheduledFlows.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "contract_payments_subscription_fk",
      columns: [table.workspaceId, table.scopeId, table.subscriptionId],
      foreignColumns: [
        subscriptions.workspaceId,
        subscriptions.scopeId,
        subscriptions.id,
      ],
    }).onDelete("restrict"),
    index("contract_payments_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("contract_payments_ws_scope_contract_idx").on(
      table.workspaceId,
      table.scopeId,
      table.contractId,
      table.nextDueOn,
      table.id,
    ),
    index("contract_payments_ws_scope_scheduled_flow_idx")
      .on(table.workspaceId, table.scopeId, table.scheduledFlowId)
      .where(sql`${table.scheduledFlowId} IS NOT NULL`),
    index("contract_payments_ws_scope_subscription_idx")
      .on(table.workspaceId, table.scopeId, table.subscriptionId)
      .where(sql`${table.subscriptionId} IS NOT NULL`),
    check(
      "contract_payments_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "contract_payments_amount_minor_check",
      sql`${table.amountMinor} > 0`,
    ),
    check(
      "contract_payments_cadence_check",
      sql`${table.cadence} IN ('once', 'monthly', 'quarterly', 'semiannual', 'annual')`,
    ),
    check(
      "contract_payments_inherit_sub_check",
      sql`${table.scheduledFlowId} IS NULL OR ${table.inheritContractSubscription} = false`,
    ),
    check("contract_payments_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const contractReminders = pgTable(
  "contract_reminders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    contractId: uuid("contract_id").notNull(),
    contractRevision: bigint("contract_revision", { mode: "bigint" }).notNull(),
    windowKey: text("window_key").notNull(),
    kind: text("kind").$type<ContractReminderKind>().notNull(),
    offsetDays: integer("offset_days").notNull(),
    targetDay: date("target_day", { mode: "string" }).notNull(),
    remindOn: date("remind_on", { mode: "string" }).notNull(),
    status: text("status")
      .$type<ContractReminderStatus>()
      .notNull()
      .default("scheduled"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("contract_reminders_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("contract_reminders_ws_scope_rev_alert_unique").on(
      table.workspaceId,
      table.scopeId,
      table.contractId,
      table.windowKey,
      table.remindOn,
      table.contractRevision,
    ),
    foreignKey({
      name: "contract_reminders_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "contract_reminders_contract_fk",
      columns: [table.workspaceId, table.scopeId, table.contractId],
      foreignColumns: [contracts.workspaceId, contracts.scopeId, contracts.id],
    }).onDelete("restrict"),
    index("contract_reminders_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("contract_reminders_ws_scope_contract_due_idx").on(
      table.workspaceId,
      table.scopeId,
      table.contractId,
      table.remindOn,
      table.id,
    ),
    uniqueIndex("contract_reminders_active_alert_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.contractId,
        table.windowKey,
        table.remindOn,
      )
      .where(sql`${table.status} <> 'cancelled'`),
    check(
      "contract_reminders_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "contract_reminders_kind_check",
      sql`${table.kind} IN ('open', 'last')`,
    ),
    check(
      "contract_reminders_status_check",
      sql`${table.status} IN ('scheduled', 'sent', 'cancelled', 'dismissed')`,
    ),
    check("contract_reminders_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const assetCostParts = pgTable(
  "asset_cost_parts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    assetId: uuid("asset_id").notNull(),
    transactionId: uuid("transaction_id").notNull(),
    splitId: uuid("split_id"),
    minor: bigint("minor", { mode: "bigint" }).notNull(),
    kind: text("kind").$type<AssetCostKind>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("asset_cost_parts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "asset_cost_parts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "asset_cost_parts_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "asset_cost_parts_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "asset_cost_parts_split_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.transactionId,
        table.splitId,
      ],
      foreignColumns: [
        splits.workspaceId,
        splits.scopeId,
        splits.transactionId,
        splits.id,
      ],
    }).onDelete("restrict"),
    index("asset_cost_parts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("asset_cost_parts_ws_scope_asset_idx").on(
      table.workspaceId,
      table.scopeId,
      table.assetId,
      table.createdAt,
      table.id,
    ),
    index("asset_cost_parts_ws_scope_tx_idx").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
      table.splitId,
    ),
    index("asset_cost_parts_ws_scope_split_idx")
      .on(table.workspaceId, table.scopeId, table.splitId)
      .where(sql`${table.splitId} IS NOT NULL`),
    uniqueIndex("asset_cost_parts_ws_scope_tx_whole_uidx")
      .on(table.workspaceId, table.scopeId, table.transactionId)
      .where(sql`${table.splitId} IS NULL`),
    check(
      "asset_cost_parts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("asset_cost_parts_minor_check", sql`${table.minor} > 0`),
    check(
      "asset_cost_parts_kind_check",
      sql`${table.kind} IN ('fuel', 'charging', 'insurance', 'service', 'tires', 'parking_tolls', 'inspection', 'wash_other', 'financing_fee', 'utilities', 'admin_hoa', 'property_tax', 'maintenance', 'renovation', 'capex', 'other')`,
    ),
    check("asset_cost_parts_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const vehicleEnergy = pgTable(
  "vehicle_energy",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    assetId: uuid("asset_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    odometerKm: bigint("odometer_km", { mode: "bigint" }).notNull(),
    carrier: text("carrier").$type<EnergyCarrier>().notNull(),
    quantityAtoms: numeric("quantity_atoms", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    quantityScale: integer("quantity_scale").notNull(),
    fullFill: boolean("full_fill").notNull().default(false),
    meterReset: boolean("meter_reset").notNull().default(false),
    transactionId: uuid("transaction_id").notNull(),
    splitId: uuid("split_id"),
    costMinor: bigint("cost_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("vehicle_energy_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "vehicle_energy_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "vehicle_energy_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "vehicle_energy_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "vehicle_energy_split_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.transactionId,
        table.splitId,
      ],
      foreignColumns: [
        splits.workspaceId,
        splits.scopeId,
        splits.transactionId,
        splits.id,
      ],
    }).onDelete("restrict"),
    index("vehicle_energy_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("vehicle_energy_ws_scope_asset_carrier_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.assetId,
      table.carrier,
      table.day,
      table.createdAt,
      table.id,
    ),
    index("vehicle_energy_ws_scope_tx_idx").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
      table.splitId,
    ),
    index("vehicle_energy_ws_scope_split_idx")
      .on(table.workspaceId, table.scopeId, table.splitId)
      .where(sql`${table.splitId} IS NOT NULL`),
    uniqueIndex("vehicle_energy_ws_scope_tx_carrier_whole_uidx")
      .on(table.workspaceId, table.scopeId, table.transactionId, table.carrier)
      .where(sql`${table.splitId} IS NULL`),
    uniqueIndex("vehicle_energy_ws_scope_tx_split_carrier_uidx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.transactionId,
        table.splitId,
        table.carrier,
      )
      .where(sql`${table.splitId} IS NOT NULL`),
    check(
      "vehicle_energy_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("vehicle_energy_odometer_km_check", sql`${table.odometerKm} >= 0`),
    check(
      "vehicle_energy_carrier_check",
      sql`${table.carrier} IN ('fuel', 'electric')`,
    ),
    check(
      "vehicle_energy_quantity_atoms_check",
      sql`${table.quantityAtoms} > 0 AND scale(${table.quantityAtoms}) = 0`,
    ),
    check(
      "vehicle_energy_quantity_scale_check",
      sql`${table.quantityScale} BETWEEN 0 AND 9`,
    ),
    check("vehicle_energy_cost_minor_check", sql`${table.costMinor} > 0`),
    check(
      "vehicle_energy_currency_check",
      sql`${table.currency} IN ('PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF', 'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR', 'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR', 'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH')`,
    ),
    check("vehicle_energy_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const propertyProfiles = pgTable(
  "property_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    assetId: uuid("asset_id").notNull(),
    areaMilliM2: bigint("area_milli_m2", { mode: "bigint" }),
    purchaseFeesMinor: bigint("purchase_fees_minor", { mode: "bigint" })
      .notNull()
      .default(0n),
    equityMinor: bigint("equity_minor", { mode: "bigint" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("property_profiles_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("property_profiles_ws_scope_asset_unique").on(
      table.workspaceId,
      table.scopeId,
      table.assetId,
    ),
    foreignKey({
      name: "property_profiles_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "property_profiles_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    index("property_profiles_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    check(
      "property_profiles_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "property_profiles_area_milli_m2_check",
      sql`${table.areaMilliM2} IS NULL OR ${table.areaMilliM2} > 0`,
    ),
    check(
      "property_profiles_purchase_fees_minor_check",
      sql`${table.purchaseFeesMinor} >= 0`,
    ),
    check(
      "property_profiles_equity_minor_check",
      sql`${table.equityMinor} IS NULL OR ${table.equityMinor} >= 0`,
    ),
    check("property_profiles_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const propertyUsage = pgTable(
  "property_usage",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    assetId: uuid("asset_id").notNull(),
    fromDay: date("from_day", { mode: "string" }).notNull(),
    toDay: date("to_day", { mode: "string" }),
    kind: text("kind").$type<Usage>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("property_usage_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("property_usage_ws_scope_asset_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.assetId,
      table.id,
    ),
    foreignKey({
      name: "property_usage_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "property_usage_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    index("property_usage_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("property_usage_ws_scope_asset_from_idx").on(
      table.workspaceId,
      table.scopeId,
      table.assetId,
      table.fromDay,
      table.id,
    ),
    check(
      "property_usage_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "property_usage_kind_check",
      sql`${table.kind} IN ('own', 'rent', 'vacant')`,
    ),
    check(
      "property_usage_period_check",
      sql`${table.toDay} IS NULL OR ${table.toDay} > ${table.fromDay}`,
    ),
    check("property_usage_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const propertyOwnership = pgTable(
  "property_ownership",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    assetId: uuid("asset_id").notNull(),
    fromDay: date("from_day", { mode: "string" }).notNull(),
    toDay: date("to_day", { mode: "string" }),
    shareN: numeric("share_n", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    shareD: numeric("share_d", {
      precision: 78,
      scale: 0,
      mode: "bigint",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("property_ownership_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "property_ownership_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "property_ownership_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    index("property_ownership_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("property_ownership_ws_scope_asset_from_idx").on(
      table.workspaceId,
      table.scopeId,
      table.assetId,
      table.fromDay,
      table.id,
    ),
    check(
      "property_ownership_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "property_ownership_period_check",
      sql`${table.toDay} IS NULL OR ${table.toDay} > ${table.fromDay}`,
    ),
    check(
      "property_ownership_share_n_check",
      sql`${table.shareN} > 0 AND scale(${table.shareN}) = 0`,
    ),
    check(
      "property_ownership_share_d_check",
      sql`${table.shareD} > 0 AND scale(${table.shareD}) = 0`,
    ),
    check(
      "property_ownership_share_range_check",
      sql`${table.shareN} <= ${table.shareD}`,
    ),
    check("property_ownership_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const rentDues = pgTable(
  "rent_dues",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    assetId: uuid("asset_id").notNull(),
    usageId: uuid("usage_id").notNull(),
    contractId: uuid("contract_id"),
    dueOn: date("due_on", { mode: "string" }).notNull(),
    minor: bigint("minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("rent_dues_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "rent_dues_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "rent_dues_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "rent_dues_usage_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId, table.usageId],
      foreignColumns: [
        propertyUsage.workspaceId,
        propertyUsage.scopeId,
        propertyUsage.assetId,
        propertyUsage.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "rent_dues_contract_fk",
      columns: [table.workspaceId, table.scopeId, table.contractId],
      foreignColumns: [contracts.workspaceId, contracts.scopeId, contracts.id],
    }).onDelete("restrict"),
    index("rent_dues_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("rent_dues_ws_scope_asset_due_idx").on(
      table.workspaceId,
      table.scopeId,
      table.assetId,
      table.dueOn,
      table.id,
    ),
    index("rent_dues_ws_scope_usage_idx").on(
      table.workspaceId,
      table.scopeId,
      table.assetId,
      table.usageId,
    ),
    index("rent_dues_ws_scope_contract_idx")
      .on(table.workspaceId, table.scopeId, table.contractId)
      .where(sql`${table.contractId} IS NOT NULL`),
    check(
      "rent_dues_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("rent_dues_minor_check", sql`${table.minor} > 0`),
    check(
      "rent_dues_currency_check",
      sql`${table.currency} IN ('PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF', 'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR', 'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR', 'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH')`,
    ),
    check(
      "rent_dues_notes_check",
      sql`${table.notes} IS NULL OR length(btrim(${table.notes})) BETWEEN 1 AND 500`,
    ),
    check("rent_dues_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const rentReceipts = pgTable(
  "rent_receipts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    dueId: uuid("due_id").notNull(),
    transactionId: uuid("transaction_id").notNull(),
    splitId: uuid("split_id"),
    minor: bigint("minor", { mode: "bigint" }).notNull(),
    classification: text("classification")
      .$type<"rent" | "pass_through" | "owner_utilities">()
      .notNull(),
    confirmed: boolean("confirmed").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("rent_receipts_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "rent_receipts_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "rent_receipts_due_fk",
      columns: [table.workspaceId, table.scopeId, table.dueId],
      foreignColumns: [rentDues.workspaceId, rentDues.scopeId, rentDues.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "rent_receipts_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "rent_receipts_split_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.transactionId,
        table.splitId,
      ],
      foreignColumns: [
        splits.workspaceId,
        splits.scopeId,
        splits.transactionId,
        splits.id,
      ],
    }).onDelete("restrict"),
    index("rent_receipts_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("rent_receipts_ws_scope_due_idx").on(
      table.workspaceId,
      table.scopeId,
      table.dueId,
      table.createdAt,
      table.id,
    ),
    index("rent_receipts_ws_scope_tx_idx").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
      table.splitId,
    ),
    index("rent_receipts_ws_scope_split_idx")
      .on(table.workspaceId, table.scopeId, table.splitId)
      .where(sql`${table.splitId} IS NOT NULL`),
    check(
      "rent_receipts_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("rent_receipts_minor_check", sql`${table.minor} > 0`),
    check(
      "rent_receipts_classification_check",
      sql`${table.classification} IN ('rent', 'pass_through', 'owner_utilities')`,
    ),
    check(
      "rent_receipts_rent_confirmed_check",
      sql`${table.classification} <> 'rent' OR ${table.confirmed} = true`,
    ),
    check("rent_receipts_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const rentalDeposits = pgTable(
  "rental_deposits",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    assetId: uuid("asset_id").notNull(),
    transactionId: uuid("transaction_id"),
    day: date("day", { mode: "string" }).notNull(),
    kind: text("kind")
      .$type<"received" | "refunded" | "forfeited">()
      .notNull(),
    minor: bigint("minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("rental_deposits_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "rental_deposits_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "rental_deposits_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [properties.workspaceId, properties.scopeId, properties.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "rental_deposits_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    index("rental_deposits_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("rental_deposits_ws_scope_asset_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.assetId,
      table.currency,
      table.day,
      table.createdAt,
      table.id,
    ),
    index("rental_deposits_ws_scope_tx_idx")
      .on(table.workspaceId, table.scopeId, table.transactionId)
      .where(sql`${table.transactionId} IS NOT NULL`),
    check(
      "rental_deposits_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "rental_deposits_kind_check",
      sql`${table.kind} IN ('received', 'refunded', 'forfeited')`,
    ),
    check("rental_deposits_minor_check", sql`${table.minor} > 0`),
    check(
      "rental_deposits_currency_check",
      sql`${table.currency} IN ('PLN', 'EUR', 'USD', 'GBP', 'CHF', 'CZK', 'SEK', 'NOK', 'DKK', 'HUF', 'RON', 'BGN', 'CAD', 'AUD', 'NZD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR', 'JOD', 'TND', 'SGD', 'HKD', 'CNY', 'INR', 'BRL', 'MXN', 'TRY', 'ZAR', 'AED', 'SAR', 'ILS', 'ISK', 'VND', 'CLP', 'UAH')`,
    ),
    check(
      "rental_deposits_notes_check",
      sql`${table.notes} IS NULL OR length(btrim(${table.notes})) BETWEEN 1 AND 500`,
    ),
    check(
      "rental_deposits_kind_tx_check",
      sql`(${table.kind} IN ('received', 'refunded') AND ${table.transactionId} IS NOT NULL) OR (${table.kind} = 'forfeited' AND ${table.transactionId} IS NULL)`,
    ),
    check("rental_deposits_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const rentalTaxProfiles = pgTable(
  "rental_tax_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull(),
    year: integer("year").notNull(),
    maritalElection: boolean("marital_election").notNull().default(false),
    maritalCommunityConfirmed: boolean("marital_community_confirmed")
      .notNull()
      .default(false),
    statementFiledConfirmed: boolean("statement_filed_confirmed")
      .notNull()
      .default(false),
    evidence: text("evidence"),
    ruleVersion: text("rule_version").notNull(),
    verifiedMixedExcessSplit: boolean("verified_mixed_excess_split")
      .notNull()
      .default(false),
    verifiedRelatedExcessMinor: bigint("verified_related_excess_minor", {
      mode: "bigint",
    }),
    verifiedRevenueFingerprint: text("verified_revenue_fingerprint"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("rental_tax_profiles_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("rental_tax_profiles_ws_scope_owner_year_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.year,
    ),
    foreignKey({
      name: "rental_tax_profiles_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("rental_tax_profiles_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    check(
      "rental_tax_profiles_visibility_check",
      sql`${table.visibility} = 'private'`,
    ),
    check(
      "rental_tax_profiles_year_check",
      sql`${table.year} BETWEEN 2020 AND 2100`,
    ),
    check(
      "rental_tax_profiles_evidence_check",
      sql`${table.evidence} IS NULL OR (length(btrim(${table.evidence})) BETWEEN 1 AND 500 AND ${table.evidence} = btrim(${table.evidence}))`,
    ),
    check(
      "rental_tax_profiles_rule_version_check",
      sql`length(btrim(${table.ruleVersion})) BETWEEN 1 AND 64 AND ${table.ruleVersion} = btrim(${table.ruleVersion})`,
    ),
    check("rental_tax_profiles_revision_check", sql`${table.revision} >= 1`),
    check(
      "rental_tax_profiles_marital_confirmed_check",
      sql`${table.maritalElection} = false OR (${table.maritalCommunityConfirmed} = true AND ${table.statementFiledConfirmed} = true)`,
    ),
    check(
      "rental_tax_profiles_verified_related_excess_minor_check",
      sql`${table.verifiedRelatedExcessMinor} IS NULL OR ${table.verifiedRelatedExcessMinor} >= 0`,
    ),
    check(
      "rental_tax_profiles_verified_revenue_fingerprint_check",
      sql`${table.verifiedRevenueFingerprint} IS NULL OR ${table.verifiedRevenueFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "rental_tax_profiles_verified_mixed_fingerprint_check",
      sql`(${table.verifiedMixedExcessSplit} = false AND ${table.verifiedRelatedExcessMinor} IS NULL AND ${table.verifiedRevenueFingerprint} IS NULL) OR (${table.verifiedMixedExcessSplit} = true AND ${table.verifiedRevenueFingerprint} IS NOT NULL)`,
    ),
  ],
);

export const rentalTaxInputs = pgTable(
  "rental_tax_inputs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull(),
    year: integer("year").notNull(),
    propertyRef: text("property_ref").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    eligibleMinor: bigint("eligible_minor", { mode: "bigint" }).notNull(),
    related: boolean("related").notNull().default(false),
    confirmed: boolean("confirmed").notNull().default(false),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("rental_tax_inputs_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "rental_tax_inputs_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("rental_tax_inputs_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("rental_tax_inputs_ws_scope_year_day_idx").on(
      table.workspaceId,
      table.scopeId,
      table.year,
      table.day,
      table.propertyRef,
      table.id,
    ),
    check(
      "rental_tax_inputs_visibility_check",
      sql`${table.visibility} = 'private'`,
    ),
    check(
      "rental_tax_inputs_year_check",
      sql`${table.year} BETWEEN 2020 AND 2100`,
    ),
    check(
      "rental_tax_inputs_property_ref_check",
      sql`length(btrim(${table.propertyRef})) BETWEEN 1 AND 120 AND ${table.propertyRef} = btrim(${table.propertyRef})`,
    ),
    check(
      "rental_tax_inputs_eligible_minor_check",
      sql`${table.eligibleMinor} > 0`,
    ),
    check(
      "rental_tax_inputs_notes_check",
      sql`${table.notes} IS NULL OR (length(btrim(${table.notes})) BETWEEN 1 AND 500 AND ${table.notes} = btrim(${table.notes}))`,
    ),
    check("rental_tax_inputs_revision_check", sql`${table.revision} >= 1`),
    check(
      "rental_tax_inputs_day_year_check",
      sql`EXTRACT(YEAR FROM ${table.day})::integer = ${table.year}`,
    ),
  ],
);

export const rentalTaxClassifications = pgTable(
  "rental_tax_classifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull(),
    year: integer("year").notNull(),
    propertyRef: text("property_ref").notNull(),
    related: boolean("related").notNull().default(false),
    confirmed: boolean("confirmed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("rental_tax_classifications_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("rental_tax_classifications_ws_scope_owner_year_prop_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.year,
      table.propertyRef,
    ),
    foreignKey({
      name: "rental_tax_classifications_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("rental_tax_classifications_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("rental_tax_classifications_ws_scope_year_prop_idx").on(
      table.workspaceId,
      table.scopeId,
      table.year,
      table.propertyRef,
      table.id,
    ),
    check(
      "rental_tax_classifications_visibility_check",
      sql`${table.visibility} = 'private'`,
    ),
    check(
      "rental_tax_classifications_year_check",
      sql`${table.year} BETWEEN 2020 AND 2100`,
    ),
    check(
      "rental_tax_classifications_property_ref_check",
      sql`length(btrim(${table.propertyRef})) BETWEEN 1 AND 120 AND ${table.propertyRef} = btrim(${table.propertyRef})`,
    ),
    check(
      "rental_tax_classifications_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export const inflationBaskets = pgTable(
  "inflation_baskets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull().default("private"),
    consentGranted: boolean("consent_granted").notNull().default(false),
    consentGrantedAt: timestamp("consent_granted_at", { withTimezone: true }),
    basketVersion: bigint("basket_version", { mode: "bigint" })
      .notNull()
      .default(1n),
    sharedSummaryOptIn: boolean("shared_summary_opt_in")
      .notNull()
      .default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("inflation_baskets_ws_owner_unique").on(
      table.workspaceId,
      table.ownerUserId,
    ),
    unique("inflation_baskets_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("inflation_baskets_ws_scope_owner_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.id,
    ),
    foreignKey({
      name: "inflation_baskets_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("inflation_baskets_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    check(
      "inflation_baskets_visibility_check",
      sql`${table.visibility} = 'private'`,
    ),
    check(
      "inflation_baskets_basket_version_check",
      sql`${table.basketVersion} >= 1`,
    ),
    check("inflation_baskets_revision_check", sql`${table.revision} >= 1`),
    check(
      "inflation_baskets_consent_timestamp_check",
      sql`(${table.consentGranted} = true AND ${table.consentGrantedAt} IS NOT NULL) OR (${table.consentGranted} = false AND ${table.consentGrantedAt} IS NULL)`,
    ),
    check(
      "inflation_baskets_shared_summary_requires_consent_check",
      sql`${table.sharedSummaryOptIn} = false OR ${table.consentGranted} = true`,
    ),
  ],
);

export const basketItems = pgTable(
  "basket_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull().default("private"),
    basketId: uuid("basket_id").notNull(),
    receiptItemScopeId: uuid("receipt_item_scope_id").notNull(),
    receiptItemId: uuid("receipt_item_id").notNull(),
    productKey: text("product_key").notNull(),
    packAtoms: numeric("pack_atoms", { precision: 78, scale: 0 }).notNull(),
    packScale: integer("pack_scale").notNull(),
    unit: text("unit").$type<BasketUnit>().notNull(),
    confirmed: boolean("confirmed").notNull().default(false),
    confirmedReceiptRevision: bigint("confirmed_receipt_revision", {
      mode: "bigint",
    }),
    confirmedLabel: text("confirmed_label"),
    confirmedQuantityMilli: bigint("confirmed_quantity_milli", {
      mode: "bigint",
    }),
    confirmedAmountMinor: bigint("confirmed_amount_minor", { mode: "bigint" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("basket_items_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("basket_items_ws_basket_receipt_item_unique").on(
      table.workspaceId,
      table.basketId,
      table.receiptItemId,
    ),
    foreignKey({
      name: "basket_items_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "basket_items_basket_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.basketId,
      ],
      foreignColumns: [
        inflationBaskets.workspaceId,
        inflationBaskets.scopeId,
        inflationBaskets.ownerUserId,
        inflationBaskets.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "basket_items_receipt_item_fk",
      columns: [
        table.workspaceId,
        table.receiptItemScopeId,
        table.receiptItemId,
      ],
      foreignColumns: [
        receiptItems.workspaceId,
        receiptItems.scopeId,
        receiptItems.id,
      ],
    }).onDelete("restrict"),
    index("basket_items_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("basket_items_basket_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.basketId,
    ),
    index("basket_items_receipt_item_fk_idx").on(
      table.workspaceId,
      table.receiptItemScopeId,
      table.receiptItemId,
    ),
    index("basket_items_ws_basket_product_idx").on(
      table.workspaceId,
      table.basketId,
      table.productKey,
      table.id,
    ),
    check(
      "basket_items_visibility_check",
      sql`${table.visibility} = 'private'`,
    ),
    check(
      "basket_items_product_key_check",
      sql`length(btrim(${table.productKey})) BETWEEN 1 AND 120 AND ${table.productKey} = btrim(${table.productKey})`,
    ),
    check("basket_items_pack_atoms_check", sql`${table.packAtoms} > 0`),
    check(
      "basket_items_pack_scale_check",
      sql`${table.packScale} BETWEEN 0 AND 12`,
    ),
    check(
      "basket_items_unit_check",
      sql`${table.unit} IN ('g', 'kg', 'ml', 'l', 'piece')`,
    ),
    check(
      "basket_items_confirmed_receipt_revision_check",
      sql`${table.confirmedReceiptRevision} IS NULL OR ${table.confirmedReceiptRevision} >= 1`,
    ),
    check(
      "basket_items_confirmed_quantity_milli_check",
      sql`${table.confirmedQuantityMilli} IS NULL OR ${table.confirmedQuantityMilli} > 0`,
    ),
    check(
      "basket_items_confirmed_amount_minor_check",
      sql`${table.confirmedAmountMinor} IS NULL OR ${table.confirmedAmountMinor} > 0`,
    ),
    check("basket_items_revision_check", sql`${table.revision} >= 1`),
  ],
);

// =============================================================================
// M3v2-36 (053_portfolio_plans.sql): Portfolio Plans, Plan Portfolios, Plan Targets
// =============================================================================

export const portfolioPlans = pgTable(
  "portfolio_plans",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    name: text("name").notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    objective: text("objective").$type<"squared" | "proportional">().notNull(),
    axis: text("axis")
      .$type<"asset_class" | "instrument" | "currency" | "region">()
      .notNull(),
    version: bigint("version", { mode: "bigint" }).notNull().default(1n),
    assumptions: jsonb("assumptions")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("portfolio_plans_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("portfolio_plans_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    unique("portfolio_plans_ws_scope_owner_vis_id_axis_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
      table.axis,
    ),
    foreignKey({
      name: "portfolio_plans_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    index("portfolio_plans_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    check(
      "portfolio_plans_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "portfolio_plans_name_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 120 AND ${table.name} = btrim(${table.name})`,
    ),
    check(
      "portfolio_plans_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "portfolio_plans_objective_check",
      sql`${table.objective} IN ('squared', 'proportional')`,
    ),
    check(
      "portfolio_plans_axis_check",
      sql`${table.axis} IN ('asset_class', 'instrument', 'currency', 'region')`,
    ),
    check("portfolio_plans_version_check", sql`${table.version} >= 1`),
    check(
      "portfolio_plans_assumptions_check",
      sql`jsonb_typeof(${table.assumptions}) = 'object'`,
    ),
    check("portfolio_plans_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const planPortfolios = pgTable(
  "plan_portfolios",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    planId: uuid("plan_id").notNull(),
    portfolioId: uuid("portfolio_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("plan_portfolios_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("plan_portfolios_ws_plan_portfolio_unique").on(
      table.workspaceId,
      table.planId,
      table.portfolioId,
    ),
    foreignKey({
      name: "plan_portfolios_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "plan_portfolios_plan_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.planId,
      ],
      foreignColumns: [
        portfolioPlans.workspaceId,
        portfolioPlans.scopeId,
        portfolioPlans.ownerUserId,
        portfolioPlans.visibility,
        portfolioPlans.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "plan_portfolios_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    index("plan_portfolios_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("plan_portfolios_plan_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.planId,
    ),
    index("plan_portfolios_portfolio_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.portfolioId,
    ),
    check(
      "plan_portfolios_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check("plan_portfolios_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const planTargets = pgTable(
  "plan_targets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    planId: uuid("plan_id").notNull(),
    axis: text("axis")
      .$type<"asset_class" | "instrument" | "currency" | "region">()
      .notNull(),
    targetKey: text("target_key").notNull(),
    label: text("label").notNull(),
    portfolioId: uuid("portfolio_id"),
    instrumentId: uuid("instrument_id").references(() => instruments.id, {
      onDelete: "restrict",
    }),
    targetBps: bigint("target_bps", { mode: "bigint" }).notNull(),
    lotCostMinor: bigint("lot_cost_minor", { mode: "bigint" })
      .notNull()
      .default(1n),
    feeMinor: bigint("fee_minor", { mode: "bigint" }).notNull().default(0n),
    feeBps: bigint("fee_bps", { mode: "bigint" }).notNull().default(0n),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("plan_targets_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("plan_targets_ws_plan_target_key_unique").on(
      table.workspaceId,
      table.planId,
      table.targetKey,
    ),
    foreignKey({
      name: "plan_targets_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "plan_targets_plan_axis_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.planId,
        table.axis,
      ],
      foreignColumns: [
        portfolioPlans.workspaceId,
        portfolioPlans.scopeId,
        portfolioPlans.ownerUserId,
        portfolioPlans.visibility,
        portfolioPlans.id,
        portfolioPlans.axis,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "plan_targets_portfolio_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      ],
      foreignColumns: [
        portfolios.workspaceId,
        portfolios.scopeId,
        portfolios.ownerUserId,
        portfolios.visibility,
        portfolios.id,
      ],
    }).onDelete("restrict"),
    index("plan_targets_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("plan_targets_plan_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.planId,
      table.axis,
    ),
    index("plan_targets_portfolio_fk_idx")
      .on(
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
        table.portfolioId,
      )
      .where(sql`${table.portfolioId} IS NOT NULL`),
    index("plan_targets_instrument_fk_idx")
      .on(table.instrumentId)
      .where(sql`${table.instrumentId} IS NOT NULL`),
    check(
      "plan_targets_visibility_check",
      sql`${table.visibility} IN ('private', 'shared')`,
    ),
    check(
      "plan_targets_axis_check",
      sql`${table.axis} IN ('asset_class', 'instrument', 'currency', 'region')`,
    ),
    check(
      "plan_targets_target_key_check",
      sql`length(btrim(${table.targetKey})) BETWEEN 1 AND 120 AND ${table.targetKey} = btrim(${table.targetKey})`,
    ),
    check(
      "plan_targets_label_check",
      sql`length(btrim(${table.label})) BETWEEN 1 AND 160 AND ${table.label} = btrim(${table.label})`,
    ),
    check(
      "plan_targets_target_bps_check",
      sql`${table.targetBps} >= 0 AND ${table.targetBps} <= 10000`,
    ),
    check(
      "plan_targets_lot_cost_minor_check",
      sql`${table.lotCostMinor} >= 1`,
    ),
    check("plan_targets_fee_minor_check", sql`${table.feeMinor} >= 0`),
    check(
      "plan_targets_fee_bps_check",
      sql`${table.feeBps} >= 0 AND ${table.feeBps} < 10000`,
    ),
    check("plan_targets_revision_check", sql`${table.revision} >= 1`),
  ],
);

// =============================================================================
// M3v2-40 (054_broker_connections.sql): Strictly Private Broker Connections
// =============================================================================

export const brokerConnections = pgTable(
  "broker_connections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull().default("private"),
    provider: text("provider").notNull(),
    status: text("status")
      .$type<"pending" | "active" | "paused_drift" | "revoked" | "error">()
      .notNull()
      .default("pending"),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    proofVersion: bigint("proof_version", { mode: "bigint" })
      .notNull()
      .default(1n),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("broker_connections_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("broker_connections_ws_scope_owner_vis_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
      table.id,
    ),
    foreignKey({
      name: "broker_connections_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
  ],
);

export const brokerCredentials = pgTable(
  "broker_credentials",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull().default("private"),
    connectionId: uuid("connection_id").notNull(),
    keyId: text("key_id").notNull(),
    dekVersion: integer("dek_version").notNull(),
    nonce: bytea("nonce").notNull(),
    tag: bytea("tag").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("broker_credentials_ws_connection_unique").on(
      table.workspaceId,
      table.connectionId,
    ),
  ],
);

export const brokerAccounts = pgTable(
  "broker_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull().default("private"),
    connectionId: uuid("connection_id").notNull(),
    remoteRef: text("remote_ref").notNull(),
    portfolioId: uuid("portfolio_id"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("broker_accounts_ws_conn_remote_ref_unique").on(
      table.workspaceId,
      table.connectionId,
      table.remoteRef,
    ),
  ],
);

// =============================================================================
// M3v2-41 (055_broker_events.sql): Broker Events, Checkpoints, Coverage, Observations
// =============================================================================

export const brokerEvents = pgTable("broker_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "restrict" }),
  scopeId: uuid("scope_id").notNull(),
  ownerUserId: uuid("owner_user_id").notNull(),
  visibility: text("visibility").$type<"private">().notNull().default("private"),
  brokerAccountId: uuid("broker_account_id").notNull(),
  externalId: text("external_id").notNull(),
  version: integer("version").notNull().default(1),
  kind: text("kind").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  tradeId: uuid("trade_id"),
  dividendId: uuid("dividend_id"),
  feeAsset: text("fee_asset"),
  feeAtoms: numeric("fee_atoms", { precision: 78, scale: 0 }),
  feeScale: smallint("fee_scale"),
  sourceDigest: text("source_digest").notNull(),
  state: text("state").notNull().default("applied"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
});

export const brokerCheckpoints = pgTable("broker_checkpoints", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "restrict" }),
  scopeId: uuid("scope_id").notNull(),
  ownerUserId: uuid("owner_user_id").notNull(),
  visibility: text("visibility").$type<"private">().notNull().default("private"),
  brokerAccountId: uuid("broker_account_id").notNull(),
  stream: text("stream").notNull(),
  cursor: text("cursor"),
  watermark: date("watermark"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
});

export const brokerCoverage = pgTable("broker_coverage", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "restrict" }),
  scopeId: uuid("scope_id").notNull(),
  ownerUserId: uuid("owner_user_id").notNull(),
  visibility: text("visibility").$type<"private">().notNull().default("private"),
  brokerAccountId: uuid("broker_account_id").notNull(),
  eventKind: text("event_kind").notNull(),
  fromDay: date("from_day").notNull(),
  toDay: date("to_day").notNull(),
  state: text("state").notNull().default("covered"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
});

export const brokerObservations = pgTable("broker_observations", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "restrict" }),
  scopeId: uuid("scope_id").notNull(),
  ownerUserId: uuid("owner_user_id").notNull(),
  visibility: text("visibility").$type<"private">().notNull().default("private"),
  brokerAccountId: uuid("broker_account_id").notNull(),
  asOf: timestamp("as_of", { withTimezone: true }).notNull(),
  instrumentId: uuid("instrument_id").references(() => instruments.id, {
    onDelete: "restrict",
  }),
  atoms: numeric("atoms", { precision: 78, scale: 0 }),
  scale: smallint("scale"),
  cashMinor: bigint("cash_minor", { mode: "bigint" }),
  currency: text("currency"),
  state: text("state").notNull().default("matched"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
});

// =============================================================================
// M3v2-50 (056_emergency_vault.sql): Emergency Vault & Sensitive Export Grants
// =============================================================================

export const emergencyItems = pgTable(
  "emergency_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    section: text("section").$type<EmergencySection>().notNull(),
    keyId: uuid("key_id").notNull(),
    dekVersion: integer("dek_version").notNull(),
    nonce: bytea("nonce").notNull(),
    tag: bytea("tag").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    reviewOn: date("review_on", { mode: "string" }),
    wealthRevisionWatermark: bigint("wealth_revision_watermark", {
      mode: "bigint",
    })
      .notNull()
      .default(0n),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("emergency_items_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "emergency_items_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "emergency_items_key_fk",
      columns: [table.workspaceId, table.scopeId, table.keyId],
      foreignColumns: [keyVersions.workspaceId, keyVersions.scopeId, keyVersions.id],
    }).onDelete("restrict"),
  ],
);

export const sensitiveExportGrants = pgTable(
  "sensitive_export_grants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<"private">().notNull().default("private"),
    sessionDigest: text("session_digest").notNull(),
    requestDigest: text("request_digest").notNull(),
    nonce: text("nonce").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("sensitive_export_grants_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("sensitive_export_grants_nonce_unique").on(table.nonce),
    foreignKey({
      name: "sensitive_export_grants_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
  ],
);

// =============================================================================
// M3v2-53 (057_allowances.sql): Guardian-Managed Family Allowances & Jars
// =============================================================================

export const allowancePrograms = pgTable(
  "allowance_programs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    alias: text("alias").notNull(),
    currency: text("currency").notNull(),
    guardianId: uuid("guardian_id").notNull(),
    cadence: text("cadence")
      .$type<"none" | "weekly" | "biweekly" | "monthly">()
      .notNull()
      .default("monthly"),
    defaultGrantMinor: bigint("default_grant_minor", { mode: "bigint" }),
    nextOn: date("next_on", { mode: "string" }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("allowance_programs_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "allowance_programs_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
  ],
);

export const allowanceGuardians = pgTable(
  "allowance_guardians",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    programId: uuid("program_id").notNull(),
    guardianUserId: uuid("guardian_user_id").notNull(),
    assignedByUserId: uuid("assigned_by_user_id").notNull(),
    status: text("status")
      .$type<"active" | "revoked">()
      .notNull()
      .default("active"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("allowance_guardians_ws_program_user_unique").on(
      table.workspaceId,
      table.programId,
      table.guardianUserId,
    ),
    unique("allowance_guardians_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "allowance_guardians_program_fk",
      columns: [table.workspaceId, table.scopeId, table.programId],
      foreignColumns: [
        allowancePrograms.workspaceId,
        allowancePrograms.scopeId,
        allowancePrograms.id,
      ],
    }).onDelete("restrict"),
  ],
);

export const allowanceJars = pgTable(
  "allowance_jars",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    programId: uuid("program_id").notNull(),
    name: text("name").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    goalMinor: bigint("goal_minor", { mode: "bigint" }),
    bps: bigint("bps", { mode: "bigint" }).notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("allowance_jars_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("allowance_jars_ws_scope_program_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.programId,
      table.id,
    ),
    foreignKey({
      name: "allowance_jars_program_fk",
      columns: [table.workspaceId, table.scopeId, table.programId],
      foreignColumns: [
        allowancePrograms.workspaceId,
        allowancePrograms.scopeId,
        allowancePrograms.id,
      ],
    }).onDelete("restrict"),
  ],
);

export const allowanceEntries = pgTable(
  "allowance_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    programId: uuid("program_id").notNull(),
    jarId: uuid("jar_id").notNull(),
    entryKind: text("entry_kind")
      .$type<"grant" | "expense" | "cash_payout" | "adjustment">()
      .notNull(),
    occurrence: text("occurrence"),
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    minor: bigint("minor", { mode: "bigint" }).notNull(),
    title: text("title").notNull(),
    state: text("state")
      .$type<"draft" | "approved" | "reconciled" | "rejected" | "voided">()
      .notNull()
      .default("approved"),
    transactionId: uuid("transaction_id"),
    splitId: uuid("split_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("allowance_entries_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    foreignKey({
      name: "allowance_entries_jar_fk",
      columns: [table.workspaceId, table.scopeId, table.programId, table.jarId],
      foreignColumns: [
        allowanceJars.workspaceId,
        allowanceJars.scopeId,
        allowanceJars.programId,
        allowanceJars.id,
      ],
    }).onDelete("restrict"),
  ],
);

export const schema = {
  schemaMigrations,
  workspaces,
  memberships,
  workspaceInvites,
  scopes,
  keyVersions,
  idempotencyKeys,
  accounts,
  categories,
  paymentMethods,
  transactions,
  splits,
  transferPairs,
  tags,
  transactionTags,
  rules,
  importBatches,
  importRows,
  mappingTemplates,
  fxSnapshots,
  marketQuotes,
  marketGaps,
  marketLeases,
  macroSeries,
  byokMarketQuotes,
  byokMarketGaps,
  budgets,
  budgetCategories,
  budgetAlerts,
  sharedSettlements,
  settlementSourceLinks,
  settlementCleanupQueue,
  jobOutbox,
  jobEffects,
  jobSchedules,
  bankAuthStates,
  bankConnections,
  bankAccountLinks,
  bankProviderCredentials,
  marketProviderCredentials,
  subscriptions,
  subscriptionAlerts,
  scheduledFlows,
  goals,
  allocations,
  documents,
  documentTransactionLinks,
  receiptItems,
  documentWarrantyAlerts,
  aiSettings,
  aiDrafts,
  aiProposals,
  instruments,
  portfolios,
  trades,
  contributionLimits,
  contributions,
  lotRuns,
  lots,
  lotMatches,
  dividends,
  cryptoAddresses,
  cryptoBalanceObservations,
  cryptoManualPositions,
  cryptoReconciliations,
  metalLots,
  properties,
  appraisals,
  loans,
  installments,
  valuationRuns,
  wealthDays,
  issueTerms,
  bondPositions,
  rulePackEntries,
  categoryOrigins,
  importEffects,
  bookingConfirmations,
  importReversals,
  reversalEffects,
  statementCoverage,
  flowOccurrences,
  okiAccounts,
  okiClassifications,
  okiCashEvents,
  okiDayComponents,
  okiDays,
  okiStatements,
  inboxAliases,
  inboxEvents,
  inboxBookings,
  bookingReviewDismissals,
  projects,
  projectLimits,
  projectParts,
  projectDocuments,
  localParties,
  personalLoans,
  personalSettlements,
  claimValuations,
  contracts,
  contractPayments,
  contractReminders,
  assetCostParts,
  vehicleEnergy,
  propertyProfiles,
  propertyUsage,
  propertyOwnership,
  rentDues,
  rentReceipts,
  rentalDeposits,
  rentalTaxProfiles,
  rentalTaxInputs,
  rentalTaxClassifications,
  inflationBaskets,
  basketItems,
  portfolioPlans,
  planPortfolios,
  planTargets,
  brokerConnections,
  brokerCredentials,
  brokerAccounts,
  brokerEvents,
  brokerCheckpoints,
  brokerCoverage,
  brokerObservations,
  emergencyItems,
  sensitiveExportGrants,
  allowancePrograms,
  allowanceGuardians,
  allowanceJars,
  allowanceEntries,
};

export type Schema = typeof schema;
export type SchemaMigrationRow = typeof schemaMigrations.$inferSelect;
export type WorkspaceRow = typeof workspaces.$inferSelect;
export type NewWorkspaceRow = typeof workspaces.$inferInsert;
export type MembershipRow = typeof memberships.$inferSelect;
export type NewMembershipRow = typeof memberships.$inferInsert;
export type WorkspaceInviteRow = typeof workspaceInvites.$inferSelect;
export type NewWorkspaceInviteRow = typeof workspaceInvites.$inferInsert;
export type ScopeRow = typeof scopes.$inferSelect;
export type NewScopeRow = typeof scopes.$inferInsert;
export type KeyVersionRow = typeof keyVersions.$inferSelect;
export type NewKeyVersionRow = typeof keyVersions.$inferInsert;
export type IdempotencyKeyRow = typeof idempotencyKeys.$inferSelect;
export type NewIdempotencyKeyRow = typeof idempotencyKeys.$inferInsert;
export type AccountRow = typeof accounts.$inferSelect;
export type NewAccountRow = typeof accounts.$inferInsert;
export type CategoryRow = typeof categories.$inferSelect;
export type NewCategoryRow = typeof categories.$inferInsert;
export type TransactionRow = typeof transactions.$inferSelect;
export type NewTransactionRow = typeof transactions.$inferInsert;
export type SplitRow = typeof splits.$inferSelect;
export type NewSplitRow = typeof splits.$inferInsert;
export type TransferPairRow = typeof transferPairs.$inferSelect;
export type NewTransferPairRow = typeof transferPairs.$inferInsert;
export type TagRow = typeof tags.$inferSelect;
export type NewTagRow = typeof tags.$inferInsert;
export type TransactionTagRow = typeof transactionTags.$inferSelect;
export type NewTransactionTagRow = typeof transactionTags.$inferInsert;
export type RuleRow = typeof rules.$inferSelect;
export type NewRuleRow = typeof rules.$inferInsert;
export type ImportBatchRow = typeof importBatches.$inferSelect;
export type NewImportBatchRow = typeof importBatches.$inferInsert;
export type ImportRowRecord = typeof importRows.$inferSelect;
export type NewImportRowRecord = typeof importRows.$inferInsert;
export type MappingTemplateRow = typeof mappingTemplates.$inferSelect;
export type NewMappingTemplateRow = typeof mappingTemplates.$inferInsert;
export type FxSnapshotRow = typeof fxSnapshots.$inferSelect;
export type NewFxSnapshotRow = typeof fxSnapshots.$inferInsert;
export type MarketQuoteRow = typeof marketQuotes.$inferSelect;
export type NewMarketQuoteRow = typeof marketQuotes.$inferInsert;
export type MarketGapRow = typeof marketGaps.$inferSelect;
export type NewMarketGapRow = typeof marketGaps.$inferInsert;
export type BudgetRow = typeof budgets.$inferSelect;
export type NewBudgetRow = typeof budgets.$inferInsert;
export type BudgetCategoryRow = typeof budgetCategories.$inferSelect;
export type NewBudgetCategoryRow = typeof budgetCategories.$inferInsert;
export type BudgetAlertRow = typeof budgetAlerts.$inferSelect;
export type NewBudgetAlertRow = typeof budgetAlerts.$inferInsert;
export type SharedSettlementRow = typeof sharedSettlements.$inferSelect;
export type NewSharedSettlementRow = typeof sharedSettlements.$inferInsert;
export type SettlementSourceLinkRow = typeof settlementSourceLinks.$inferSelect;
export type NewSettlementSourceLinkRow =
  typeof settlementSourceLinks.$inferInsert;
export type SettlementCleanupQueueRow =
  typeof settlementCleanupQueue.$inferSelect;
export type NewSettlementCleanupQueueRow =
  typeof settlementCleanupQueue.$inferInsert;
export type JobOutboxRow = typeof jobOutbox.$inferSelect;
export type NewJobOutboxRow = typeof jobOutbox.$inferInsert;
export type JobEffectRow = typeof jobEffects.$inferSelect;
export type NewJobEffectRow = typeof jobEffects.$inferInsert;
export type JobScheduleRow = typeof jobSchedules.$inferSelect;
export type NewJobScheduleRow = typeof jobSchedules.$inferInsert;
export type BankAuthStateRow = typeof bankAuthStates.$inferSelect;
export type NewBankAuthStateRow = typeof bankAuthStates.$inferInsert;
export type BankConnectionRow = typeof bankConnections.$inferSelect;
export type NewBankConnectionRow = typeof bankConnections.$inferInsert;
export type BankAccountLinkRow = typeof bankAccountLinks.$inferSelect;
export type NewBankAccountLinkRow = typeof bankAccountLinks.$inferInsert;
export type BankProviderCredentialsRow =
  typeof bankProviderCredentials.$inferSelect;
export type NewBankProviderCredentialsRow =
  typeof bankProviderCredentials.$inferInsert;
export type MarketProviderCredentialsRow =
  typeof marketProviderCredentials.$inferSelect;
export type NewMarketProviderCredentialsRow =
  typeof marketProviderCredentials.$inferInsert;
export type PaymentMethodRow = typeof paymentMethods.$inferSelect;
export type NewPaymentMethodRow = typeof paymentMethods.$inferInsert;
export type SubscriptionRow = typeof subscriptions.$inferSelect;
export type NewSubscriptionRow = typeof subscriptions.$inferInsert;
export type SubscriptionAlertRow = typeof subscriptionAlerts.$inferSelect;
export type NewSubscriptionAlertRow = typeof subscriptionAlerts.$inferInsert;
export type ScheduledFlowRow = typeof scheduledFlows.$inferSelect;
export type NewScheduledFlowRow = typeof scheduledFlows.$inferInsert;
export type GoalRow = typeof goals.$inferSelect;
export type NewGoalRow = typeof goals.$inferInsert;
export type AllocationRow = typeof allocations.$inferSelect;
export type NewAllocationRow = typeof allocations.$inferInsert;
export type DocumentRow = typeof documents.$inferSelect;
export type NewDocumentRow = typeof documents.$inferInsert;
export type DocumentTransactionLinkRow =
  typeof documentTransactionLinks.$inferSelect;
export type NewDocumentTransactionLinkRow =
  typeof documentTransactionLinks.$inferInsert;
export type ReceiptItemRow = typeof receiptItems.$inferSelect;
export type NewReceiptItemRow = typeof receiptItems.$inferInsert;
export type DocumentWarrantyAlertRow =
  typeof documentWarrantyAlerts.$inferSelect;
export type NewDocumentWarrantyAlertRow =
  typeof documentWarrantyAlerts.$inferInsert;
export type AiSettingsRow = typeof aiSettings.$inferSelect;
export type NewAiSettingsRow = typeof aiSettings.$inferInsert;
export type AiDraftRow = typeof aiDrafts.$inferSelect;
export type NewAiDraftRow = typeof aiDrafts.$inferInsert;
export type AiProposalRow = typeof aiProposals.$inferSelect;
export type NewAiProposalRow = typeof aiProposals.$inferInsert;
export type InstrumentRow = typeof instruments.$inferSelect;
export type NewInstrumentRow = typeof instruments.$inferInsert;
export type PortfolioRow = typeof portfolios.$inferSelect;
export type NewPortfolioRow = typeof portfolios.$inferInsert;
export type TradeRow = typeof trades.$inferSelect;
export type NewTradeRow = typeof trades.$inferInsert;
export type ContributionLimitRow = typeof contributionLimits.$inferSelect;
export type NewContributionLimitRow = typeof contributionLimits.$inferInsert;
export type ContributionRow = typeof contributions.$inferSelect;
export type NewContributionRow = typeof contributions.$inferInsert;
export type LotRunRow = typeof lotRuns.$inferSelect;
export type NewLotRunRow = typeof lotRuns.$inferInsert;
export type LotRow = typeof lots.$inferSelect;
export type NewLotRow = typeof lots.$inferInsert;
export type LotMatchRow = typeof lotMatches.$inferSelect;
export type NewLotMatchRow = typeof lotMatches.$inferInsert;
export type DividendRow = typeof dividends.$inferSelect;
export type NewDividendRow = typeof dividends.$inferInsert;
export type MarketLeaseRow = typeof marketLeases.$inferSelect;
export type NewMarketLeaseRow = typeof marketLeases.$inferInsert;
export type MacroSeriesRow = typeof macroSeries.$inferSelect;
export type NewMacroSeriesRow = typeof macroSeries.$inferInsert;
export type ByokMarketQuoteRow = typeof byokMarketQuotes.$inferSelect;
export type NewByokMarketQuoteRow = typeof byokMarketQuotes.$inferInsert;
export type ByokMarketGapRow = typeof byokMarketGaps.$inferSelect;
export type NewByokMarketGapRow = typeof byokMarketGaps.$inferInsert;
export type CryptoAddressRow = typeof cryptoAddresses.$inferSelect;
export type NewCryptoAddressRow = typeof cryptoAddresses.$inferInsert;
export type CryptoBalanceObservationRow =
  typeof cryptoBalanceObservations.$inferSelect;
export type NewCryptoBalanceObservationRow =
  typeof cryptoBalanceObservations.$inferInsert;
export type CryptoManualPositionRow = typeof cryptoManualPositions.$inferSelect;
export type NewCryptoManualPositionRow =
  typeof cryptoManualPositions.$inferInsert;
export type CryptoReconciliationRow =
  typeof cryptoReconciliations.$inferSelect;
export type NewCryptoReconciliationRow =
  typeof cryptoReconciliations.$inferInsert;
export type MetalLotRow = typeof metalLots.$inferSelect;
export type NewMetalLotRow = typeof metalLots.$inferInsert;
export type PropertyRow = typeof properties.$inferSelect;
export type NewPropertyRow = typeof properties.$inferInsert;
export type AppraisalRow = typeof appraisals.$inferSelect;
export type NewAppraisalRow = typeof appraisals.$inferInsert;
export type LoanRow = typeof loans.$inferSelect;
export type NewLoanRow = typeof loans.$inferInsert;
export type InstallmentRow = typeof installments.$inferSelect;
export type NewInstallmentRow = typeof installments.$inferInsert;
export type ValuationRunRow = typeof valuationRuns.$inferSelect;
export type NewValuationRunRow = typeof valuationRuns.$inferInsert;
export type WealthDayRow = typeof wealthDays.$inferSelect;
export type NewWealthDayRow = typeof wealthDays.$inferInsert;
export type IssueTermsRow = typeof issueTerms.$inferSelect;
export type NewIssueTermsRow = typeof issueTerms.$inferInsert;
export type BondPositionRow = typeof bondPositions.$inferSelect;
export type NewBondPositionRow = typeof bondPositions.$inferInsert;
export type RulePackEntryRow = typeof rulePackEntries.$inferSelect;
export type NewRulePackEntryRow = typeof rulePackEntries.$inferInsert;
export type CategoryOriginRow = typeof categoryOrigins.$inferSelect;
export type NewCategoryOriginRow = typeof categoryOrigins.$inferInsert;
export type ImportEffectRow = typeof importEffects.$inferSelect;
export type NewImportEffectRow = typeof importEffects.$inferInsert;
export type BookingConfirmationRow = typeof bookingConfirmations.$inferSelect;
export type NewBookingConfirmationRow =
  typeof bookingConfirmations.$inferInsert;
export type ImportReversalRow = typeof importReversals.$inferSelect;
export type NewImportReversalRow = typeof importReversals.$inferInsert;
export type ReversalEffectRow = typeof reversalEffects.$inferSelect;
export type NewReversalEffectRow = typeof reversalEffects.$inferInsert;
export type StatementCoverageRow = typeof statementCoverage.$inferSelect;
export type NewStatementCoverageRow = typeof statementCoverage.$inferInsert;
export type FlowOccurrenceRow = typeof flowOccurrences.$inferSelect;
export type NewFlowOccurrenceRow = typeof flowOccurrences.$inferInsert;
export type OkiAccountRow = typeof okiAccounts.$inferSelect;
export type NewOkiAccountRow = typeof okiAccounts.$inferInsert;
export type OkiClassificationRow = typeof okiClassifications.$inferSelect;
export type NewOkiClassificationRow = typeof okiClassifications.$inferInsert;
export type OkiCashEventRow = typeof okiCashEvents.$inferSelect;
export type NewOkiCashEventRow = typeof okiCashEvents.$inferInsert;
export type OkiDayComponentRow = typeof okiDayComponents.$inferSelect;
export type NewOkiDayComponentRow = typeof okiDayComponents.$inferInsert;
export type OkiDayRow = typeof okiDays.$inferSelect;
export type NewOkiDayRow = typeof okiDays.$inferInsert;
export type OkiStatementRow = typeof okiStatements.$inferSelect;
export type NewOkiStatementRow = typeof okiStatements.$inferInsert;
export type InboxAliasRow = typeof inboxAliases.$inferSelect;
export type NewInboxAliasRow = typeof inboxAliases.$inferInsert;
export type InboxEventRow = typeof inboxEvents.$inferSelect;
export type NewInboxEventRow = typeof inboxEvents.$inferInsert;
export type InboxBookingRow = typeof inboxBookings.$inferSelect;
export type NewInboxBookingRow = typeof inboxBookings.$inferInsert;
export type BookingReviewDismissalRow =
  typeof bookingReviewDismissals.$inferSelect;
export type NewBookingReviewDismissalRow =
  typeof bookingReviewDismissals.$inferInsert;
export type ProjectRow = typeof projects.$inferSelect;
export type NewProjectRow = typeof projects.$inferInsert;
export type ProjectLimitRow = typeof projectLimits.$inferSelect;
export type NewProjectLimitRow = typeof projectLimits.$inferInsert;
export type ProjectPartRow = typeof projectParts.$inferSelect;
export type NewProjectPartRow = typeof projectParts.$inferInsert;
export type ProjectDocumentRow = typeof projectDocuments.$inferSelect;
export type NewProjectDocumentRow = typeof projectDocuments.$inferInsert;
export type LocalPartyRow = typeof localParties.$inferSelect;
export type NewLocalPartyRow = typeof localParties.$inferInsert;
export type PersonalLoanRow = typeof personalLoans.$inferSelect;
export type NewPersonalLoanRow = typeof personalLoans.$inferInsert;
export type PersonalSettlementRow = typeof personalSettlements.$inferSelect;
export type NewPersonalSettlementRow = typeof personalSettlements.$inferInsert;
export type ClaimValuationRow = typeof claimValuations.$inferSelect;
export type NewClaimValuationRow = typeof claimValuations.$inferInsert;
export type ContractRow = typeof contracts.$inferSelect;
export type NewContractRow = typeof contracts.$inferInsert;
export type ContractPaymentRow = typeof contractPayments.$inferSelect;
export type NewContractPaymentRow = typeof contractPayments.$inferInsert;
export type ContractReminderRow = typeof contractReminders.$inferSelect;
export type NewContractReminderRow = typeof contractReminders.$inferInsert;
export type AssetCostPartRow = typeof assetCostParts.$inferSelect;
export type NewAssetCostPartRow = typeof assetCostParts.$inferInsert;
export type VehicleEnergyRow = typeof vehicleEnergy.$inferSelect;
export type NewVehicleEnergyRow = typeof vehicleEnergy.$inferInsert;
export type PropertyProfileRow = typeof propertyProfiles.$inferSelect;
export type NewPropertyProfileRow = typeof propertyProfiles.$inferInsert;
export type PropertyUsageRow = typeof propertyUsage.$inferSelect;
export type NewPropertyUsageRow = typeof propertyUsage.$inferInsert;
export type PropertyOwnershipRow = typeof propertyOwnership.$inferSelect;
export type NewPropertyOwnershipRow = typeof propertyOwnership.$inferInsert;
export type RentDueRow = typeof rentDues.$inferSelect;
export type NewRentDueRow = typeof rentDues.$inferInsert;
export type RentReceiptRow = typeof rentReceipts.$inferSelect;
export type NewRentReceiptRow = typeof rentReceipts.$inferInsert;
export type RentalDepositRow = typeof rentalDeposits.$inferSelect;
export type NewRentalDepositRow = typeof rentalDeposits.$inferInsert;
export type RentalTaxProfileRow = typeof rentalTaxProfiles.$inferSelect;
export type NewRentalTaxProfileRow = typeof rentalTaxProfiles.$inferInsert;
export type RentalTaxInputRow = typeof rentalTaxInputs.$inferSelect;
export type NewRentalTaxInputRow = typeof rentalTaxInputs.$inferInsert;
export type RentalTaxClassificationRow =
  typeof rentalTaxClassifications.$inferSelect;
export type NewRentalTaxClassificationRow =
  typeof rentalTaxClassifications.$inferInsert;
export type InflationBasketRow = typeof inflationBaskets.$inferSelect;
export type NewInflationBasketRow = typeof inflationBaskets.$inferInsert;
export type BasketItemRow = typeof basketItems.$inferSelect;
export type NewBasketItemRow = typeof basketItems.$inferInsert;
export type PortfolioPlanRow = typeof portfolioPlans.$inferSelect;
export type NewPortfolioPlanRow = typeof portfolioPlans.$inferInsert;
export type PlanPortfolioRow = typeof planPortfolios.$inferSelect;
export type NewPlanPortfolioRow = typeof planPortfolios.$inferInsert;
export type PlanTargetRow = typeof planTargets.$inferSelect;
export type NewPlanTargetRow = typeof planTargets.$inferInsert;
export type BrokerConnectionRow = typeof brokerConnections.$inferSelect;
export type NewBrokerConnectionRow = typeof brokerConnections.$inferInsert;
export type BrokerCredentialRow = typeof brokerCredentials.$inferSelect;
export type NewBrokerCredentialRow = typeof brokerCredentials.$inferInsert;
export type BrokerAccountRow = typeof brokerAccounts.$inferSelect;
export type NewBrokerAccountRow = typeof brokerAccounts.$inferInsert;
export type BrokerEventRow = typeof brokerEvents.$inferSelect;
export type NewBrokerEventRow = typeof brokerEvents.$inferInsert;
export const businessProfiles = pgTable(
  "business_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    periodStart: date("period_start", { mode: "string" }).notNull(),
    periodEnd: date("period_end", { mode: "string" }).notNull(),
    mode: text("mode").$type<"manual" | "calculated">().notNull().default("manual"),
    form: text("form"),
    vatStatus: text("vat_status").$type<"exempt" | "monthly" | "quarterly" | "unknown">(),
    parameters: jsonb("parameters")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    version: text("version").notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("business_profiles_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("business_profiles_ws_scope_period_unique").on(
      table.workspaceId,
      table.scopeId,
      table.periodStart,
      table.periodEnd,
    ),
    foreignKey({
      name: "business_profiles_scope_fk",
      columns: [table.workspaceId, table.scopeId, table.ownerUserId, table.visibility],
      foreignColumns: [scopes.workspaceId, scopes.id, scopes.ownerUserId, scopes.visibility],
    }).onDelete("restrict"),
    check("business_profiles_period_order_check", sql`${table.periodStart} < ${table.periodEnd}`),
    check("business_profiles_mode_check", sql`${table.mode} IN ('manual', 'calculated')`),
    check("business_profiles_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const businessReserves = pgTable(
  "business_reserves",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    profileId: uuid("profile_id").notNull(),
    kind: text("kind").$type<ReserveKind>().notNull(),
    dueOn: date("due_on", { mode: "string" }).notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").$type<Currency>().notNull(),
    source: text("source").$type<"manual" | "calculated">().notNull().default("manual"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("business_reserves_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("business_reserves_profile_kind_due_unique").on(
      table.workspaceId,
      table.scopeId,
      table.profileId,
      table.kind,
      table.dueOn,
    ),
    foreignKey({
      name: "business_reserves_scope_fk",
      columns: [table.workspaceId, table.scopeId, table.ownerUserId, table.visibility],
      foreignColumns: [scopes.workspaceId, scopes.id, scopes.ownerUserId, scopes.visibility],
    }).onDelete("restrict"),
    foreignKey({
      name: "business_reserves_profile_fk",
      columns: [table.workspaceId, table.scopeId, table.profileId],
      foreignColumns: [businessProfiles.workspaceId, businessProfiles.scopeId, businessProfiles.id],
    }).onDelete("restrict"),
    check("business_reserves_kind_check", sql`${table.kind} IN ('zus', 'pit', 'vat')`),
    check("business_reserves_amount_non_negative_check", sql`${table.amountMinor} >= 0`),
    check("business_reserves_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const reservePayments = pgTable(
  "reserve_payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    reserveId: uuid("reserve_id").notNull(),
    transactionId: uuid("transaction_id").notNull(),
    allocatedMinor: bigint("allocated_minor", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("reserve_payments_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("reserve_payments_reserve_tx_unique").on(
      table.workspaceId,
      table.scopeId,
      table.reserveId,
      table.transactionId,
    ),
    foreignKey({
      name: "reserve_payments_scope_fk",
      columns: [table.workspaceId, table.scopeId, table.ownerUserId, table.visibility],
      foreignColumns: [scopes.workspaceId, scopes.id, scopes.ownerUserId, scopes.visibility],
    }).onDelete("restrict"),
    foreignKey({
      name: "reserve_payments_reserve_fk",
      columns: [table.workspaceId, table.scopeId, table.reserveId],
      foreignColumns: [businessReserves.workspaceId, businessReserves.scopeId, businessReserves.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "reserve_payments_tx_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [transactions.workspaceId, transactions.scopeId, transactions.id],
    }).onDelete("restrict"),
    check("reserve_payments_allocated_positive_check", sql`${table.allocatedMinor} > 0`),
    check("reserve_payments_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const businessInvoices = pgTable(
  "business_invoices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    documentId: uuid("document_id").notNull(),
    direction: text("direction").$type<"sale" | "purchase">().notNull(),
    invoiceNumber: text("invoice_number"),
    issuedOn: date("issued_on", { mode: "string" }),
    correctsId: uuid("corrects_id"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("business_invoices_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    unique("business_invoices_ws_scope_doc_unique").on(
      table.workspaceId,
      table.scopeId,
      table.documentId,
    ),
    foreignKey({
      name: "business_invoices_scope_fk",
      columns: [table.workspaceId, table.scopeId, table.ownerUserId, table.visibility],
      foreignColumns: [scopes.workspaceId, scopes.id, scopes.ownerUserId, scopes.visibility],
    }).onDelete("restrict"),
    foreignKey({
      name: "business_invoices_document_fk",
      columns: [table.workspaceId, table.scopeId, table.documentId],
      foreignColumns: [documents.workspaceId, documents.scopeId, documents.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "business_invoices_corrects_fk",
      columns: [table.workspaceId, table.scopeId, table.correctsId],
      foreignColumns: [table.workspaceId, table.scopeId, table.id],
    }).onDelete("restrict"),
    check("business_invoices_direction_check", sql`${table.direction} IN ('sale', 'purchase')`),
    check("business_invoices_no_self_corrects_check", sql`${table.correctsId} IS NULL OR ${table.correctsId} <> ${table.id}`),
    check("business_invoices_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const businessCostAllocations = pgTable(
  "business_cost_allocations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    scopeId: uuid("scope_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    visibility: text("visibility").$type<Visibility>().notNull(),
    documentId: uuid("document_id"),
    transactionId: uuid("transaction_id").notNull(),
    splitId: uuid("split_id"),
    assetId: uuid("asset_id"),
    profileVersion: text("profile_version").notNull(),
    netMinor: bigint("net_minor", { mode: "bigint" }).notNull(),
    vatMinor: bigint("vat_minor", { mode: "bigint" }).notNull(),
    deductibleVatMinor: bigint("deductible_vat_minor", { mode: "bigint" }).notNull(),
    kupMinor: bigint("kup_minor", { mode: "bigint" }).notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    unique("business_cost_allocations_ws_scope_id_unique").on(
      table.workspaceId,
      table.scopeId,
      table.id,
    ),
    index("business_cost_allocations_scope_fk_idx").on(
      table.workspaceId,
      table.scopeId,
      table.ownerUserId,
      table.visibility,
    ),
    index("business_cost_allocations_ws_scope_tx_idx").on(
      table.workspaceId,
      table.scopeId,
      table.transactionId,
    ),
    index("business_cost_allocations_ws_scope_split_idx")
      .on(table.workspaceId, table.scopeId, table.splitId)
      .where(sql`${table.splitId} IS NOT NULL`),
    index("business_cost_allocations_ws_scope_doc_idx")
      .on(table.workspaceId, table.scopeId, table.documentId)
      .where(sql`${table.documentId} IS NOT NULL`),
    index("business_cost_allocations_ws_scope_asset_idx")
      .on(table.workspaceId, table.scopeId, table.assetId)
      .where(sql`${table.assetId} IS NOT NULL`),
    foreignKey({
      name: "business_cost_allocations_scope_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.ownerUserId,
        table.visibility,
      ],
      foreignColumns: [
        scopes.workspaceId,
        scopes.id,
        scopes.ownerUserId,
        scopes.visibility,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "business_cost_allocations_document_fk",
      columns: [table.workspaceId, table.scopeId, table.documentId],
      foreignColumns: [documents.workspaceId, documents.scopeId, documents.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "business_cost_allocations_transaction_fk",
      columns: [table.workspaceId, table.scopeId, table.transactionId],
      foreignColumns: [
        transactions.workspaceId,
        transactions.scopeId,
        transactions.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "business_cost_allocations_split_fk",
      columns: [
        table.workspaceId,
        table.scopeId,
        table.transactionId,
        table.splitId,
      ],
      foreignColumns: [
        splits.workspaceId,
        splits.scopeId,
        splits.transactionId,
        splits.id,
      ],
    }).onDelete("restrict"),
    foreignKey({
      name: "business_cost_allocations_asset_fk",
      columns: [table.workspaceId, table.scopeId, table.assetId],
      foreignColumns: [
        properties.workspaceId,
        properties.scopeId,
        properties.id,
      ],
    }).onDelete("restrict"),
    check(
      "business_cost_allocations_net_non_negative_check",
      sql`${table.netMinor} >= 0`,
    ),
    check(
      "business_cost_allocations_vat_non_negative_check",
      sql`${table.vatMinor} >= 0`,
    ),
    check(
      "business_cost_allocations_gross_positive_check",
      sql`${table.netMinor} + ${table.vatMinor} > 0`,
    ),
    check(
      "business_cost_allocations_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export type BrokerCheckpointRow = typeof brokerCheckpoints.$inferSelect;
export type NewBrokerCheckpointRow = typeof brokerCheckpoints.$inferInsert;
export type BusinessCostAllocationRow =
  typeof businessCostAllocations.$inferSelect;
export type NewBusinessCostAllocationRow =
  typeof businessCostAllocations.$inferInsert;
export type BusinessProfileRow = typeof businessProfiles.$inferSelect;
export type NewBusinessProfileRow = typeof businessProfiles.$inferInsert;
export type BusinessReserveRow = typeof businessReserves.$inferSelect;
export type NewBusinessReserveRow = typeof businessReserves.$inferInsert;
export type ReservePaymentRow = typeof reservePayments.$inferSelect;
export type NewReservePaymentRow = typeof reservePayments.$inferInsert;
export type BusinessInvoiceRow = typeof businessInvoices.$inferSelect;
export type NewBusinessInvoiceRow = typeof businessInvoices.$inferInsert;
export type BrokerCoverageRow = typeof brokerCoverage.$inferSelect;
export type NewBrokerCoverageRow = typeof brokerCoverage.$inferInsert;
export type BrokerObservationRow = typeof brokerObservations.$inferSelect;
export type NewBrokerObservationRow = typeof brokerObservations.$inferInsert;
export type EmergencyItemRow = typeof emergencyItems.$inferSelect;
export type NewEmergencyItemRow = typeof emergencyItems.$inferInsert;
export type SensitiveExportGrantRow = typeof sensitiveExportGrants.$inferSelect;
export type NewSensitiveExportGrantRow = typeof sensitiveExportGrants.$inferInsert;
export type AllowanceProgramRow = typeof allowancePrograms.$inferSelect;
export type NewAllowanceProgramRow = typeof allowancePrograms.$inferInsert;
export type AllowanceGuardianRow = typeof allowanceGuardians.$inferSelect;
export type NewAllowanceGuardianRow = typeof allowanceGuardians.$inferInsert;
export type AllowanceJarRow = typeof allowanceJars.$inferSelect;
export type NewAllowanceJarRow = typeof allowanceJars.$inferInsert;
export const userUiPreferences = pgTable(
  "user_ui_preferences",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    userId: uuid("user_id").notNull(),
    navMode: text("nav_mode").$type<"simple" | "full">(),
    motionMode: text("motion_mode")
      .$type<"full" | "reduced" | "off">()
      .notNull()
      .default("full"),
    tresoMuted: boolean("treso_muted").notNull().default(false),
    collapsedNavGroups: jsonb("collapsed_nav_groups")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    dismissedTresoTips: jsonb("dismissed_treso_tips")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    hiddenRetirementWrappers: jsonb("hidden_retirement_wrappers")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    localeOverride: text("locale_override"),
    themeOverride: text("theme_override"),
    colorModeOverride: text("color_mode_override"),
    layoutOverride: text("layout_override"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(1n),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    foreignKey({
      name: "user_ui_preferences_membership_fk",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }).onDelete("restrict"),
    check(
      "user_ui_preferences_nav_mode_check",
      sql`${table.navMode} IS NULL OR ${table.navMode} IN ('simple', 'full')`,
    ),
    check(
      "user_ui_preferences_motion_mode_check",
      sql`${table.motionMode} IN ('full', 'reduced', 'off')`,
    ),
    check(
      "user_ui_preferences_revision_check",
      sql`${table.revision} >= 1`,
    ),
  ],
);

export type UserUiPreferencesRow = typeof userUiPreferences.$inferSelect;
export type NewUserUiPreferencesRow = typeof userUiPreferences.$inferInsert;
export type AllowanceEntryRow = typeof allowanceEntries.$inferSelect;
export type NewAllowanceEntryRow = typeof allowanceEntries.$inferInsert;
