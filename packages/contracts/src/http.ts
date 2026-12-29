import {
  ACCOUNT_KINDS,
  ALWAYS_AVAILABLE_CAPABILITIES,
  APPLIED_RESOURCE_KINDS,
  APPRAISAL_METHODS,
  ASSET_COST_KINDS,
  assertPurityPerMille,
  BASKET_UNITS,
  BROKER_DATE_FORMATS,
  BROKER_DECIMAL_SEPARATORS,
  BROKER_SIGN_CONVENTIONS,
  BUDGET_PERIOD_KINDS,
  CATEGORY_KINDS,
  CONTRACT_CALCULATION_METHODS,
  CONTRACT_DECISIONS,
  CONTRACT_KINDS,
  CONTRACT_NOTICE_UNITS,
  CONTRACT_PAYMENT_CADENCES,
  CONTRACT_REMINDER_KINDS,
  CONTRACT_REMINDER_STATUSES,
  CONTRACT_SUGGESTION_SOURCES,
  CONTRIBUTION_PARTIES,
  CRYPTO_CHAINS,
  CRYPTO_MANUAL_CHAINS,
  CRYPTO_RECONCILIATION_CHOICES,
  DATA_HEALTH_ISSUE_CATEGORIES,
  DATA_HEALTH_ISSUE_CODES,
  DATA_HEALTH_REPORT_KEYS,
  detectCardSecretInText,
  detectCanonicalCredentialInText,
  detectCryptoSecretInput,
  DomainError,
  DUE_STATES,
  EMERGENCY_SECTIONS,
  EMPLOYMENT_PROFILES,
  ENERGY_CARRIERS,
  isForbiddenVaultKey,
  MAX_VAULT_LABEL_LENGTH,
  MAX_VAULT_TEXT_LENGTH,
  validateVaultItem,
  FORECAST_HISTORY_BASIS_KINDS,
  GOAL_FUNDING_MODES,
  GOAL_STATUSES,
  INSTRUMENT_KINDS,
  isControlledCurrency,
  isUuid,
  LOAN_KINDS,
  LOAN_SCHEDULE_MODES,
  LOT_MATCH_KINDS,
  LOT_RUN_REASONS,
  MAX_ADJUSTMENT_REASON_LENGTH,
  MAX_BUDGET_CATEGORIES,
  MAX_ENERGY_QUANTITY_SCALE,
  MAX_INSTRUMENT_SCALE,
  MAX_LOAN_TERM_MONTHS,
  MAX_RECONCILE_ROWS,
  MAX_RULE_REGEX_LENGTH,
  MAX_SPLIT_PARTS,
  MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS,
  MAX_SUBSCRIPTION_SPLIT_PARTICIPANTS,
  MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT,
  MAX_TAGS_PER_TRANSACTION,
  METAL_DISPLAY_UNITS,
  METAL_FORMS,
  MODULE_KEYS,
  MODULE_WAVES,
  normalizeBlikPhone,
  OKI_ACCOUNT_FORMS,
  OKI_CASH_EVENT_KINDS,
  OKI_CASH_KINDS,
  OKI_GROUPS,
  OKI_STATEMENT_KINDS,
  OKI_VALUATION_BASES,
  OPENING_STATES,
  parsePositiveDecimalToRatio,
  PAYMENT_METHOD_KINDS,
  PAYOFF_STRATEGIES,
  PERSONAL_INFLATION_EXCLUSION_REASONS,
  PERSONAL_INFLATION_SOURCE_KINDS,
  PERSONAL_LOAN_KINDS,
  PERSONAL_LOAN_SPLIT_MODES,
  PERSONAL_SETTLEMENT_KINDS,
  PERSONAL_SETTLEMENT_SURPLUS_ACTIONS,
  PG_BIGINT_MAX,
  PG_BIGINT_MIN,
  PORTFOLIO_ASSET_CLASSES,
  PORTFOLIO_TAX_WRAPPERS,
  POSTING_KINDS,
  PRECIOUS_METAL_CODES,
  PROJECT_PART_KINDS,
  PROJECT_STATUSES,
  PROPERTY_ASSET_KINDS,
  PROPERTY_COST_CATEGORIES,
  PROPERTY_USAGES,
  READONLY_AI_TOOL_NAMES,
  RECONCILE_DECISIONS,
  REGISTERED_TRESO_PROPOSAL_KINDS,
  RETIREMENT_WRAPPER_KINDS,
  ROLES,
  RULE_PACK_ENTRY_STATES,
  RULE_REGEX_FIELDS,
  SCHEDULED_FLOW_CADENCES,
  SCHEDULED_FLOW_KINDS,
  SCHEDULED_FLOW_STATUSES,
  SUBSCRIPTION_ALERT_KINDS,
  SUBSCRIPTION_ALERT_STATUSES,
  SUBSCRIPTION_CADENCES,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_SPLIT_MODES,
  SUBSCRIPTION_SPLIT_TRIGGER_SOURCES,
  SUBSCRIPTION_STATUSES,
  TRADE_KINDS,
  TRADE_STATUSES,
  TRANSFER_PAIR_STATUSES,
  TRESO_PROPOSAL_KINDS,
  TRESO_PROPOSAL_SOURCE_MODES,
  TRESO_PROPOSAL_STATUSES,
  ValidationError,
  VEHICLE_TCO_CATEGORIES,
  VIEWS,
  VISIBILITIES,
  WAVE1_TRESO_PROPOSAL_KINDS,
  WAVE2_TRESO_PROPOSAL_KINDS,
  WAVE3_TRESO_PROPOSAL_KINDS,
  WORKSPACE_KINDS,
} from "@tresorium/core";
import { z } from "zod";

export { z };

export const API_VERSION = "v1" as const;
export const API_PREFIX = "/api/v1" as const;
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key" as const;

export const ApiErrorSchema = z.strictObject({
  code: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  message: z.string().min(1).max(512).optional(),
  details: z.unknown().optional(),
});
export type ApiErrorDto = z.infer<typeof ApiErrorSchema>;

export const DecimalBigIntStringSchema = z
  .string()
  .regex(/^-?\d+$/, "Expected canonical base-10 integer string");

export const NonNegativeBigIntStringSchema = z
  .string()
  .regex(/^(?:0|[1-9]\d*)$/, "Expected a non-negative integer string");

/**
 * Matches PostgreSQL `uuid` and `@tresorium/core`'s `isUuid` (8-4-4-4-12 hex)
 * while emitting JSON Schema `{ type: "string", format: "uuid" }`.
 */
export const UuidSchema = z.guid();

export const DaySchema = z.iso.date();

export const InstantSchema = z.iso.datetime();

export const CurrencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, "Expected 3-letter uppercase ISO 4217 currency code");

export const CountryCodeSchema = z
  .string()
  .regex(/^[a-z]{2}$/, "Expected 2-letter lowercase ISO-3166 alpha-2 country code");

export const CountryPackParamsSchema = z.strictObject({
  country: z.string().trim().min(1).max(16),
});
export type CountryPackParamsDto = z.infer<typeof CountryPackParamsSchema>;

export const WorkspaceKindSchema = z.enum(WORKSPACE_KINDS);
export type WorkspaceKindDto = z.infer<typeof WorkspaceKindSchema>;

export const ModuleKeySchema = z.enum(MODULE_KEYS);

export const ModuleWaveSchema = z.enum(MODULE_WAVES);
export type ModuleWaveDto = z.infer<typeof ModuleWaveSchema>;

export const AlwaysAvailableCapabilitySchema = z.enum(
  ALWAYS_AVAILABLE_CAPABILITIES,
);

export const IdempotencyKeyHeaderSchema = z
  .string()
  .trim()
  .min(1, "Idempotency-Key must not be empty")
  .max(256, "Idempotency-Key must be at most 256 characters");

export const PutModulesBodySchema = z.strictObject({
  enabledModules: z.array(ModuleKeySchema),
});
export type PutModulesBodyDto = z.infer<typeof PutModulesBodySchema>;

export const ModuleSurfaceSchema = z.strictObject({
  nav: z.array(z.string().min(1)),
  widgets: z.array(z.string().min(1)),
  formFields: z.array(z.string().min(1)),
  activeWorkers: z.array(z.string().min(1)),
  alwaysAvailable: z.array(AlwaysAvailableCapabilitySchema),
});
export type ModuleSurfaceDto = z.infer<typeof ModuleSurfaceSchema>;

export const ModuleDescriptorSchema = z.strictObject({
  key: ModuleKeySchema,
  wave: ModuleWaveSchema,
  defaultEnabled: z.boolean(),
  optIn: z.boolean(),
  released: z.boolean(),
  requires: z.array(ModuleKeySchema),
  requiredWorkspaceKind: WorkspaceKindSchema.nullable(),
  nav: z.array(z.string().min(1)),
  widgets: z.array(z.string().min(1)),
  formFields: z.array(z.string().min(1)),
  workerJobs: z.array(z.string().min(1)),
});
export type ModuleDescriptorDto = z.infer<typeof ModuleDescriptorSchema>;

export const ModulesStateResponseSchema = z.strictObject({
  workspaceId: UuidSchema,
  workspaceKind: WorkspaceKindSchema,
  revision: DecimalBigIntStringSchema,
  enabledModules: z.array(ModuleKeySchema),
  surface: ModuleSurfaceSchema,
  availableModules: z.array(ModuleDescriptorSchema),
});
export type ModulesStateResponseDto = z.infer<
  typeof ModulesStateResponseSchema
>;

const PG_INT4_MAX = 2_147_483_647;
const PG_INT8_MAX = 9_223_372_036_854_775_807n;

export const GrantStatusSchema = z.enum(["active", "expired", "suspended"]);
export type GrantStatusDto = z.infer<typeof GrantStatusSchema>;

export const EntitlementsResponseSchema = z.strictObject({
  workspaceId: UuidSchema,
  revision: DecimalBigIntStringSchema,
  expiresAt: InstantSchema.nullable(),
  limits: z.strictObject({
    members: DecimalBigIntStringSchema.nullable(),
    connections: DecimalBigIntStringSchema.nullable(),
    storageBytes: DecimalBigIntStringSchema.nullable(),
  }),
  planCode: z.string().min(1).max(64).optional(),
  status: GrantStatusSchema.optional(),
  graceUntil: InstantSchema.nullable().optional(),
  maxOwnedWorkspaces: z
    .number()
    .int()
    .min(1)
    .max(PG_INT4_MAX)
    .nullable()
    .optional(),
  storageUsedBytes: DecimalBigIntStringSchema.optional(),
});
export type EntitlementsResponseDto = z.infer<
  typeof EntitlementsResponseSchema
>;

export const EntitlementHookNonNegativeBigIntInputSchema = z
  .union([
    z.string().regex(/^(0|[1-9][0-9]*)$/),
    z.number().int().nonnegative().safe(),
  ])
  .refine(
    (v) => {
      const n = BigInt(v);
      return n >= 0n && n <= PG_INT8_MAX;
    },
    {
      message:
        "Value must fit in PostgreSQL non-negative bigint (0..9223372036854775807)",
    },
  );

export const EntitlementHookPositiveBigIntInputSchema = z
  .union([
    z.string().regex(/^[1-9][0-9]*$/),
    z.number().int().positive().safe(),
  ])
  .refine(
    (v) => {
      const n = BigInt(v);
      return n >= 1n && n <= PG_INT8_MAX;
    },
    {
      message:
        "Value must fit in PostgreSQL positive bigint (1..9223372036854775807)",
    },
  );

export const EntitlementHookGrantSchema = z
  .strictObject({
    revision: EntitlementHookNonNegativeBigIntInputSchema,
    planCode: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9._-]*$/)
      .refine((v) => v !== "succession_grace", {
        message: 'planCode "succession_grace" is reserved',
      })
      .optional(),
    status: GrantStatusSchema.optional(),
    expiresAt: InstantSchema.nullable().optional(),
    graceUntil: InstantSchema.nullable().optional(),
    maxOwnedWorkspaces: z
      .number()
      .int()
      .min(1)
      .max(PG_INT4_MAX)
      .nullable()
      .optional(),
    maxMembersPerWorkspace:
      EntitlementHookPositiveBigIntInputSchema.nullable().optional(),
    maxConnections:
      EntitlementHookNonNegativeBigIntInputSchema.nullable().optional(),
    maxStorageBytes:
      EntitlementHookNonNegativeBigIntInputSchema.nullable().optional(),
    limits: z
      .strictObject({
        members: EntitlementHookPositiveBigIntInputSchema.nullable().optional(),
        connections:
          EntitlementHookNonNegativeBigIntInputSchema.nullable().optional(),
        storageBytes:
          EntitlementHookNonNegativeBigIntInputSchema.nullable().optional(),
      })
      .optional(),
  })
  .superRefine((grant, ctx) => {
    if (
      grant.expiresAt &&
      grant.graceUntil &&
      Date.parse(grant.graceUntil) < Date.parse(grant.expiresAt)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["graceUntil"],
        message: "graceUntil must be greater than or equal to expiresAt",
      });
    }
    const checkPair = (
      direct: string | number | null | undefined,
      nested: string | number | null | undefined,
      field: string,
    ): void => {
      if (direct !== undefined && nested !== undefined) {
        const directNorm = direct === null ? null : BigInt(direct);
        const nestedNorm = nested === null ? null : BigInt(nested);
        if (directNorm !== nestedNorm) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: `Conflicting values provided for ${field} and limits`,
          });
        }
      }
    };
    checkPair(
      grant.maxMembersPerWorkspace,
      grant.limits?.members,
      "maxMembersPerWorkspace",
    );
    checkPair(
      grant.maxConnections,
      grant.limits?.connections,
      "maxConnections",
    );
    checkPair(
      grant.maxStorageBytes,
      grant.limits?.storageBytes,
      "maxStorageBytes",
    );
  });
export type EntitlementHookGrantDto = z.infer<
  typeof EntitlementHookGrantSchema
>;

export const EntitlementHookPayloadSchema = z
  .strictObject({
    eventId: z.string().trim().min(1).max(256),
    ownerUserId: UuidSchema.optional(),
    workspaceId: UuidSchema.optional(),
    occurredAt: InstantSchema.optional(),
    grant: EntitlementHookGrantSchema,
  })
  .superRefine((payload, ctx) => {
    if (!payload.ownerUserId && !payload.workspaceId) {
      ctx.addIssue({
        code: "custom",
        path: ["ownerUserId"],
        message: "Either ownerUserId or workspaceId must be provided",
      });
    }
  });
export type EntitlementHookPayloadDto = z.infer<
  typeof EntitlementHookPayloadSchema
>;

export const EntitlementHookResponseSchema = z.strictObject({
  status: z.enum(["applied", "stale"]),
  ownerUserId: UuidSchema,
  revision: DecimalBigIntStringSchema,
  planCode: z.string().min(1).max(64),
  grantStatus: GrantStatusSchema,
  expiresAt: InstantSchema.nullable(),
  graceUntil: InstantSchema.nullable(),
  maxOwnedWorkspaces: z.number().int().min(1).max(PG_INT4_MAX).nullable(),
  limits: z.strictObject({
    members: DecimalBigIntStringSchema.nullable(),
    connections: DecimalBigIntStringSchema.nullable(),
    storageBytes: DecimalBigIntStringSchema.nullable(),
  }),
});
export type EntitlementHookResponseDto = z.infer<
  typeof EntitlementHookResponseSchema
>;

export const PublicAuthCapabilitiesResponseSchema = z.strictObject({
  passwordResetEnabled: z.boolean(),
  emailVerificationRequired: z.boolean(),
  turnstileSiteKey: z.string().min(1).max(256).nullable(),
  termsUrl: z.string().min(1).max(1024).nullable(),
  termsVersion: z.string().min(1).max(64).nullable(),
  privacyUrl: z.string().min(1).max(1024).nullable(),
  updatesOptInEnabled: z.boolean(),
});
export type PublicAuthCapabilitiesResponseDto = z.infer<
  typeof PublicAuthCapabilitiesResponseSchema
>;

export const RegistrationModeSchema = z.enum(["open", "closed"]);
export type RegistrationModeDto = z.infer<typeof RegistrationModeSchema>;

export const PublicRegistrationStatusResponseSchema = z.strictObject({
  open: z.boolean(),
  maxAccounts: z.number().int().nonnegative().nullable(),
  usedAccounts: z.number().int().nonnegative(),
  remainingAccounts: z.number().int().nonnegative().nullable(),
});
export type PublicRegistrationStatusResponseDto = z.infer<
  typeof PublicRegistrationStatusResponseSchema
>;

export const OperatorEffectiveStatusSchema = z.enum([
  "active",
  "expiring_soon",
  "expired",
  "past_grace",
  "suspended",
]);
export type OperatorEffectiveStatusDto = z.infer<
  typeof OperatorEffectiveStatusSchema
>;

export const OperatorAccountsStatusFilterSchema = z.enum([
  "all",
  "active",
  "expiring_soon",
  "expired",
  "past_grace",
  "suspended",
]);
export type OperatorAccountsStatusFilterDto = z.infer<
  typeof OperatorAccountsStatusFilterSchema
>;

export const OperatorRuntimeSettingsSchema = z.strictObject({
  registrationMode: RegistrationModeSchema,
  maxAccounts: z.number().int().min(0).max(PG_INT4_MAX).nullable(),
  defaultTrialDays: z.number().int().min(1).max(36500).nullable(),
  defaultGraceDays: z.number().int().min(0).max(36500).nullable(),
  defaultMaxOwnedWorkspaces: z.number().int().min(1).max(PG_INT4_MAX).nullable(),
  defaultMaxMembers: DecimalBigIntStringSchema.nullable(),
  defaultMaxStorageBytes: DecimalBigIntStringSchema.nullable(),
  updatedAt: InstantSchema,
});
export type OperatorRuntimeSettingsDto = z.infer<
  typeof OperatorRuntimeSettingsSchema
>;

export const OperatorSlotsSummarySchema = z.strictObject({
  mode: RegistrationModeSchema,
  open: z.boolean(),
  maxAccounts: z.number().int().min(0).max(PG_INT4_MAX).nullable(),
  usedAccounts: z.number().int().nonnegative(),
  remainingSlots: z.number().int().nonnegative().nullable(),
});
export type OperatorSlotsSummaryDto = z.infer<
  typeof OperatorSlotsSummarySchema
>;

export const OperatorOverviewCountsSchema = z.strictObject({
  verifiedOwnerAccounts: z.number().int().nonnegative(),
  activeAccounts: z.number().int().nonnegative(),
  expiringSoonAccounts: z.number().int().nonnegative(),
  expiredGraceAccounts: z.number().int().nonnegative(),
  pastGraceAccounts: z.number().int().nonnegative(),
  suspendedAccounts: z.number().int().nonnegative(),
  unverifiedPendingUsers: z.number().int().nonnegative(),
  updatesOptInCount: z.number().int().nonnegative(),
  totalStorageBytesUsed: DecimalBigIntStringSchema,
});
export type OperatorOverviewCountsDto = z.infer<
  typeof OperatorOverviewCountsSchema
>;

export const OperatorOverviewResponseSchema = z.strictObject({
  settings: OperatorRuntimeSettingsSchema,
  counts: OperatorOverviewCountsSchema,
  slots: OperatorSlotsSummarySchema,
});
export type OperatorOverviewResponseDto = z.infer<
  typeof OperatorOverviewResponseSchema
>;

export const PatchOperatorSettingsBodySchema = z
  .strictObject({
    registrationMode: RegistrationModeSchema.optional(),
    maxAccounts: z.number().int().min(0).max(PG_INT4_MAX).nullable().optional(),
    defaultTrialDays: z.number().int().min(1).max(36500).nullable().optional(),
    defaultGraceDays: z.number().int().min(0).max(36500).nullable().optional(),
    defaultMaxOwnedWorkspaces: z
      .number()
      .int()
      .min(1)
      .max(PG_INT4_MAX)
      .nullable()
      .optional(),
    defaultMaxMembers:
      EntitlementHookPositiveBigIntInputSchema.nullable().optional(),
    defaultMaxStorageBytes:
      EntitlementHookNonNegativeBigIntInputSchema.nullable().optional(),
  })
  .refine(
    (payload) =>
      payload.registrationMode !== undefined ||
      payload.maxAccounts !== undefined ||
      payload.defaultTrialDays !== undefined ||
      payload.defaultGraceDays !== undefined ||
      payload.defaultMaxOwnedWorkspaces !== undefined ||
      payload.defaultMaxMembers !== undefined ||
      payload.defaultMaxStorageBytes !== undefined,
    {
      message: "At least one operator setting field must be provided",
    },
  );
export type PatchOperatorSettingsBodyDto = z.infer<
  typeof PatchOperatorSettingsBodySchema
>;

export const PatchOperatorSettingsResponseSchema = z.strictObject({
  settings: OperatorRuntimeSettingsSchema,
  slots: OperatorSlotsSummarySchema,
});
export type PatchOperatorSettingsResponseDto = z.infer<
  typeof PatchOperatorSettingsResponseSchema
>;

export const OperatorAccountsQuerySchema = z.strictObject({
  status: OperatorAccountsStatusFilterSchema.optional(),
  search: z.string().max(200).optional(),
  updatesOptIn: z.enum(["true", "false"]).optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]*$/, "limit must be an integer between 1 and 200")
    .refine(
      (v) => {
        const n = Number(v);
        return Number.isSafeInteger(n) && n >= 1 && n <= 200;
      },
      { message: "limit must be an integer between 1 and 200" },
    )
    .optional(),
  offset: z
    .string()
    .regex(
      /^(0|[1-9][0-9]*)$/,
      "offset must be a non-negative 32-bit integer",
    )
    .refine(
      (v) => {
        const n = Number(v);
        return Number.isSafeInteger(n) && n >= 0 && n <= PG_INT4_MAX;
      },
      { message: "offset must be a non-negative 32-bit integer" },
    )
    .optional(),
});
export type OperatorAccountsQueryDto = z.infer<
  typeof OperatorAccountsQuerySchema
>;

export const OperatorAccountGrantSchema = z.strictObject({
  planCode: z.string().min(1).max(64),
  status: GrantStatusSchema,
  revision: DecimalBigIntStringSchema,
  expiresAt: InstantSchema.nullable(),
  graceUntil: InstantSchema.nullable(),
  maxOwnedWorkspaces: z.number().int().min(1).max(PG_INT4_MAX).nullable(),
  maxMembersPerWorkspace: DecimalBigIntStringSchema.nullable(),
  maxConnections: DecimalBigIntStringSchema.nullable(),
  maxStorageBytes: DecimalBigIntStringSchema.nullable(),
  expiryNotice14dSentAt: InstantSchema.nullable(),
  purgeNotice30dSentAt: InstantSchema.nullable(),
  purgeNotice7dSentAt: InstantSchema.nullable(),
  updatedAt: InstantSchema,
});
export type OperatorAccountGrantDto = z.infer<
  typeof OperatorAccountGrantSchema
>;

export const OperatorAccountItemSchema = z.strictObject({
  userId: UuidSchema,
  email: z.string().min(1).max(320),
  name: z.string().nullable(),
  emailVerified: z.boolean(),
  createdAt: InstantSchema,
  signupLocale: z.string().min(2).max(16).nullable(),
  termsVersion: z.string().min(1).max(64).nullable(),
  termsAcceptedAt: InstantSchema.nullable(),
  updatesOptIn: z.boolean(),
  updatesOptInAt: InstantSchema.nullable(),
  ownedWorkspaceCount: z.number().int().nonnegative(),
  totalMembers: z.number().int().nonnegative(),
  storageBytesUsed: DecimalBigIntStringSchema,
  effectiveStatus: OperatorEffectiveStatusSchema,
  grant: OperatorAccountGrantSchema,
});
export type OperatorAccountItemDto = z.infer<typeof OperatorAccountItemSchema>;

export const OperatorAccountsResponseSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(200),
  offset: z.number().int().min(0).max(PG_INT4_MAX),
  accounts: z.array(OperatorAccountItemSchema),
});
export type OperatorAccountsResponseDto = z.infer<
  typeof OperatorAccountsResponseSchema
>;

export const DeleteAccountResponseSchema = z.strictObject({
  deleted: z.literal(true),
  userId: UuidSchema,
  deletedWorkspaceIds: z.array(UuidSchema),
  departedWorkspaceIds: z.array(UuidSchema),
  deletedDocumentObjects: z.number().int().nonnegative(),
});
export type DeleteAccountResponseDto = z.infer<
  typeof DeleteAccountResponseSchema
>;

export const OperatorAccountUserIdParamsSchema = z.strictObject({
  userId: UuidSchema,
});
export type OperatorAccountUserIdParamsDto = z.infer<
  typeof OperatorAccountUserIdParamsSchema
>;

export const OperatorDeleteAccountResponseSchema = z.strictObject({
  deleted: z.literal(true),
  userId: UuidSchema,
  deletedWorkspaceIds: z.array(UuidSchema),
  departedWorkspaceIds: z.array(UuidSchema),
  deletedUserIds: z.array(UuidSchema),
  deletedDocumentObjects: z.number().int().nonnegative(),
});
export type OperatorDeleteAccountResponseDto = z.infer<
  typeof OperatorDeleteAccountResponseSchema
>;

export const PluginSummarySchema = z.strictObject({
  id: z.string().min(1),
  version: z.string().min(1),
});
export type PluginSummaryDto = z.infer<typeof PluginSummarySchema>;

export const CountryPackSummarySchema = z.strictObject({
  country: CountryCodeSchema,
  counts: z.strictObject({
    bankCsvParsers: z.number().int().nonnegative(),
    brokerParsers: z.number().int().nonnegative(),
    taxWrappers: z.number().int().nonnegative(),
    bondValuationEngines: z.number().int().nonnegative(),
    fxProviders: z.number().int().nonnegative(),
    macroDataProviders: z.number().int().nonnegative(),
    taxEstimators: z.number().int().nonnegative(),
    businessExtensions: z.number().int().nonnegative(),
    rulePacks: z.number().int().nonnegative(),
  }),
  plugins: z.strictObject({
    bankCsvParsers: z.array(PluginSummarySchema),
    brokerParsers: z.array(PluginSummarySchema),
    taxWrappers: z.array(PluginSummarySchema),
    bondValuationEngines: z.array(PluginSummarySchema),
    fxProviders: z.array(z.string().min(1)),
    macroDataProviders: z.array(PluginSummarySchema),
    taxEstimators: z.array(PluginSummarySchema),
    businessExtensions: z.array(PluginSummarySchema),
    rulePacks: z.array(PluginSummarySchema),
  }),
});
export type CountryPackSummaryDto = z.infer<typeof CountryPackSummarySchema>;

export const CountryPacksResponseSchema = z.strictObject({
  packs: z.array(CountryPackSummarySchema),
});
export type CountryPacksResponseDto = z.infer<
  typeof CountryPacksResponseSchema
>;

export const CountryPackDetailResponseSchema = z.strictObject({
  pack: CountryPackSummarySchema,
});
export type CountryPackDetailResponseDto = z.infer<
  typeof CountryPackDetailResponseSchema
>;

export const THEME_IDS = [
  "emerald",
  "cobalt",
  "swiss",
  "nordic",
  "terminal",
  "organic",
] as const;
export type ThemeId = (typeof THEME_IDS)[number];
export const ThemeIdSchema = z.enum(THEME_IDS);

export const COLOR_MODES = ["light", "dark", "system"] as const;
export type ColorMode = (typeof COLOR_MODES)[number];
export const ColorModeSchema = z.enum(COLOR_MODES);

export const LAYOUT_VARIANTS = ["sidebar", "top-nav"] as const;
export type LayoutVariant = (typeof LAYOUT_VARIANTS)[number];
export const LayoutVariantSchema = z.enum(LAYOUT_VARIANTS);

export const LOCALE_IDS = [
  "en",
  "pl",
  "pt-BR",
  "cs",
  "sk",
  "hu",
  "ro",
  "uk",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "sv",
  "zh-CN",
  "zh-TW",
  "ja",
  "ko",
  "tr",
  "hi",
  "id",
  "vi",
] as const;
export type LocaleId = (typeof LOCALE_IDS)[number];
export const LocaleIdSchema = z.enum(LOCALE_IDS);

export const ONBOARDING_PRESETS = [
  "simple",
  "standard",
  "full",
  "custom",
] as const;
export type OnboardingPreset = (typeof ONBOARDING_PRESETS)[number];
export const OnboardingPresetSchema = z.enum(ONBOARDING_PRESETS);

export const NAV_MODES = ["simple", "full"] as const;
export type NavMode = (typeof NAV_MODES)[number];
export const NavModeSchema = z.enum(NAV_MODES);

export const MOTION_MODES = ["full", "reduced", "off"] as const;
export type MotionMode = (typeof MOTION_MODES)[number];
export const MotionModeSchema = z.enum(MOTION_MODES);

const SUPPORTED_TIMEZONES: ReadonlySet<string> = (() => {
  const zones = new Set<string>(Intl.supportedValuesOf("timeZone"));
  zones.add("UTC");
  zones.add("Etc/UTC");
  return zones;
})();

const SUPPORTED_CURRENCIES: ReadonlySet<string> = new Set<string>(
  Intl.supportedValuesOf("currency").map((code) => code.toUpperCase()),
);

export function isValidIanaTimeZone(value: string): boolean {
  return SUPPORTED_TIMEZONES.has(value);
}

export function isSupportedCurrency(value: string): boolean {
  return SUPPORTED_CURRENCIES.has(value.toUpperCase());
}

export const WorkspaceCountryInputSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2}$/, "Expected 2-letter ISO-3166 alpha-2 country code")
  .transform((value) => value.toUpperCase());

export const WorkspaceCountryOutputSchema = z
  .string()
  .regex(/^[A-Z]{2}$/, "Expected 2-letter uppercase ISO-3166 alpha-2 country code");

export const TimezoneInputSchema = z
  .string()
  .trim()
  .min(1, "Timezone must not be empty")
  .max(128, "Timezone must be at most 128 characters")
  .refine(isValidIanaTimeZone, "Expected a valid IANA timezone identifier");

export const CurrencyInputSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, "Expected 3-letter ISO-4217 currency code")
  .transform((value) => value.toUpperCase())
  .refine(isSupportedCurrency, "Expected a supported ISO-4217 currency code");

export const PutPreferencesBodySchema = z
  .strictObject({
    locale: LocaleIdSchema.optional(),
    country: WorkspaceCountryInputSchema.optional(),
    timezone: TimezoneInputSchema.optional(),
    baseCurrency: CurrencyInputSchema.optional(),
    preset: OnboardingPresetSchema.optional(),
    enabledModules: z.array(ModuleKeySchema).optional(),
    theme: ThemeIdSchema.optional(),
    colorMode: ColorModeSchema.optional(),
    layout: LayoutVariantSchema.optional(),
    onboardingCompleted: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const hasAnyField = Object.values(data).some((v) => v !== undefined);
    if (!hasAnyField) {
      ctx.addIssue({
        code: "custom",
        message: "At least one preference field must be provided",
      });
    }
    if (data.preset === "custom" && data.enabledModules === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["enabledModules"],
        message: "enabledModules is required when preset is 'custom'",
      });
    }
    if (
      data.preset !== undefined &&
      data.preset !== "custom" &&
      data.enabledModules !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["enabledModules"],
        message:
          "enabledModules cannot be combined with a non-custom onboarding preset",
      });
    }
  });
export type PutPreferencesBodyDto = z.infer<typeof PutPreferencesBodySchema>;

export const PreferencesResponseSchema = z.strictObject({
  workspaceId: UuidSchema,
  workspaceKind: WorkspaceKindSchema,
  revision: DecimalBigIntStringSchema,
  locale: LocaleIdSchema,
  country: WorkspaceCountryOutputSchema,
  countryPack: CountryCodeSchema.nullable(),
  availableRulePacks: z.array(PluginSummarySchema),
  timezone: z.string().min(1).max(128),
  baseCurrency: CurrencySchema,
  preset: OnboardingPresetSchema.nullable(),
  enabledModules: z.array(ModuleKeySchema),
  surface: ModuleSurfaceSchema,
  theme: ThemeIdSchema,
  colorMode: ColorModeSchema,
  layout: LayoutVariantSchema,
  onboardingCompleted: z.boolean(),
});
export type PreferencesResponseDto = z.infer<typeof PreferencesResponseSchema>;

export const PutUserPreferencesBodySchema = z
  .strictObject({
    navMode: NavModeSchema.optional(),
    motionMode: MotionModeSchema.optional(),
    tresoMuted: z.boolean().optional(),
    collapsedNavGroups: z
      .array(z.string().trim().min(1).max(64))
      .max(64)
      .optional(),
    dismissedTresoTips: z
      .array(z.string().trim().min(1).max(128))
      .max(256)
      .optional(),
    hiddenRetirementWrappers: z
      .array(z.string().trim().min(1).max(32))
      .max(16)
      .optional(),
    localeOverride: LocaleIdSchema.nullable().optional(),
    themeOverride: ThemeIdSchema.nullable().optional(),
    colorModeOverride: ColorModeSchema.nullable().optional(),
    layoutOverride: LayoutVariantSchema.nullable().optional(),
    blikPhone: z.string().trim().max(32).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const hasAnyField = Object.values(data).some((v) => v !== undefined);
    if (!hasAnyField) {
      ctx.addIssue({
        code: "custom",
        message: "At least one user preference field must be provided",
      });
    }
    if (
      data.blikPhone !== undefined &&
      data.blikPhone !== null &&
      data.blikPhone.length > 0
    ) {
      if (detectCardSecretInText(data.blikPhone) !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["blikPhone"],
          message: "Card secrets are forbidden",
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      } else {
        try {
          normalizeBlikPhone(data.blikPhone);
        } catch (err) {
          ctx.addIssue({
            code: "custom",
            path: ["blikPhone"],
            message:
              err instanceof Error ? err.message : "Invalid BLIK phone number",
            params: {
              errorCode:
                err instanceof ValidationError
                  ? err.code
                  : "INVALID_BLIK_PHONE",
            },
          });
        }
      }
    }
  });
export type PutUserPreferencesBodyDto = z.infer<
  typeof PutUserPreferencesBodySchema
>;

export const UserPreferencesResponseSchema = z.strictObject({
  workspaceId: UuidSchema,
  userId: UuidSchema,
  revision: DecimalBigIntStringSchema,
  navMode: NavModeSchema,
  motionMode: MotionModeSchema,
  tresoMuted: z.boolean(),
  collapsedNavGroups: z.array(z.string().min(1).max(64)),
  dismissedTresoTips: z.array(z.string().min(1).max(128)),
  hiddenRetirementWrappers: z.array(z.string().min(1).max(32)),
  localeOverride: LocaleIdSchema.nullable(),
  themeOverride: ThemeIdSchema.nullable(),
  colorModeOverride: ColorModeSchema.nullable(),
  layoutOverride: LayoutVariantSchema.nullable(),
  locale: LocaleIdSchema,
  theme: ThemeIdSchema,
  colorMode: ColorModeSchema,
  layout: LayoutVariantSchema,
  blikPhone: z.string().nullable(),
});
export type UserPreferencesResponseDto = z.infer<
  typeof UserPreferencesResponseSchema
>;

export const AccountKindSchema = z.enum(ACCOUNT_KINDS);
export type AccountKindDto = z.infer<typeof AccountKindSchema>;

export const AccountVisibilitySchema = z.enum(VISIBILITIES);
export type AccountVisibilityDto = z.infer<typeof AccountVisibilitySchema>;

export const ViewSchema = z.enum(VIEWS);
export type ViewDto = z.infer<typeof ViewSchema>;

export const RoleSchema = z.enum(ROLES);
export type RoleDto = z.infer<typeof RoleSchema>;

export const WORKSPACE_INVITE_STATUSES = [
  "pending",
  "accepted",
  "revoked",
  "expired",
] as const;
export const WorkspaceInviteStatusSchema = z.enum(WORKSPACE_INVITE_STATUSES);
export type WorkspaceInviteStatusDto = z.infer<
  typeof WorkspaceInviteStatusSchema
>;

export const WorkspaceSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  kind: WorkspaceKindSchema,
  name: z.string().max(120),
  baseCurrency: CurrencySchema,
  timezone: z.string().min(1).max(128),
  country: WorkspaceCountryOutputSchema,
  enabledModules: z.array(ModuleKeySchema),
  role: RoleSchema,
  epoch: DecimalBigIntStringSchema,
  createdAt: InstantSchema,
});
export type WorkspaceSummaryDto = z.infer<typeof WorkspaceSummaryDtoSchema>;

export const ListWorkspacesResponseSchema = z.strictObject({
  activeWorkspaceId: UuidSchema,
  workspaces: z.array(WorkspaceSummaryDtoSchema),
});
export type ListWorkspacesResponseDto = z.infer<
  typeof ListWorkspacesResponseSchema
>;

export const CreateWorkspaceBodySchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, "Workspace name is required")
    .max(120, "Workspace name must be at most 120 characters"),
  kind: z.enum(["household"]).optional(),
  baseCurrency: CurrencyInputSchema.optional(),
  timezone: TimezoneInputSchema.optional(),
  country: WorkspaceCountryInputSchema.optional(),
});
export type CreateWorkspaceBodyDto = z.infer<typeof CreateWorkspaceBodySchema>;

export const WorkspaceResponseSchema = z.strictObject({
  workspace: WorkspaceSummaryDtoSchema,
});
export type WorkspaceResponseDto = z.infer<typeof WorkspaceResponseSchema>;

export const SwitchWorkspaceBodySchema = z.strictObject({
  workspaceId: UuidSchema,
});
export type SwitchWorkspaceBodyDto = z.infer<typeof SwitchWorkspaceBodySchema>;

export const SwitchWorkspaceResponseSchema = z.strictObject({
  activeWorkspaceId: UuidSchema,
  role: RoleSchema,
  epoch: DecimalBigIntStringSchema,
});
export type SwitchWorkspaceResponseDto = z.infer<
  typeof SwitchWorkspaceResponseSchema
>;

export const HouseholdMemberDtoSchema = z.strictObject({
  userId: UuidSchema,
  name: z.string().max(200),
  email: z.string().max(320).nullable(),
  role: RoleSchema,
  epoch: DecimalBigIntStringSchema,
  joinedAt: InstantSchema,
  isCurrentUser: z.boolean(),
});
export type HouseholdMemberDto = z.infer<typeof HouseholdMemberDtoSchema>;

export const ListHouseholdMembersResponseSchema = z.strictObject({
  workspaceId: UuidSchema,
  workspaceKind: WorkspaceKindSchema,
  workspaceName: z.string().max(120),
  currentUserRole: RoleSchema,
  members: z.array(HouseholdMemberDtoSchema),
});
export type ListHouseholdMembersResponseDto = z.infer<
  typeof ListHouseholdMembersResponseSchema
>;

export const HouseholdMemberUserIdParamsSchema = z.strictObject({
  userId: UuidSchema,
});
export type HouseholdMemberUserIdParamsDto = z.infer<
  typeof HouseholdMemberUserIdParamsSchema
>;

export const ChangeMemberRoleBodySchema = z.strictObject({
  role: RoleSchema,
});
export type ChangeMemberRoleBodyDto = z.infer<
  typeof ChangeMemberRoleBodySchema
>;

export const MemberRoleChangeResponseSchema = z.strictObject({
  workspaceId: UuidSchema,
  userId: UuidSchema,
  previousRole: RoleSchema,
  role: RoleSchema.nullable(),
  epoch: DecimalBigIntStringSchema,
  revokedInviteCount: z.number().int().nonnegative(),
  revokedPatCount: z.number().int().nonnegative(),
});
export type MemberRoleChangeResponseDto = z.infer<
  typeof MemberRoleChangeResponseSchema
>;

export const WorkspaceInviteDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  email: z.string().min(3).max(320),
  role: RoleSchema,
  status: WorkspaceInviteStatusSchema,
  invitedByUserId: UuidSchema,
  acceptedByUserId: UuidSchema.nullable(),
  createdAt: InstantSchema,
  expiresAt: InstantSchema,
  acceptedAt: InstantSchema.nullable(),
  revokedAt: InstantSchema.nullable(),
});
export type WorkspaceInviteDto = z.infer<typeof WorkspaceInviteDtoSchema>;

export const ListWorkspaceInvitesResponseSchema = z.strictObject({
  invites: z.array(WorkspaceInviteDtoSchema),
});
export type ListWorkspaceInvitesResponseDto = z.infer<
  typeof ListWorkspaceInvitesResponseSchema
>;

export const CreateWorkspaceInviteBodySchema = z.strictObject({
  email: z
    .string()
    .trim()
    .min(3, "Recipient email is required")
    .max(320, "Recipient email is too long")
    .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Expected a valid email address")
    .transform((v) => v.toLowerCase()),
  role: RoleSchema,
});
export type CreateWorkspaceInviteBodyDto = z.infer<
  typeof CreateWorkspaceInviteBodySchema
>;

export const CreateWorkspaceInviteResponseSchema = z.strictObject({
  token: z.string().min(32).max(256),
  invite: WorkspaceInviteDtoSchema,
});
export type CreateWorkspaceInviteResponseDto = z.infer<
  typeof CreateWorkspaceInviteResponseSchema
>;

export const WorkspaceInviteIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type WorkspaceInviteIdParamsDto = z.infer<
  typeof WorkspaceInviteIdParamsSchema
>;

export const WorkspaceInviteResponseSchema = z.strictObject({
  invite: WorkspaceInviteDtoSchema,
});
export type WorkspaceInviteResponseDto = z.infer<
  typeof WorkspaceInviteResponseSchema
>;

export const AcceptWorkspaceInviteBodySchema = z.strictObject({
  token: z.string().trim().min(16, "Invite token is required").max(512),
});
export type AcceptWorkspaceInviteBodyDto = z.infer<
  typeof AcceptWorkspaceInviteBodySchema
>;

export const AcceptWorkspaceInviteResponseSchema = z.strictObject({
  workspaceId: UuidSchema,
  workspaceName: z.string().max(120),
  workspaceKind: WorkspaceKindSchema,
  role: RoleSchema,
  epoch: DecimalBigIntStringSchema,
  inviteId: UuidSchema,
});
export type AcceptWorkspaceInviteResponseDto = z.infer<
  typeof AcceptWorkspaceInviteResponseSchema
>;

export const AccountIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type AccountIdParamsDto = z.infer<typeof AccountIdParamsSchema>;

export const AccountCurrencyInputSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, "Expected 3-letter ISO-4217 currency code")
  .transform((value) => value.toUpperCase())
  .refine(
    isControlledCurrency,
    "Expected a supported controlled ISO-4217 currency code",
  );

const MAX_PG_BIGINT_INPUT_CHARS = 32;

function isPgBigIntDecimalString(value: string): boolean {
  if (value.length === 0 || value.length > MAX_PG_BIGINT_INPUT_CHARS) {
    return false;
  }
  try {
    const parsed = BigInt(value);
    return parsed >= PG_BIGINT_MIN && parsed <= PG_BIGINT_MAX;
  } catch {
    return false;
  }
}

export const PgBigIntDecimalInputSchema = z
  .string()
  .trim()
  .max(
    MAX_PG_BIGINT_INPUT_CHARS,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  )
  .regex(/^-?\d+$/, "Expected canonical base-10 integer string")
  .refine(
    isPgBigIntDecimalString,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  )
  .transform((value) => BigInt(value).toString());

export const PositiveRevisionInputSchema = z
  .string()
  .trim()
  .max(
    MAX_PG_BIGINT_INPUT_CHARS,
    "Revision exceeds PostgreSQL signed 64-bit bigint bounds",
  )
  .regex(/^[1-9]\d*$/, "Expected positive base-10 integer revision")
  .refine(
    isPgBigIntDecimalString,
    "Revision exceeds PostgreSQL signed 64-bit bigint bounds",
  );

export const ListAccountsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
  day: DaySchema.optional(),
});
export type ListAccountsQueryDto = z.infer<typeof ListAccountsQuerySchema>;

export const AccountBalanceQuerySchema = z.strictObject({
  day: DaySchema.optional(),
});
export type AccountBalanceQueryDto = z.infer<typeof AccountBalanceQuerySchema>;

export const OpeningStateSchema = z.enum(OPENING_STATES);
export type OpeningStateDto = z.infer<typeof OpeningStateSchema>;

export const OpeningAnchorKnownInputSchema = z.strictObject({
  kind: z.enum(["before", "after", "on"]),
  day: DaySchema,
  minor: PgBigIntDecimalInputSchema,
});
export const OpeningAnchorUnknownInputSchema = z.strictObject({
  kind: z.literal("unknown"),
});
export const OpeningAnchorInputSchema = z.discriminatedUnion("kind", [
  OpeningAnchorKnownInputSchema,
  OpeningAnchorUnknownInputSchema,
]);
export type OpeningAnchorInputDto = z.infer<typeof OpeningAnchorInputSchema>;

export const OpeningSnapshotDtoSchema = z.strictObject({
  state: OpeningStateSchema,
  on: DaySchema,
  minor: DecimalBigIntStringSchema.nullable(),
});
export type OpeningSnapshotDto = z.infer<typeof OpeningSnapshotDtoSchema>;

export const OpeningEquationDtoSchema = z.strictObject({
  currency: CurrencySchema,
  anchorMinor: DecimalBigIntStringSchema.nullable(),
  existingPostedMinor: DecimalBigIntStringSchema,
  newImportMinor: DecimalBigIntStringSchema,
  deltaMinor: DecimalBigIntStringSchema,
  openingMinor: DecimalBigIntStringSchema.nullable(),
});
export type OpeningEquationDto = z.infer<typeof OpeningEquationDtoSchema>;

export const ImportOpeningPreviewModeSchema = z.enum([
  "keep",
  "rebase_backward",
  "before",
  "after",
  "on",
  "unknown",
]);
export type ImportOpeningPreviewModeDto = z.infer<
  typeof ImportOpeningPreviewModeSchema
>;

export const ImportOpeningPreviewDtoSchema = z.strictObject({
  accountRevision: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  mode: ImportOpeningPreviewModeSchema,
  current: OpeningSnapshotDtoSchema,
  proposed: OpeningSnapshotDtoSchema,
  firstEntryDay: DaySchema.nullable(),
  lastEntryDay: DaySchema.nullable(),
  anchorDay: DaySchema.nullable(),
  equation: OpeningEquationDtoSchema,
  changed: z.boolean(),
  requiresAcceptance: z.boolean(),
});
export type ImportOpeningPreviewDto = z.infer<
  typeof ImportOpeningPreviewDtoSchema
>;

export const ImportCommitOpeningResultDtoSchema = z.strictObject({
  accountRevision: DecimalBigIntStringSchema,
  state: OpeningStateSchema,
  on: DaySchema,
  minor: DecimalBigIntStringSchema.nullable(),
  delta: DecimalBigIntStringSchema,
  changed: z.boolean(),
});
export type ImportCommitOpeningResultDto = z.infer<
  typeof ImportCommitOpeningResultDtoSchema
>;

export const AccountOpeningPreviewBodySchema = z.strictObject({
  anchor: OpeningAnchorInputSchema,
});
export type AccountOpeningPreviewBodyDto = z.infer<
  typeof AccountOpeningPreviewBodySchema
>;

export const AccountOpeningPreviewResponseSchema = z.strictObject({
  opening: ImportOpeningPreviewDtoSchema,
});
export type AccountOpeningPreviewResponseDto = z.infer<
  typeof AccountOpeningPreviewResponseSchema
>;

export const CreateAccountBodySchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1, "Account name is required")
      .max(120, "Account name must be at most 120 characters"),
    kind: AccountKindSchema,
    currency: AccountCurrencyInputSchema,
    visibility: AccountVisibilitySchema.optional(),
    parentAccountId: UuidSchema.nullable().optional(),
    openingBalanceMinor: PgBigIntDecimalInputSchema.nullable().optional(),
    openingBalanceOn: DaySchema,
    openingState: OpeningStateSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.openingState === "unknown" &&
      data.openingBalanceMinor !== undefined &&
      data.openingBalanceMinor !== null &&
      data.openingBalanceMinor !== "0"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["openingBalanceMinor"],
        message:
          "Unknown opening state cannot specify a non-zero openingBalanceMinor",
      });
    }
    if (
      data.openingState !== "unknown" &&
      data.openingBalanceMinor === null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["openingBalanceMinor"],
        message:
          "openingBalanceMinor can only be null when openingState is 'unknown'",
      });
    }
  });
export type CreateAccountBodyDto = z.infer<typeof CreateAccountBodySchema>;

export const UpdateAccountBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    name: z
      .string()
      .trim()
      .min(1, "Account name must not be empty")
      .max(120, "Account name must be at most 120 characters")
      .optional(),
    kind: AccountKindSchema.optional(),
    currency: AccountCurrencyInputSchema.optional(),
    parentAccountId: UuidSchema.nullable().optional(),
    openingBalanceMinor: PgBigIntDecimalInputSchema.nullable().optional(),
    openingBalanceOn: DaySchema.optional(),
    openingState: OpeningStateSchema.optional(),
    openingAnchor: OpeningAnchorInputSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const hasUpdate =
      data.name !== undefined ||
      data.kind !== undefined ||
      data.currency !== undefined ||
      data.parentAccountId !== undefined ||
      data.openingBalanceMinor !== undefined ||
      data.openingBalanceOn !== undefined ||
      data.openingState !== undefined ||
      data.openingAnchor !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one account field must be provided",
      });
    }
    if (
      data.openingAnchor !== undefined &&
      (data.openingBalanceMinor !== undefined ||
        data.openingBalanceOn !== undefined ||
        data.openingState !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["openingAnchor"],
        message:
          "openingAnchor cannot be combined with direct openingBalanceMinor, openingBalanceOn, or openingState",
      });
    }
    if (
      data.openingState === "unknown" &&
      data.openingBalanceMinor !== undefined &&
      data.openingBalanceMinor !== null &&
      data.openingBalanceMinor !== "0"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["openingBalanceMinor"],
        message:
          "Unknown opening state cannot specify a non-zero openingBalanceMinor",
      });
    }
    if (data.openingState === "known" && data.openingBalanceMinor === null) {
      ctx.addIssue({
        code: "custom",
        path: ["openingBalanceMinor"],
        message: "Known opening state requires a numeric openingBalanceMinor",
      });
    }
  });
export type UpdateAccountBodyDto = z.infer<typeof UpdateAccountBodySchema>;

export const AccountDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(120),
  kind: AccountKindSchema,
  currency: CurrencySchema,
  parentAccountId: UuidSchema.nullable(),
  openingState: OpeningStateSchema,
  openingBalanceMinor: DecimalBigIntStringSchema.nullable(),
  openingBalanceOn: DaySchema,
  balanceMinor: DecimalBigIntStringSchema.nullable(),
  balanceAsOf: DaySchema,
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type AccountDto = z.infer<typeof AccountDtoSchema>;

export const AccountResponseSchema = z.strictObject({
  account: AccountDtoSchema,
});
export type AccountResponseDto = z.infer<typeof AccountResponseSchema>;

export const ListAccountsResponseSchema = z.strictObject({
  workspaceKind: WorkspaceKindSchema,
  day: DaySchema,
  accounts: z.array(AccountDtoSchema),
});
export type ListAccountsResponseDto = z.infer<typeof ListAccountsResponseSchema>;

export const AccountBalanceResponseSchema = z.strictObject({
  accountId: UuidSchema,
  day: DaySchema,
  minor: DecimalBigIntStringSchema.nullable(),
  currency: CurrencySchema,
  openingState: OpeningStateSchema.optional(),
});
export type AccountBalanceResponseDto = z.infer<
  typeof AccountBalanceResponseSchema
>;

export const CategoryKindSchema = z.enum(CATEGORY_KINDS);
export type CategoryKindDto = z.infer<typeof CategoryKindSchema>;

export const TransactionStatusSchema = z.enum(["posted", "voided"]);
export type TransactionStatusDto = z.infer<typeof TransactionStatusSchema>;

export const PostingKindSchema = z.enum(POSTING_KINDS);
export type PostingKindDto = z.infer<typeof PostingKindSchema>;

export const BalanceAdjustmentPreviewDtoSchema = z.strictObject({
  accountId: UuidSchema,
  accountRevision: DecimalBigIntStringSchema,
  day: DaySchema,
  currency: CurrencySchema,
  beforeMinor: DecimalBigIntStringSchema,
  deltaMinor: DecimalBigIntStringSchema,
  afterMinor: DecimalBigIntStringSchema,
});
export type BalanceAdjustmentPreviewDto = z.infer<
  typeof BalanceAdjustmentPreviewDtoSchema
>;

export const PreviewBalanceAdjustmentBodySchema = z
  .strictObject({
    day: DaySchema,
    deltaMinor: PgBigIntDecimalInputSchema,
    currency: AccountCurrencyInputSchema,
    reason: z
      .string()
      .trim()
      .min(1, "Adjustment reason must not be empty")
      .max(
        MAX_ADJUSTMENT_REASON_LENGTH,
        `Adjustment reason must be at most ${MAX_ADJUSTMENT_REASON_LENGTH} characters`,
      )
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (BigInt(data.deltaMinor) === 0n) {
      ctx.addIssue({
        code: "custom",
        path: ["deltaMinor"],
        message: "Balance adjustment delta must be non-zero",
      });
    }
    if (data.reason !== undefined && detectCardSecretInText(data.reason)) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Adjustment reason must not contain payment card secrets",
      });
    }
  });
export type PreviewBalanceAdjustmentBodyDto = z.infer<
  typeof PreviewBalanceAdjustmentBodySchema
>;

export const PreviewBalanceAdjustmentResponseSchema = z.strictObject({
  preview: BalanceAdjustmentPreviewDtoSchema,
});
export type PreviewBalanceAdjustmentResponseDto = z.infer<
  typeof PreviewBalanceAdjustmentResponseSchema
>;

export const CreateBalanceAdjustmentBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    day: DaySchema,
    deltaMinor: PgBigIntDecimalInputSchema,
    currency: AccountCurrencyInputSchema,
    reason: z
      .string()
      .trim()
      .min(1, "Adjustment reason is required")
      .max(
        MAX_ADJUSTMENT_REASON_LENGTH,
        `Adjustment reason must be at most ${MAX_ADJUSTMENT_REASON_LENGTH} characters`,
      ),
    expectedBeforeMinor: PgBigIntDecimalInputSchema.optional(),
    confirm: z.boolean(),
  })
  .superRefine((data, ctx) => {
    if (BigInt(data.deltaMinor) === 0n) {
      ctx.addIssue({
        code: "custom",
        path: ["deltaMinor"],
        message: "Balance adjustment delta must be non-zero",
      });
    }
    if (detectCardSecretInText(data.reason)) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Adjustment reason must not contain payment card secrets",
      });
    }
  });
export type CreateBalanceAdjustmentBodyDto = z.infer<
  typeof CreateBalanceAdjustmentBodySchema
>;

export const ListCategoriesQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
  kind: CategoryKindSchema.optional(),
});
export type ListCategoriesQueryDto = z.infer<typeof ListCategoriesQuerySchema>;

export const CreateCategoryBodySchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, "Category name is required")
    .max(80, "Category name must be at most 80 characters"),
  kind: CategoryKindSchema.optional(),
  visibility: AccountVisibilitySchema.optional(),
  parentCategoryId: UuidSchema.nullable().optional(),
});
export type CreateCategoryBodyDto = z.infer<typeof CreateCategoryBodySchema>;

export const CategoryDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(80),
  kind: CategoryKindSchema,
  parentCategoryId: UuidSchema.nullable(),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type CategoryDto = z.infer<typeof CategoryDtoSchema>;

export const CategoryResponseSchema = z.strictObject({
  category: CategoryDtoSchema,
});
export type CategoryResponseDto = z.infer<typeof CategoryResponseSchema>;

export const ListCategoriesResponseSchema = z.strictObject({
  categories: z.array(CategoryDtoSchema),
});
export type ListCategoriesResponseDto = z.infer<
  typeof ListCategoriesResponseSchema
>;

export const CategoryIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type CategoryIdParamsDto = z.infer<typeof CategoryIdParamsSchema>;

export const UpdateCategoryBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    name: z
      .string()
      .trim()
      .min(1, "Category name must not be empty")
      .max(80, "Category name must be at most 80 characters")
      .optional(),
    kind: CategoryKindSchema.optional(),
    parentCategoryId: UuidSchema.nullable().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const hasUpdate =
      data.name !== undefined ||
      data.kind !== undefined ||
      data.parentCategoryId !== undefined ||
      data.archived !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one category field must be provided",
      });
    }
  });
export type UpdateCategoryBodyDto = z.infer<typeof UpdateCategoryBodySchema>;

export const TagIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type TagIdParamsDto = z.infer<typeof TagIdParamsSchema>;

export const TagSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string().min(1).max(60),
  color: z.string().min(1).max(32).nullable(),
});
export type TagSummaryDto = z.infer<typeof TagSummaryDtoSchema>;

export const TagDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(60),
  color: z.string().min(1).max(32).nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type TagDto = z.infer<typeof TagDtoSchema>;

export const CreateTagBodySchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, "Tag name is required")
    .max(60, "Tag name must be at most 60 characters"),
  color: z.string().trim().max(32).nullable().optional(),
  visibility: AccountVisibilitySchema.optional(),
});
export type CreateTagBodyDto = z.infer<typeof CreateTagBodySchema>;

export const UpdateTagBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    name: z
      .string()
      .trim()
      .min(1, "Tag name must not be empty")
      .max(60, "Tag name must be at most 60 characters")
      .optional(),
    color: z.string().trim().max(32).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.name === undefined && data.color === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "At least one tag field must be provided",
      });
    }
  });
export type UpdateTagBodyDto = z.infer<typeof UpdateTagBodySchema>;

export const TagResponseSchema = z.strictObject({
  tag: TagDtoSchema,
});
export type TagResponseDto = z.infer<typeof TagResponseSchema>;

export const ListTagsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
});
export type ListTagsQueryDto = z.infer<typeof ListTagsQuerySchema>;

export const ListTagsResponseSchema = z.strictObject({
  tags: z.array(TagDtoSchema),
});
export type ListTagsResponseDto = z.infer<typeof ListTagsResponseSchema>;

export const SetTransactionTagsBodySchema = z.strictObject({
  tagIds: z.array(UuidSchema).max(MAX_TAGS_PER_TRANSACTION),
});
export type SetTransactionTagsBodyDto = z.infer<
  typeof SetTransactionTagsBodySchema
>;

export const RuleIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type RuleIdParamsDto = z.infer<typeof RuleIdParamsSchema>;

export const RuleRegexFieldSchema = z.enum(RULE_REGEX_FIELDS);
export type RuleRegexFieldDto = z.infer<typeof RuleRegexFieldSchema>;

export const RuleFiltersInputSchema = z.strictObject({
  payee: z.string().trim().max(240).nullable().optional(),
  title: z.string().trim().max(512).nullable().optional(),
  accountId: UuidSchema.nullable().optional(),
  minAmountMinor: PgBigIntDecimalInputSchema.nullable().optional(),
  maxAmountMinor: PgBigIntDecimalInputSchema.nullable().optional(),
  regex: z.string().max(4096).nullable().optional(),
  regexField: RuleRegexFieldSchema.nullable().optional(),
});
export type RuleFiltersInputDto = z.infer<typeof RuleFiltersInputSchema>;

export const RuleFiltersDtoSchema = z.strictObject({
  payee: z.string().min(1).max(240).optional(),
  title: z.string().min(1).max(512).optional(),
  accountId: UuidSchema.optional(),
  minAmountMinor: DecimalBigIntStringSchema.optional(),
  maxAmountMinor: DecimalBigIntStringSchema.optional(),
  regex: z.string().min(1).max(MAX_RULE_REGEX_LENGTH).optional(),
  regexField: RuleRegexFieldSchema.optional(),
});
export type RuleFiltersDto = z.infer<typeof RuleFiltersDtoSchema>;

export const ListRulesQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  enabled: z.enum(["true", "false"]).optional(),
  categoryId: UuidSchema.optional(),
});
export type ListRulesQueryDto = z.infer<typeof ListRulesQuerySchema>;

export const CreateRuleBodySchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, "Rule name is required")
    .max(120, "Rule name must be at most 120 characters"),
  priority: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
  filters: RuleFiltersInputSchema,
  categoryId: UuidSchema,
  enabled: z.boolean().optional(),
  visibility: AccountVisibilitySchema.optional(),
});
export type CreateRuleBodyDto = z.infer<typeof CreateRuleBodySchema>;

export const UpdateRuleBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    name: z
      .string()
      .trim()
      .min(1, "Rule name must not be empty")
      .max(120, "Rule name must be at most 120 characters")
      .optional(),
    priority: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
    filters: RuleFiltersInputSchema.optional(),
    categoryId: UuidSchema.optional(),
    enabled: z.boolean().optional(),
    detachFromPack: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const hasUpdate =
      data.name !== undefined ||
      data.priority !== undefined ||
      data.filters !== undefined ||
      data.categoryId !== undefined ||
      data.enabled !== undefined ||
      data.detachFromPack === true;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one rule field must be provided",
      });
    }
  });
export type UpdateRuleBodyDto = z.infer<typeof UpdateRuleBodySchema>;

export const RulePackEntryStateSchema = z.enum(RULE_PACK_ENTRY_STATES);
export type RulePackEntryStateDto = z.infer<typeof RulePackEntryStateSchema>;

export const RulePackOriginDtoSchema = z.strictObject({
  packId: z.string().min(1).max(120),
  packVersion: z.string().min(1).max(64),
  ruleKey: z.string().min(1).max(128),
  categoryKey: z.string().min(1).max(80),
  state: RulePackEntryStateSchema,
});
export type RulePackOriginDto = z.infer<typeof RulePackOriginDtoSchema>;

export const RuleDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  priority: z.number().int(),
  name: z.string().min(1).max(120),
  filters: RuleFiltersDtoSchema,
  categoryId: UuidSchema,
  enabled: z.boolean(),
  sourceFingerprint: z.string().min(1).max(128).nullable(),
  pack: RulePackOriginDtoSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type RuleDto = z.infer<typeof RuleDtoSchema>;

export const RULE_PACK_APPLY_MODES = [
  "install",
  "upgrade",
  "disable",
  "undo",
] as const;
export type RulePackApplyModeDto = (typeof RULE_PACK_APPLY_MODES)[number];
export const RulePackApplyModeSchema = z.enum(RULE_PACK_APPLY_MODES);

export const RulePackIdParamsSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[a-z0-9][a-z0-9._-]*$/i, "Invalid rule pack identifier"),
});
export type RulePackIdParamsDto = z.infer<typeof RulePackIdParamsSchema>;

export const RulePackCategoryMapSchema = z.record(
  z.string().trim().min(1).max(80),
  UuidSchema,
);
export type RulePackCategoryMapDto = z.infer<typeof RulePackCategoryMapSchema>;

export const RulePackDiffItemSchema = z.strictObject({
  ruleKey: z.string().min(1).max(128),
  ruleId: UuidSchema.nullable(),
  categoryKey: z.string().min(1).max(80),
  priority: z.number().int(),
  description: z.string().min(1),
  action: z.enum(["add", "update", "keep", "keep_detached", "disable"]),
  installedVersion: z.string().min(1).max(64).nullable(),
});
export type RulePackDiffItemDto = z.infer<typeof RulePackDiffItemSchema>;

export const RulePackCategoryMappingItemSchema = z.strictObject({
  categoryKey: z.string().min(1).max(80),
  suggestedName: z.string().min(1).max(80),
  existingCategoryId: UuidSchema.nullable(),
  mappedCategoryId: UuidSchema.nullable(),
  action: z.enum(["mapped", "create", "missing"]),
});
export type RulePackCategoryMappingItemDto = z.infer<
  typeof RulePackCategoryMappingItemSchema
>;

export const PreviewRulePackBodySchema = z.strictObject({
  visibility: AccountVisibilitySchema.optional(),
  mode: RulePackApplyModeSchema.optional(),
  batchId: UuidSchema.optional(),
  categoryMap: RulePackCategoryMapSchema.optional(),
  createMissingCategories: z.boolean().optional(),
  locale: LocaleIdSchema.optional(),
});
export type PreviewRulePackBodyDto = z.infer<typeof PreviewRulePackBodySchema>;

export const PreviewRulePackResponseSchema = z.strictObject({
  packId: z.string().min(1).max(120),
  packVersion: z.string().min(1).max(64),
  country: CountryCodeSchema,
  visibility: AccountVisibilitySchema,
  mode: RulePackApplyModeSchema,
  installedVersion: z.string().min(1).max(64).nullable(),
  status: z.enum(["not_installed", "active", "disabled", "partial"]),
  trial: z.strictObject({
    eligible: z.number().int().nonnegative(),
    matched: z.number().int().nonnegative(),
    remaining: z.number().int().nonnegative(),
  }),
  diff: z.strictObject({
    toAdd: z.number().int().nonnegative(),
    toUpdate: z.number().int().nonnegative(),
    toKeep: z.number().int().nonnegative(),
    toKeepDetached: z.number().int().nonnegative(),
    toDisable: z.number().int().nonnegative(),
    undoableTransactions: z.number().int().nonnegative(),
    protectedTransactions: z.number().int().nonnegative(),
    items: z.array(RulePackDiffItemSchema),
  }),
  categories: z.array(RulePackCategoryMappingItemSchema),
  missingCategoryKeys: z.array(z.string().min(1).max(80)),
});
export type PreviewRulePackResponseDto = z.infer<
  typeof PreviewRulePackResponseSchema
>;

export const ApplyRulePackBodySchema = z.strictObject({
  mode: RulePackApplyModeSchema,
  visibility: AccountVisibilitySchema.optional(),
  expectedVersion: z.string().trim().min(1).max(64).optional(),
  categoryMap: RulePackCategoryMapSchema.optional(),
  createMissingCategories: z.boolean().optional(),
  locale: LocaleIdSchema.optional(),
  confirmUndo: z.boolean().optional(),
  applyToUncategorized: z.boolean().optional(),
});
export type ApplyRulePackBodyDto = z.infer<typeof ApplyRulePackBodySchema>;

export const ApplyRulePackResponseSchema = z.strictObject({
  packId: z.string().min(1).max(120),
  packVersion: z.string().min(1).max(64),
  mode: RulePackApplyModeSchema,
  visibility: AccountVisibilitySchema,
  added: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  kept: z.number().int().nonnegative(),
  disabled: z.number().int().nonnegative(),
  undone: z.number().int().nonnegative(),
  categorized: z.number().int().nonnegative(),
  createdCategories: z.array(
    z.strictObject({
      categoryKey: z.string().min(1).max(80),
      categoryId: UuidSchema,
      name: z.string().min(1).max(80),
    }),
  ),
  diff: z.strictObject({
    toAdd: z.number().int().nonnegative(),
    toUpdate: z.number().int().nonnegative(),
    toKeep: z.number().int().nonnegative(),
    toKeepDetached: z.number().int().nonnegative(),
    toDisable: z.number().int().nonnegative(),
  }),
});
export type ApplyRulePackResponseDto = z.infer<
  typeof ApplyRulePackResponseSchema
>;

export const RuleResponseSchema = z.strictObject({
  rule: RuleDtoSchema,
});
export type RuleResponseDto = z.infer<typeof RuleResponseSchema>;

export const ListRulesResponseSchema = z.strictObject({
  rules: z.array(RuleDtoSchema),
});
export type ListRulesResponseDto = z.infer<typeof ListRulesResponseSchema>;

export const LearnPreviewBodySchema = z.strictObject({
  transactionId: UuidSchema,
  categoryId: UuidSchema,
  view: ViewSchema.optional(),
});
export type LearnPreviewBodyDto = z.infer<typeof LearnPreviewBodySchema>;

export const LearnPreviewDtoSchema = z.strictObject({
  transactionId: UuidSchema,
  categoryId: UuidSchema,
  sourceFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  suggestedName: z.string().min(1).max(120),
  filters: RuleFiltersDtoSchema,
  matchingTransactionCount: z.number().int().nonnegative(),
  uncategorizedMatchingCount: z.number().int().nonnegative(),
  action: z.enum(["create", "update"]),
  existingRuleId: UuidSchema.nullable(),
  existingRuleCategoryId: UuidSchema.nullable(),
});
export type LearnPreviewDto = z.infer<typeof LearnPreviewDtoSchema>;

export const LearnPreviewResponseSchema = z.strictObject({
  preview: LearnPreviewDtoSchema,
});
export type LearnPreviewResponseDto = z.infer<typeof LearnPreviewResponseSchema>;

export const LearnRuleBodySchema = z.strictObject({
  transactionId: UuidSchema,
  categoryId: UuidSchema,
  name: z
    .string()
    .trim()
    .min(1, "Rule name must not be empty")
    .max(120, "Rule name must be at most 120 characters")
    .optional(),
  priority: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
});
export type LearnRuleBodyDto = z.infer<typeof LearnRuleBodySchema>;

export const LearnRuleResponseSchema = z.strictObject({
  rule: RuleDtoSchema,
  action: z.enum(["created", "updated", "unchanged"]),
});
export type LearnRuleResponseDto = z.infer<typeof LearnRuleResponseSchema>;

export const NoContentResponseSchema = z.null();

export const TransactionIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type TransactionIdParamsDto = z.infer<typeof TransactionIdParamsSchema>;

export const SplitPartInputSchema = z.strictObject({
  categoryId: UuidSchema,
  amountMinor: PgBigIntDecimalInputSchema,
  note: z.string().trim().max(240).nullable().optional(),
});
export type SplitPartInputDto = z.infer<typeof SplitPartInputSchema>;

export const SplitDtoSchema = z.strictObject({
  id: UuidSchema,
  transactionId: UuidSchema,
  position: z.number().int().nonnegative(),
  categoryId: UuidSchema,
  amountMinor: DecimalBigIntStringSchema,
  baseAmountMinor: DecimalBigIntStringSchema,
  note: z.string().max(240).nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type SplitDto = z.infer<typeof SplitDtoSchema>;

export const INBOX_BOOKING_RECONCILIATION_STATES = [
  "awaiting_bank",
  "matched",
  "review_required",
] as const;
export type InboxBookingReconciliationStateDto =
  (typeof INBOX_BOOKING_RECONCILIATION_STATES)[number];
export const InboxBookingReconciliationStateSchema = z.enum(
  INBOX_BOOKING_RECONCILIATION_STATES,
);

export const TransactionDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  accountId: UuidSchema,
  bookedOn: DaySchema,
  occurredOn: DaySchema.nullable(),
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  baseAmountMinor: DecimalBigIntStringSchema.nullable(),
  baseCurrency: CurrencySchema.nullable(),
  fxSnapshotId: UuidSchema.nullable(),
  payee: z.string().max(240),
  title: z.string().max(512),
  categoryId: UuidSchema.nullable(),
  paymentMethodId: UuidSchema.nullable(),
  source: z.string().min(1).max(64),
  sourceId: z.string().min(1).max(256).nullable(),
  fingerprint: z.string().min(1).max(128).nullable(),
  status: TransactionStatusSchema,
  voidedAt: InstantSchema.nullable(),
  taxDeductiblePctBps: z.number().int().min(0).max(10000).nullable(),
  costCenter: z.string().max(120).nullable(),
  postingKind: PostingKindSchema,
  adjustmentReason: z.string().min(1).max(MAX_ADJUSTMENT_REASON_LENGTH).nullable(),
  ownerTransfer: z.boolean(),
  inboxReconciliationState: InboxBookingReconciliationStateSchema.nullable().optional(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  splits: z.array(SplitDtoSchema),
  tags: z.array(TagSummaryDtoSchema),
});
export type TransactionDto = z.infer<typeof TransactionDtoSchema>;

export const CreateBalanceAdjustmentResponseSchema = z.strictObject({
  preview: BalanceAdjustmentPreviewDtoSchema,
  transaction: TransactionDtoSchema,
  account: AccountDtoSchema,
});
export type CreateBalanceAdjustmentResponseDto = z.infer<
  typeof CreateBalanceAdjustmentResponseSchema
>;

export const ListTransactionsQuerySchema = z.strictObject({
  limit: z
    .string()
    .regex(/^(?:[1-9]\d?|100)$/, "limit must be an integer between 1 and 100")
    .optional(),
  cursor: z.string().trim().min(1).max(512).optional(),
  id: UuidSchema.optional(),
  view: ViewSchema.optional(),
  q: z.string().trim().min(1).max(200).optional(),
  accountId: UuidSchema.optional(),
  categoryId: UuidSchema.optional(),
  paymentMethodId: UuidSchema.optional(),
  uncategorized: z.enum(["true", "false"]).optional(),
  direction: z.enum(["inflow", "outflow"]).optional(),
  postingKind: PostingKindSchema.optional(),
  tagId: UuidSchema.optional(),
  from: DaySchema.optional(),
  to: DaySchema.optional(),
  includeVoided: z.enum(["true", "false"]).optional(),
});
export type ListTransactionsQueryDto = z.infer<
  typeof ListTransactionsQuerySchema
>;

export const CreateTransactionBodySchema = z
  .strictObject({
    accountId: UuidSchema,
    bookedOn: DaySchema,
    occurredOn: DaySchema.nullable().optional(),
    amountMinor: PgBigIntDecimalInputSchema,
    payee: z.string().trim().max(240).optional(),
    title: z.string().trim().max(512).optional(),
    categoryId: UuidSchema.nullable().optional(),
    paymentMethodId: UuidSchema.nullable().optional(),
    splits: z.array(SplitPartInputSchema).min(1).max(MAX_SPLIT_PARTS).optional(),
    source: z.string().trim().min(1).max(64).optional(),
    sourceId: z.string().trim().min(1).max(256).nullable().optional(),
    fingerprint: z.string().trim().min(1).max(128).nullable().optional(),
    taxDeductiblePctBps: z.number().int().min(0).max(10000).nullable().optional(),
    costCenter: z.string().trim().max(120).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.source === "balance_adjustment") {
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message:
          "source 'balance_adjustment' is reserved for POST /accounts/:id/adjustments",
      });
    }
    if (
      data.categoryId !== undefined &&
      data.categoryId !== null &&
      data.splits !== undefined
    ) {
      if (
        data.splits.length > 1 ||
        data.splits[0]?.categoryId !== data.categoryId
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["categoryId"],
          message:
            "categoryId cannot conflict with splits; provide either categoryId or splits",
        });
      }
    }
  });
export type CreateTransactionBodyDto = z.infer<
  typeof CreateTransactionBodySchema
>;

export const UpdateTransactionBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    bookedOn: DaySchema.optional(),
    occurredOn: DaySchema.nullable().optional(),
    amountMinor: PgBigIntDecimalInputSchema.optional(),
    payee: z.string().trim().max(240).optional(),
    title: z.string().trim().max(512).optional(),
    categoryId: UuidSchema.nullable().optional(),
    paymentMethodId: UuidSchema.nullable().optional(),
    splits: z.array(SplitPartInputSchema).min(1).max(MAX_SPLIT_PARTS).optional(),
    taxDeductiblePctBps: z.number().int().min(0).max(10000).nullable().optional(),
    costCenter: z.string().trim().max(120).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const hasUpdate =
      data.bookedOn !== undefined ||
      data.occurredOn !== undefined ||
      data.amountMinor !== undefined ||
      data.payee !== undefined ||
      data.title !== undefined ||
      data.categoryId !== undefined ||
      data.paymentMethodId !== undefined ||
      data.splits !== undefined ||
      data.taxDeductiblePctBps !== undefined ||
      data.costCenter !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one transaction field must be provided",
      });
    }
    if (
      data.categoryId !== undefined &&
      data.categoryId !== null &&
      data.splits !== undefined &&
      (data.splits.length > 1 || data.splits[0]?.categoryId !== data.categoryId)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["categoryId"],
        message:
          "categoryId cannot conflict with splits; provide either categoryId or splits",
      });
    }
  });
export type UpdateTransactionBodyDto = z.infer<
  typeof UpdateTransactionBodySchema
>;

export const SplitTransactionBodySchema = z.strictObject({
  revision: PositiveRevisionInputSchema,
  parts: z.array(SplitPartInputSchema).min(1).max(MAX_SPLIT_PARTS),
});
export type SplitTransactionBodyDto = z.infer<
  typeof SplitTransactionBodySchema
>;

export const VoidTransactionBodySchema = z.strictObject({
  revision: PositiveRevisionInputSchema,
});
export type VoidTransactionBodyDto = z.infer<typeof VoidTransactionBodySchema>;

export const TransactionResponseSchema = z.strictObject({
  transaction: TransactionDtoSchema,
});
export type TransactionResponseDto = z.infer<typeof TransactionResponseSchema>;

export const ListTransactionsResponseSchema = z.strictObject({
  workspaceKind: WorkspaceKindSchema,
  baseCurrency: CurrencySchema,
  day: DaySchema,
  transactions: z.array(TransactionDtoSchema),
  nextCursor: z.string().min(1).max(512).nullable(),
});
export type ListTransactionsResponseDto = z.infer<
  typeof ListTransactionsResponseSchema
>;

export const MAX_HTTP_RECONCILE_ROWS = Math.min(5000, MAX_RECONCILE_ROWS);

export const ReconcileDecisionSchema = z.enum(RECONCILE_DECISIONS);
export type ReconcileDecisionDto = z.infer<typeof ReconcileDecisionSchema>;

export const TransferPairStatusSchema = z.enum(TRANSFER_PAIR_STATUSES);
export type TransferPairStatusDto = z.infer<typeof TransferPairStatusSchema>;

export const ReconcileBankRowInputSchema = z.strictObject({
  sourceId: z.string().trim().min(1).max(256).nullable().optional(),
  bookedOn: DaySchema,
  occurredOn: DaySchema.nullable().optional(),
  amountMinor: PgBigIntDecimalInputSchema,
  currency: AccountCurrencyInputSchema,
  payee: z.string().trim().max(240).optional(),
  title: z.string().trim().max(512).optional(),
});
export type ReconcileBankRowInputDto = z.infer<
  typeof ReconcileBankRowInputSchema
>;

export const ReconcileResolutionInputSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative().max(MAX_HTTP_RECONCILE_ROWS - 1),
  action: z.enum(["import", "skip"]),
});
export type ReconcileResolutionInputDto = z.infer<
  typeof ReconcileResolutionInputSchema
>;

export const PreviewReconcileBodySchema = z.strictObject({
  accountId: UuidSchema,
  rows: z.array(ReconcileBankRowInputSchema).max(MAX_HTTP_RECONCILE_ROWS),
  batchId: UuidSchema.nullable().optional(),
  resolutions: z
    .array(ReconcileResolutionInputSchema)
    .max(MAX_HTTP_RECONCILE_ROWS)
    .optional(),
});
export type PreviewReconcileBodyDto = z.infer<typeof PreviewReconcileBodySchema>;

export const CommitReconcileBodySchema = z.strictObject({
  accountId: UuidSchema,
  rows: z.array(ReconcileBankRowInputSchema).max(MAX_HTTP_RECONCILE_ROWS),
  source: z.string().trim().min(1).max(64).optional(),
  batchId: UuidSchema.nullable().optional(),
  resolutions: z
    .array(ReconcileResolutionInputSchema)
    .max(MAX_HTTP_RECONCILE_ROWS)
    .optional(),
  onConflict: z.enum(["hold", "throw"]).optional(),
  detectTransfers: z.boolean().optional(),
});
export type CommitReconcileBodyDto = z.infer<typeof CommitReconcileBodySchema>;

export const ReconcileRowDecisionDtoSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  sourceId: z.string().min(1).max(256).nullable(),
  decision: ReconcileDecisionSchema,
  transactionId: UuidSchema.nullable(),
  reason: z.string().min(1).max(64).nullable(),
  conflictCandidateIds: z.array(UuidSchema),
});
export type ReconcileRowDecisionDto = z.infer<
  typeof ReconcileRowDecisionDtoSchema
>;

export const TransferPairDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  leftTransactionId: UuidSchema,
  rightTransactionId: UuidSchema,
  leftAccountId: UuidSchema,
  rightAccountId: UuidSchema,
  leftBookedOn: DaySchema,
  rightBookedOn: DaySchema,
  leftAmountMinor: DecimalBigIntStringSchema,
  rightAmountMinor: DecimalBigIntStringSchema,
  leftCurrency: CurrencySchema,
  rightCurrency: CurrencySchema,
  status: TransferPairStatusSchema,
  feeMinor: DecimalBigIntStringSchema.nullable().describe(
    "Transfer fee in workspace base currency minor units (base-10 bigint string)",
  ),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type TransferPairDto = z.infer<typeof TransferPairDtoSchema>;

export const ReconcileResponseSchema = z.strictObject({
  accountId: UuidSchema,
  batchId: UuidSchema.nullable(),
  decisions: z.array(ReconcileRowDecisionDtoSchema),
  postedIds: z.array(UuidSchema),
  duplicateIds: z.array(UuidSchema),
  conflictCount: z.number().int().nonnegative(),
  transferPairs: z.array(TransferPairDtoSchema),
});
export type ReconcileResponseDto = z.infer<typeof ReconcileResponseSchema>;

export const TransferPairIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type TransferPairIdParamsDto = z.infer<typeof TransferPairIdParamsSchema>;

export const ListTransfersQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  status: TransferPairStatusSchema.optional(),
  accountId: UuidSchema.optional(),
});
export type ListTransfersQueryDto = z.infer<typeof ListTransfersQuerySchema>;

export const PairTransferBodySchema = z.strictObject({
  leftTransactionId: UuidSchema,
  rightTransactionId: UuidSchema,
  feeMinor: PgBigIntDecimalInputSchema.nullable()
    .optional()
    .describe(
      "Optional explicit transfer fee in workspace base currency minor units",
    ),
});
export type PairTransferBodyDto = z.infer<typeof PairTransferBodySchema>;

export const ConfirmTransferPairBodySchema = z.strictObject({
  revision: PositiveRevisionInputSchema,
  feeMinor: PgBigIntDecimalInputSchema.nullable()
    .optional()
    .describe(
      "Optional updated transfer fee in workspace base currency minor units",
    ),
});
export type ConfirmTransferPairBodyDto = z.infer<
  typeof ConfirmTransferPairBodySchema
>;

export const UnpairTransferBodySchema = z.strictObject({
  revision: PositiveRevisionInputSchema,
});
export type UnpairTransferBodyDto = z.infer<typeof UnpairTransferBodySchema>;

export const TransferPairResponseSchema = z.strictObject({
  transfer: TransferPairDtoSchema,
});
export type TransferPairResponseDto = z.infer<typeof TransferPairResponseSchema>;

export const ListTransfersResponseSchema = z.strictObject({
  transfers: z.array(TransferPairDtoSchema),
});
export type ListTransfersResponseDto = z.infer<
  typeof ListTransfersResponseSchema
>;

export const IMPORT_FORMATS = [
  "csv",
  "xlsx",
  "mt940",
  "camt053",
  "ofx",
] as const;
export type ImportFormatDto = (typeof IMPORT_FORMATS)[number];
export const ImportFormatSchema = z.enum(IMPORT_FORMATS);

export const IMPORT_REQUEST_FORMATS = [
  "auto",
  "csv",
  "xlsx",
  "mt940",
  "camt053",
  "ofx",
] as const;
export type ImportRequestFormatDto = (typeof IMPORT_REQUEST_FORMATS)[number];
export const ImportRequestFormatSchema = z.enum(IMPORT_REQUEST_FORMATS);

export const IMPORT_ENCODINGS = [
  "auto",
  "utf-8",
  "windows-1250",
  "cp1250",
  "iso-8859-2",
] as const;
export type ImportEncodingDto = (typeof IMPORT_ENCODINGS)[number];
export const ImportEncodingSchema = z.enum(IMPORT_ENCODINGS);

export const CSV_DELIMITERS = [",", ";", "\t", "|"] as const;
export type CsvDelimiterDto = (typeof CSV_DELIMITERS)[number];
export const CsvDelimiterSchema = z.enum(CSV_DELIMITERS);

export const IMPORT_BATCH_STATUSES = [
  "preview",
  "committed",
  "expired",
  "failed",
  "reversed",
  "partially_reversed",
] as const;
export type ImportBatchStatusDto = (typeof IMPORT_BATCH_STATUSES)[number];
export const ImportBatchStatusSchema = z.enum(IMPORT_BATCH_STATUSES);

export const IMPORT_ROW_DECISIONS = [
  "import",
  "duplicate",
  "conflict",
  "skip",
  "error",
] as const;
export type ImportRowDecisionDto = (typeof IMPORT_ROW_DECISIONS)[number];
export const ImportRowDecisionSchema = z.enum(IMPORT_ROW_DECISIONS);

export const MAPPING_TEMPLATE_FORMATS = ["csv", "xlsx"] as const;
export type MappingTemplateFormatDto = (typeof MAPPING_TEMPLATE_FORMATS)[number];
export const MappingTemplateFormatSchema = z.enum(MAPPING_TEMPLATE_FORMATS);

export const MAPPING_AMOUNT_MODES = [
  "signed",
  "debit_credit",
  "dc_indicator",
] as const;
export const MappingAmountModeSchema = z.enum(MAPPING_AMOUNT_MODES);

export const MAPPING_DECIMAL_SEPARATORS = [".", ",", "auto"] as const;
export const MappingDecimalSeparatorSchema = z.enum(MAPPING_DECIMAL_SEPARATORS);

export const MAPPING_SIGN_CONVENTIONS = ["normal", "inverted"] as const;
export const MappingSignConventionSchema = z.enum(MAPPING_SIGN_CONVENTIONS);

export const MAPPING_DATE_FORMATS = [
  "auto",
  "YYYY-MM-DD",
  "DD.MM.YYYY",
  "DD-MM-YYYY",
  "DD/MM/YYYY",
  "MM/DD/YYYY",
  "YYYY/MM/DD",
  "YYYYMMDD",
] as const;
export const MappingDateFormatSchema = z.enum(MAPPING_DATE_FORMATS);

const ColumnIndexSchema = z.number().int().min(0).max(99);
const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "Expected 64-character lowercase SHA-256 hex digest");

export const MappingColumnsSchema = z.strictObject({
  booked: ColumnIndexSchema,
  occurred: ColumnIndexSchema.nullable().optional(),
  payee: ColumnIndexSchema.nullable().optional(),
  title: ColumnIndexSchema.nullable().optional(),
  sourceId: ColumnIndexSchema.nullable().optional(),
  currency: ColumnIndexSchema.nullable().optional(),
  amount: ColumnIndexSchema.nullable().optional(),
  debit: ColumnIndexSchema.nullable().optional(),
  credit: ColumnIndexSchema.nullable().optional(),
  dcIndicator: ColumnIndexSchema.nullable().optional(),
});

export const MappingConfigSchema = z
  .strictObject({
    delimiter: CsvDelimiterSchema.optional(),
    headerRowIndex: z.number().int().min(-1).max(500),
    firstDataRowIndex: z.number().int().min(0).max(501).optional(),
    columns: MappingColumnsSchema,
    amountMode: MappingAmountModeSchema,
    decimalSeparator: MappingDecimalSeparatorSchema,
    signConvention: MappingSignConventionSchema.optional(),
    debitTokens: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
    creditTokens: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
    dateFormat: MappingDateFormatSchema,
    defaultCurrency: AccountCurrencyInputSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.firstDataRowIndex !== undefined &&
      data.firstDataRowIndex <= data.headerRowIndex
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["firstDataRowIndex"],
        message: "firstDataRowIndex must be greater than headerRowIndex",
      });
    }
    const hasCurrencyCol =
      data.columns.currency !== undefined && data.columns.currency !== null;
    if (!hasCurrencyCol && !data.defaultCurrency) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultCurrency"],
        message: "Either columns.currency or defaultCurrency must be provided",
      });
    }
    if (data.amountMode === "signed") {
      if (data.columns.amount === undefined || data.columns.amount === null) {
        ctx.addIssue({
          code: "custom",
          path: ["columns", "amount"],
          message: "columns.amount is required when amountMode is 'signed'",
        });
      }
    } else if (data.amountMode === "debit_credit") {
      if (data.columns.debit === undefined || data.columns.debit === null) {
        ctx.addIssue({
          code: "custom",
          path: ["columns", "debit"],
          message: "columns.debit is required when amountMode is 'debit_credit'",
        });
      }
      if (data.columns.credit === undefined || data.columns.credit === null) {
        ctx.addIssue({
          code: "custom",
          path: ["columns", "credit"],
          message:
            "columns.credit is required when amountMode is 'debit_credit'",
        });
      }
    } else if (data.amountMode === "dc_indicator") {
      if (data.columns.amount === undefined || data.columns.amount === null) {
        ctx.addIssue({
          code: "custom",
          path: ["columns", "amount"],
          message:
            "columns.amount is required when amountMode is 'dc_indicator'",
        });
      }
      if (
        data.columns.dcIndicator === undefined ||
        data.columns.dcIndicator === null
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["columns", "dcIndicator"],
          message:
            "columns.dcIndicator is required when amountMode is 'dc_indicator'",
        });
      }
    }
  });
export type MappingConfigDto = z.infer<typeof MappingConfigSchema>;

export const MappingConfigOutputSchema = z.strictObject({
  delimiter: CsvDelimiterSchema.optional(),
  headerRowIndex: z.number().int().min(-1).max(500),
  firstDataRowIndex: z.number().int().min(0).max(501).optional(),
  columns: MappingColumnsSchema,
  amountMode: MappingAmountModeSchema,
  decimalSeparator: MappingDecimalSeparatorSchema,
  signConvention: MappingSignConventionSchema.optional(),
  debitTokens: z.array(z.string().min(1).max(32)).max(20).optional(),
  creditTokens: z.array(z.string().min(1).max(32)).max(20).optional(),
  dateFormat: MappingDateFormatSchema,
  defaultCurrency: CurrencySchema.optional(),
});
export type MappingConfigOutputDto = z.infer<typeof MappingConfigOutputSchema>;

export const ImportParserInfoDtoSchema = z.strictObject({
  id: z.string().min(1).max(120),
  version: z.string().min(1).max(32),
  bankName: z.string().min(1).max(120),
  exportVersion: z.string().min(1).max(120),
  verifiedOnRealSample: z.boolean(),
});
export type ImportParserInfoDto = z.infer<typeof ImportParserInfoDtoSchema>;

export const ListImportParsersResponseSchema = z.strictObject({
  parsers: z.array(ImportParserInfoDtoSchema),
});
export type ListImportParsersResponseDto = z.infer<
  typeof ListImportParsersResponseSchema
>;

export const ImportStatementPeriodInputSchema = z
  .strictObject({
    fromDay: DaySchema,
    toDay: DaySchema,
    closingMinor: DecimalBigIntStringSchema.nullable().optional(),
    confirmed: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.fromDay > val.toDay) {
      ctx.addIssue({
        code: "custom",
        path: ["toDay"],
        message: "statementPeriod.fromDay must be on or before statementPeriod.toDay",
      });
    }
  });
export type ImportStatementPeriodInputDto = z.infer<
  typeof ImportStatementPeriodInputSchema
>;

export const SuggestedStatementPeriodDtoSchema = z.strictObject({
  fromDay: DaySchema,
  toDay: DaySchema,
  closingMinor: DecimalBigIntStringSchema.nullable(),
  source: z.enum(["statement_header", "user_declared"]),
});
export type SuggestedStatementPeriodDto = z.infer<
  typeof SuggestedStatementPeriodDtoSchema
>;

export const StatementCoverageDtoSchema = z.strictObject({
  id: UuidSchema,
  accountId: UuidSchema,
  batchId: UuidSchema,
  fromDay: DaySchema,
  toDay: DaySchema,
  confirmed: z.boolean(),
  closingMinor: DecimalBigIntStringSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type StatementCoverageDto = z.infer<typeof StatementCoverageDtoSchema>;

export const ImportPreviewBodySchema = z.strictObject({
  accountId: UuidSchema,
  fileBase64: z.string().min(1).max(20_000_000),
  format: ImportRequestFormatSchema.optional(),
  encoding: ImportEncodingSchema.optional(),
  parserId: z.string().trim().min(1).max(120).optional(),
  templateId: UuidSchema.optional(),
  mapping: MappingConfigSchema.optional(),
  delimiter: CsvDelimiterSchema.optional(),
  openingAnchor: OpeningAnchorInputSchema.optional(),
  statementPeriod: ImportStatementPeriodInputSchema.optional(),
  restoreRowIndices: z
    .array(z.number().int().nonnegative())
    .max(10_000)
    .optional(),
});
export type ImportPreviewBodyDto = z.infer<typeof ImportPreviewBodySchema>;

export const ImportBatchDtoSchema = z.strictObject({
  id: UuidSchema,
  accountId: UuidSchema,
  format: ImportFormatSchema,
  parserId: z.string().min(1).max(120).nullable(),
  inputHash: Sha256HexSchema,
  status: ImportBatchStatusSchema,
  rowCount: z.number().int().nonnegative(),
  expiresAt: InstantSchema,
  committedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ImportBatchDto = z.infer<typeof ImportBatchDtoSchema>;

export const VOIDED_SOURCE_REJECTION_REASONS = [
  "MANUAL_VOID_NOT_PROVEN",
  "ACCOUNT_MISMATCH",
  "CURRENCY_MISMATCH",
  "BOOKED_DATE_MISMATCH",
  "AMOUNT_MISMATCH",
  "FINGERPRINT_MISMATCH",
  "REVISION_MISMATCH",
  "HAS_BLOCKERS",
  "SOURCE_ID_MISMATCH",
  "NOT_VOIDED",
  "DUPLICATE_IN_BATCH",
] as const;
export type VoidedSourceRejectionReasonDto =
  (typeof VOIDED_SOURCE_REJECTION_REASONS)[number];
export const VoidedSourceRejectionReasonSchema = z.enum(
  VOIDED_SOURCE_REJECTION_REASONS,
);

export const ImportVoidedSourceProposalDtoSchema = z.strictObject({
  transactionId: UuidSchema,
  sourceId: z.string().min(1).max(256),
  currentRevision: DecimalBigIntStringSchema,
  eligible: z.boolean(),
  effectId: UuidSchema.nullable(),
  expectedRevision: DecimalBigIntStringSchema.nullable(),
  previousBatchId: UuidSchema.nullable(),
  previousReversalId: UuidSchema.nullable(),
  rejectionReason: VoidedSourceRejectionReasonSchema.nullable(),
  blockerReasons: z.array(z.string().min(1).max(64)),
});
export type ImportVoidedSourceProposalDto = z.infer<
  typeof ImportVoidedSourceProposalDtoSchema
>;

export const ImportPreviewRowDtoSchema = z.strictObject({
  rowId: UuidSchema,
  rowIndex: z.number().int().nonnegative(),
  gridRowIndex: z.number().int().nonnegative().nullable(),
  decision: ImportRowDecisionSchema,
  errorCode: z.string().min(1).max(128).nullable(),
  reason: z.string().min(1).max(64).nullable(),
  bookedOn: DaySchema.nullable(),
  occurredOn: DaySchema.nullable(),
  amountMinor: DecimalBigIntStringSchema.nullable(),
  currency: CurrencySchema.nullable(),
  payee: z.string().max(240),
  title: z.string().max(512),
  sourceId: z.string().min(1).max(256).nullable(),
  fingerprint: z.string().min(1).max(128),
  transactionId: UuidSchema.nullable(),
  conflictCandidateIds: z.array(UuidSchema),
  voidedSource: ImportVoidedSourceProposalDtoSchema.nullable(),
});
export type ImportPreviewRowDto = z.infer<typeof ImportPreviewRowDtoSchema>;

export const ImportRowErrorDtoSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  gridRowIndex: z.number().int().nonnegative().nullable(),
  code: z.string().min(1).max(128),
  message: z.string().min(1).max(512),
  rawRow: z.array(z.string()),
});
export type ImportRowErrorDto = z.infer<typeof ImportRowErrorDtoSchema>;

export const ImportPreviewNeedsMappingResponseSchema = z.strictObject({
  status: z.literal("needs_mapping"),
  detectedFormat: MappingTemplateFormatSchema,
  inputHash: Sha256HexSchema,
  sampleRows: z.array(z.array(z.string())),
  detectedColumns: z.array(z.string()),
  suggestedDelimiter: CsvDelimiterSchema.nullable(),
  availableParsers: z.array(ImportParserInfoDtoSchema),
});
export type ImportPreviewNeedsMappingResponseDto = z.infer<
  typeof ImportPreviewNeedsMappingResponseSchema
>;

export const ImportPreviewReadyResponseSchema = z.strictObject({
  status: z.literal("ready"),
  batch: ImportBatchDtoSchema,
  parserMeta: ImportParserInfoDtoSchema.nullable(),
  summary: z.strictObject({
    totalRows: z.number().int().nonnegative(),
    importCount: z.number().int().nonnegative(),
    duplicateCount: z.number().int().nonnegative(),
    conflictCount: z.number().int().nonnegative(),
    voidedConflictCount: z.number().int().nonnegative(),
    restorableCount: z.number().int().nonnegative(),
    skipCount: z.number().int().nonnegative(),
    errorCount: z.number().int().nonnegative(),
    skippedSourceRows: z.number().int().nonnegative(),
    sumsByCurrency: z.record(CurrencySchema, DecimalBigIntStringSchema),
  }),
  rows: z.array(ImportPreviewRowDtoSchema),
  rowErrors: z.array(ImportRowErrorDtoSchema),
  opening: ImportOpeningPreviewDtoSchema,
  suggestedStatementPeriod: SuggestedStatementPeriodDtoSchema.nullable().optional(),
});
export type ImportPreviewReadyResponseDto = z.infer<
  typeof ImportPreviewReadyResponseSchema
>;

export const ImportPreviewResponseSchema = z.discriminatedUnion("status", [
  ImportPreviewNeedsMappingResponseSchema,
  ImportPreviewReadyResponseSchema,
]);
export type ImportPreviewResponseDto = z.infer<
  typeof ImportPreviewResponseSchema
>;

export const ImportBatchIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type ImportBatchIdParamsDto = z.infer<typeof ImportBatchIdParamsSchema>;

export const ImportCommitRestoreItemSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  effectId: UuidSchema,
  expectedRevision: PositiveRevisionInputSchema,
});
export type ImportCommitRestoreItemDto = z.infer<
  typeof ImportCommitRestoreItemSchema
>;

export const ImportCommitBodySchema = z.strictObject({
  revision: PositiveRevisionInputSchema,
  inputHash: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{64}$/, "Expected 64-character SHA-256 hex digest"),
  resolutions: z
    .record(z.string().regex(/^\d+$/), z.enum(["import", "skip"]))
    .optional(),
  restores: z.array(ImportCommitRestoreItemSchema).max(10_000).optional(),
  skipErrors: z.boolean().optional(),
  openingAnchor: OpeningAnchorInputSchema.optional(),
  expectedAccountRevision: PositiveRevisionInputSchema.optional(),
  expectedOpening: OpeningSnapshotDtoSchema.optional(),
  acceptOpeningChange: z.boolean().optional(),
  statementPeriod: ImportStatementPeriodInputSchema.optional(),
});
export type ImportCommitBodyDto = z.infer<typeof ImportCommitBodySchema>;

export const ImportCommitResponseSchema = z.strictObject({
  batch: ImportBatchDtoSchema,
  postedIds: z.array(UuidSchema),
  postedCount: z.number().int().nonnegative(),
  restoredIds: z.array(UuidSchema),
  restoredCount: z.number().int().nonnegative(),
  duplicateIds: z.array(UuidSchema),
  duplicateCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  skippedErrorCount: z.number().int().nonnegative(),
  transferPairs: z.array(TransferPairDtoSchema),
  decisions: z.array(ReconcileRowDecisionDtoSchema),
  opening: ImportCommitOpeningResultDtoSchema,
  statementCoverage: StatementCoverageDtoSchema.nullable(),
});
export type ImportCommitResponseDto = z.infer<
  typeof ImportCommitResponseSchema
>;

export const IMPORT_ROLLBACK_MODES = ["full", "safe"] as const;
export type ImportRollbackModeDto = (typeof IMPORT_ROLLBACK_MODES)[number];
export const ImportRollbackModeSchema = z.enum(IMPORT_ROLLBACK_MODES);

export const IMPORT_ROLLBACK_EFFECT_KINDS = [
  "created",
  "source_backfill",
  "proposal",
  "opening",
  "restored",
  "bank_match",
] as const;
export type ImportRollbackEffectKindDto =
  (typeof IMPORT_ROLLBACK_EFFECT_KINDS)[number];
export const ImportRollbackEffectKindSchema = z.enum(
  IMPORT_ROLLBACK_EFFECT_KINDS,
);

export const IMPORT_ROLLBACK_BLOCKER_REASONS = [
  "LEGACY_NO_PROVENANCE",
  "TRANSACTION_MODIFIED",
  "TRANSACTION_VOIDED",
  "CONFIRMED_TRANSFER_PAIR",
  "EXTERNAL_TRANSFER_PROPOSAL",
  "SHARED_SETTLEMENT",
  "HAS_SPLITS",
  "HAS_TAGS",
  "LINKED_DOCUMENT",
  "EXTERNAL_BOOKING_CONFIRMATION",
  "LINKED_INSTALLMENT",
  "LINKED_FLOW_OCCURRENCE",
  "LINKED_OKI_CASH_EVENT",
  "LINKED_INBOX_BOOKING",
  "LINKED_PROJECT_PART",
  "LINKED_PERSONAL_LOAN",
  "LINKED_PERSONAL_SETTLEMENT",
  "LINKED_TRADE",
  "LINKED_AI_DRAFT",
  "LATER_BATCH_EFFECT",
  "LATER_BATCH_REFERENCE",
  "OPENING_DEPENDENT_ON_RETAINED",
  "OPENING_MODIFIED",
  "ACCOUNT_ARCHIVED",
  "PROPOSAL_MODIFIED",
  "EFFECT_NOT_REVERSIBLE",
  "LINKED_ASSET_COST_PART",
  "LINKED_VEHICLE_ENERGY",
  "LINKED_RENT_RECEIPT",
  "LINKED_RENTAL_DEPOSIT",
  "LINKED_ALLOWANCE_ENTRY",
  "OWNER_TRANSFER_MARKED",
  "LINKED_RESERVE_PAYMENT",
  "LINKED_BUSINESS_COST_ALLOCATION",
] as const;
export type ImportRollbackBlockerReasonDto =
  (typeof IMPORT_ROLLBACK_BLOCKER_REASONS)[number];
export const ImportRollbackBlockerReasonSchema = z.enum(
  IMPORT_ROLLBACK_BLOCKER_REASONS,
);

export const ImportRollbackSafeItemDtoSchema = z.strictObject({
  id: UuidSchema,
  effectId: UuidSchema,
  kind: ImportRollbackEffectKindSchema,
});
export type ImportRollbackSafeItemDto = z.infer<
  typeof ImportRollbackSafeItemDtoSchema
>;

export const ImportRollbackBlockedItemDtoSchema = z.strictObject({
  id: UuidSchema,
  reason: ImportRollbackBlockerReasonSchema,
  reasons: z.array(ImportRollbackBlockerReasonSchema).min(1),
  effectId: UuidSchema.nullable(),
  kind: ImportRollbackEffectKindSchema.nullable(),
});
export type ImportRollbackBlockedItemDto = z.infer<
  typeof ImportRollbackBlockedItemDtoSchema
>;

export const ImportReversalRecordDtoSchema = z.strictObject({
  id: UuidSchema,
  batchId: UuidSchema,
  actorId: UuidSchema,
  mode: ImportRollbackModeSchema,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  reversedCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  reasonCounts: z.record(z.string(), z.number().int().nonnegative()),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ImportReversalRecordDto = z.infer<
  typeof ImportReversalRecordDtoSchema
>;

export const ImportRollbackPlanResponseSchema = z.strictObject({
  batch: ImportBatchDtoSchema,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  safe: z.array(UuidSchema),
  blocked: z.array(ImportRollbackBlockedItemDtoSchema),
  safeItems: z.array(ImportRollbackSafeItemDtoSchema),
  reasonCounts: z.record(z.string(), z.number().int().nonnegative()),
  canFullRollback: z.boolean(),
  canSafeRollback: z.boolean(),
  alreadyReversed: z.boolean(),
  legacyWithoutProvenance: z.boolean(),
  remainingEffectCount: z.number().int().nonnegative(),
  reversedEffectCount: z.number().int().nonnegative(),
  reversals: z.array(ImportReversalRecordDtoSchema),
});
export type ImportRollbackPlanResponseDto = z.infer<
  typeof ImportRollbackPlanResponseSchema
>;

export const ImportRollbackBodySchema = z.strictObject({
  digest: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{64}$/, "Expected 64-character SHA-256 hex digest"),
  mode: ImportRollbackModeSchema,
});
export type ImportRollbackBodyDto = z.infer<typeof ImportRollbackBodySchema>;

export const ImportRollbackExecuteResponseSchema = z.strictObject({
  batch: ImportBatchDtoSchema,
  reversalId: UuidSchema,
  mode: ImportRollbackModeSchema,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  safe: z.array(UuidSchema),
  blocked: z.array(ImportRollbackBlockedItemDtoSchema),
  reasonCounts: z.record(z.string(), z.number().int().nonnegative()),
  voidedIds: z.array(UuidSchema),
  revertedBackfillIds: z.array(UuidSchema),
  rejectedProposalIds: z.array(UuidSchema),
  revertedOpening: z.boolean(),
  reversedCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  alreadyReversed: z.boolean(),
});
export type ImportRollbackExecuteResponseDto = z.infer<
  typeof ImportRollbackExecuteResponseSchema
>;

export const MappingTemplateIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type MappingTemplateIdParamsDto = z.infer<
  typeof MappingTemplateIdParamsSchema
>;

export const MappingTemplateDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(120),
  format: MappingTemplateFormatSchema,
  config: MappingConfigOutputSchema,
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type MappingTemplateDto = z.infer<typeof MappingTemplateDtoSchema>;

export const CreateMappingTemplateBodySchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, "Template name is required")
    .max(120, "Template name must be at most 120 characters"),
  format: MappingTemplateFormatSchema,
  config: MappingConfigSchema,
  visibility: AccountVisibilitySchema.optional(),
});
export type CreateMappingTemplateBodyDto = z.infer<
  typeof CreateMappingTemplateBodySchema
>;

export const UpdateMappingTemplateBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    name: z
      .string()
      .trim()
      .min(1, "Template name must not be empty")
      .max(120, "Template name must be at most 120 characters")
      .optional(),
    format: MappingTemplateFormatSchema.optional(),
    config: MappingConfigSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.name === undefined &&
      data.format === undefined &&
      data.config === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        message: "At least one template field must be provided",
      });
    }
  });
export type UpdateMappingTemplateBodyDto = z.infer<
  typeof UpdateMappingTemplateBodySchema
>;

export const MappingTemplateResponseSchema = z.strictObject({
  template: MappingTemplateDtoSchema,
});
export type MappingTemplateResponseDto = z.infer<
  typeof MappingTemplateResponseSchema
>;

export const ListMappingTemplatesQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
});
export type ListMappingTemplatesQueryDto = z.infer<
  typeof ListMappingTemplatesQuerySchema
>;

export const ListMappingTemplatesResponseSchema = z.strictObject({
  templates: z.array(MappingTemplateDtoSchema),
});
export type ListMappingTemplatesResponseDto = z.infer<
  typeof ListMappingTemplatesResponseSchema
>;

export const DrillDownFilterDtoSchema = z.strictObject({
  view: ViewSchema,
  from: DaySchema,
  to: DaySchema,
  categoryId: UuidSchema.nullable(),
  uncategorized: z.boolean().optional(),
  direction: z.enum(["inflow", "outflow"]).optional(),
});
export type DrillDownFilterDto = z.infer<typeof DrillDownFilterDtoSchema>;

export const CategoryGroupReportChildDtoSchema = z.strictObject({
  key: z.string().min(1).max(160),
  categoryId: UuidSchema.nullable(),
  parentCategoryId: UuidSchema.nullable(),
  name: z.string().min(1).max(120),
  kind: z.enum(["income", "expense"]),
  amountMinor: DecimalBigIntStringSchema,
  directAmountMinor: DecimalBigIntStringSchema,
  shareBps: z.number().int().min(0).max(10000).nullable(),
  isUncategorized: z.boolean(),
  isRefundSurplus: z.boolean(),
  isTransferFees: z.boolean(),
  drillDown: DrillDownFilterDtoSchema.nullable(),
});
export type CategoryGroupReportChildDto = z.infer<
  typeof CategoryGroupReportChildDtoSchema
>;

export const CategoryGroupReportDtoSchema =
  CategoryGroupReportChildDtoSchema.extend({
    children: z.array(CategoryGroupReportChildDtoSchema),
  });
export type CategoryGroupReportDto = z.infer<
  typeof CategoryGroupReportDtoSchema
>;

export const SankeyNodeDtoSchema = z.strictObject({
  id: z.string().min(1).max(160),
  label: z.string().min(1).max(160),
  kind: z.enum([
    "income",
    "refund_inflow",
    "deficit",
    "pool",
    "expense",
    "transfer_fees",
    "savings",
  ]),
  categoryId: UuidSchema.nullable(),
  parentCategoryId: UuidSchema.nullable(),
  isUncategorized: z.boolean(),
  isDirectLeaf: z.boolean(),
  depth: z.number().int().nonnegative(),
  amountMinor: DecimalBigIntStringSchema,
  shareBps: z.number().int().min(0).max(10000).nullable(),
  drillDown: DrillDownFilterDtoSchema.nullable(),
});
export type SankeyNodeDto = z.infer<typeof SankeyNodeDtoSchema>;

export const SankeyFlowDtoSchema = z.strictObject({
  source: z.string().min(1).max(160),
  target: z.string().min(1).max(160),
  amountMinor: DecimalBigIntStringSchema,
  normalizedWeight: z.number().positive(),
  kind: z.enum(["inflow", "deficit", "outflow", "subcategory", "savings"]),
  categoryId: UuidSchema.nullable(),
  drillDown: DrillDownFilterDtoSchema.nullable(),
});
export type SankeyFlowDto = z.infer<typeof SankeyFlowDtoSchema>;

export const AccountBalanceSummaryDtoSchema = z.strictObject({
  accountId: UuidSchema,
  name: z.string().min(1).max(120),
  kind: AccountKindSchema,
  visibility: AccountVisibilitySchema,
  currency: CurrencySchema,
  balanceMinor: DecimalBigIntStringSchema,
  baseCurrency: CurrencySchema,
  baseBalanceMinor: DecimalBigIntStringSchema.nullable(),
  fxAsOf: DaySchema.nullable(),
});
export type AccountBalanceSummaryDto = z.infer<
  typeof AccountBalanceSummaryDtoSchema
>;

export const CurrencyBalanceTotalDtoSchema = z.strictObject({
  currency: CurrencySchema,
  totalMinor: DecimalBigIntStringSchema,
  accountCount: z.number().int().nonnegative(),
  baseTotalMinor: DecimalBigIntStringSchema.nullable(),
});
export type CurrencyBalanceTotalDto = z.infer<
  typeof CurrencyBalanceTotalDtoSchema
>;

export const CashflowReportDtoSchema = z.strictObject({
  view: ViewSchema,
  from: DaySchema,
  to: DaySchema,
  baseCurrency: CurrencySchema,
  income: DecimalBigIntStringSchema,
  expense: DecimalBigIntStringSchema,
  net: DecimalBigIntStringSchema,
  economicExpense: DecimalBigIntStringSchema,
  economicNet: DecimalBigIntStringSchema,
  writeOffExpense: DecimalBigIntStringSchema,
  bankIncome: DecimalBigIntStringSchema,
  bankExpense: DecimalBigIntStringSchema,
  bankNet: DecimalBigIntStringSchema,
  bankSavings: DecimalBigIntStringSchema,
  bankDeficit: DecimalBigIntStringSchema,
  bankGroups: z.array(CategoryGroupReportDtoSchema),
  bankNodes: z.array(SankeyNodeDtoSchema),
  bankFlows: z.array(SankeyFlowDtoSchema),
  savings: DecimalBigIntStringSchema,
  deficit: DecimalBigIntStringSchema,
  inflow: DecimalBigIntStringSchema,
  outflow: DecimalBigIntStringSchema,
  transferFees: DecimalBigIntStringSchema,
  transferVolume: DecimalBigIntStringSchema,
  groups: z.array(CategoryGroupReportDtoSchema),
  nodes: z.array(SankeyNodeDtoSchema),
  flows: z.array(SankeyFlowDtoSchema),
  balanceAsOf: DaySchema,
  accountBalances: z.array(AccountBalanceSummaryDtoSchema),
  balancesByCurrency: z.array(CurrencyBalanceTotalDtoSchema),
  unknownBalanceAccountIds: z.array(UuidSchema).optional(),
});
export type CashflowReportDto = z.infer<typeof CashflowReportDtoSchema>;

export const CashflowReportQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  from: DaySchema,
  to: DaySchema,
  balanceAsOf: DaySchema.optional(),
});
export type CashflowReportQueryDto = z.infer<typeof CashflowReportQuerySchema>;

export const CashflowReportResponseSchema = z.strictObject({
  report: CashflowReportDtoSchema,
});
export type CashflowReportResponseDto = z.infer<
  typeof CashflowReportResponseSchema
>;

export const MetricComparisonDtoSchema = z.strictObject({
  referenceMinor: DecimalBigIntStringSchema,
  currentMinor: DecimalBigIntStringSchema,
  deltaMinor: DecimalBigIntStringSchema,
  deltaPercentBps: z.number().int().nullable(),
});
export type MetricComparisonDto = z.infer<typeof MetricComparisonDtoSchema>;

export const CategoryComparisonRowDtoSchema = z.strictObject({
  key: z.string().min(1).max(160),
  categoryId: UuidSchema.nullable(),
  name: z.string().min(1).max(120),
  kind: z.enum(["income", "expense"]),
  isUncategorized: z.boolean(),
  isRefundSurplus: z.boolean(),
  isTransferFees: z.boolean(),
  referenceMinor: DecimalBigIntStringSchema,
  currentMinor: DecimalBigIntStringSchema,
  deltaMinor: DecimalBigIntStringSchema,
  deltaPercentBps: z.number().int().nullable(),
  referenceShareBps: z.number().int().min(0).max(10000).nullable(),
  currentShareBps: z.number().int().min(0).max(10000).nullable(),
});
export type CategoryComparisonRowDto = z.infer<
  typeof CategoryComparisonRowDtoSchema
>;

export const PeriodRangeDtoSchema = z.strictObject({
  from: DaySchema,
  to: DaySchema,
});

export const PeriodComparisonDtoSchema = z.strictObject({
  view: ViewSchema,
  baseCurrency: CurrencySchema,
  periodA: PeriodRangeDtoSchema,
  periodB: PeriodRangeDtoSchema,
  reportA: CashflowReportDtoSchema,
  reportB: CashflowReportDtoSchema,
  totals: z.strictObject({
    income: MetricComparisonDtoSchema,
    expense: MetricComparisonDtoSchema,
    net: MetricComparisonDtoSchema,
    savings: MetricComparisonDtoSchema,
    deficit: MetricComparisonDtoSchema,
  }),
  categories: z.array(CategoryComparisonRowDtoSchema),
});
export type PeriodComparisonDto = z.infer<typeof PeriodComparisonDtoSchema>;

export const ComparePeriodsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  fromA: DaySchema,
  toA: DaySchema,
  fromB: DaySchema,
  toB: DaySchema,
  balanceAsOf: DaySchema.optional(),
});
export type ComparePeriodsQueryDto = z.infer<typeof ComparePeriodsQuerySchema>;

export const ComparePeriodsResponseSchema = z.strictObject({
  comparison: PeriodComparisonDtoSchema,
});
export type ComparePeriodsResponseDto = z.infer<
  typeof ComparePeriodsResponseSchema
>;

export const MonthlyCategoryBreakdownDtoSchema = z.strictObject({
  key: z.string().min(1).max(160),
  categoryId: UuidSchema.nullable(),
  name: z.string().min(1).max(120),
  kind: z.enum(["income", "expense"]),
  isUncategorized: z.boolean(),
  isRefundSurplus: z.boolean(),
  isTransferFees: z.boolean(),
  amountMinor: DecimalBigIntStringSchema,
  shareBps: z.number().int().min(0).max(10000).nullable(),
});
export type MonthlyCategoryBreakdownDto = z.infer<
  typeof MonthlyCategoryBreakdownDtoSchema
>;

export const MonthlyTrendPointDtoSchema = z.strictObject({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  from: DaySchema,
  to: DaySchema,
  income: DecimalBigIntStringSchema,
  expense: DecimalBigIntStringSchema,
  net: DecimalBigIntStringSchema,
  savings: DecimalBigIntStringSchema,
  deficit: DecimalBigIntStringSchema,
  transferFees: DecimalBigIntStringSchema,
  momIncomeDeltaPercentBps: z.number().int().nullable(),
  momExpenseDeltaPercentBps: z.number().int().nullable(),
  categories: z.array(MonthlyCategoryBreakdownDtoSchema),
});
export type MonthlyTrendPointDto = z.infer<typeof MonthlyTrendPointDtoSchema>;

export const TrendReportDtoSchema = z.strictObject({
  view: ViewSchema,
  from: DaySchema,
  to: DaySchema,
  baseCurrency: CurrencySchema,
  months: z.array(MonthlyTrendPointDtoSchema),
  summary: CashflowReportDtoSchema,
});
export type TrendReportDto = z.infer<typeof TrendReportDtoSchema>;

export const TrendReportQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  year: z
    .string()
    .regex(/^\d{4}$/, "Expected 4-digit year")
    .optional(),
  from: DaySchema.optional(),
  to: DaySchema.optional(),
  balanceAsOf: DaySchema.optional(),
});
export type TrendReportQueryDto = z.infer<typeof TrendReportQuerySchema>;

export const TrendReportResponseSchema = z.strictObject({
  trend: TrendReportDtoSchema,
});
export type TrendReportResponseDto = z.infer<typeof TrendReportResponseSchema>;

export const BudgetPeriodKindSchema = z.enum(BUDGET_PERIOD_KINDS);
export type BudgetPeriodKindDto = z.infer<typeof BudgetPeriodKindSchema>;

export const BudgetThresholdSchema = z.union([z.literal(80), z.literal(100)]);
export type BudgetThresholdDto = z.infer<typeof BudgetThresholdSchema>;

export const PositiveLimitMinorInputSchema = z
  .string()
  .trim()
  .max(
    MAX_PG_BIGINT_INPUT_CHARS,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  )
  .regex(/^[1-9]\d*$/, "Expected strictly positive base-10 minor-unit integer")
  .refine(
    isPgBigIntDecimalString,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  )
  .transform((value) => BigInt(value).toString());

export const BudgetIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type BudgetIdParamsDto = z.infer<typeof BudgetIdParamsSchema>;

export const BudgetAlertIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type BudgetAlertIdParamsDto = z.infer<typeof BudgetAlertIdParamsSchema>;

export const BudgetCategorySummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string().min(1).max(80),
  parentCategoryId: UuidSchema.nullable(),
});
export type BudgetCategorySummaryDto = z.infer<
  typeof BudgetCategorySummaryDtoSchema
>;

export const BudgetDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(120),
  periodKind: BudgetPeriodKindSchema,
  limitMinor: DecimalBigIntStringSchema,
  rollover: z.boolean(),
  startsOn: DaySchema,
  endsOn: DaySchema.nullable(),
  alertThresholds: z.array(BudgetThresholdSchema).min(1).max(2),
  categoryIds: z.array(UuidSchema).min(1).max(MAX_BUDGET_CATEGORIES),
  categories: z.array(BudgetCategorySummaryDtoSchema),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type BudgetDto = z.infer<typeof BudgetDtoSchema>;

export const BudgetAlertDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  budgetId: UuidSchema,
  budgetName: z.string().min(1).max(120),
  periodKey: z.string().min(4).max(32),
  threshold: BudgetThresholdSchema,
  spentMinor: DecimalBigIntStringSchema,
  effectiveLimitMinor: DecimalBigIntStringSchema,
  triggeredAt: InstantSchema,
  acknowledgedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type BudgetAlertDto = z.infer<typeof BudgetAlertDtoSchema>;

export const EvaluatedBudgetDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(120),
  periodKind: BudgetPeriodKindSchema,
  limitMinor: DecimalBigIntStringSchema,
  rollover: z.boolean(),
  startsOn: DaySchema,
  endsOn: DaySchema.nullable(),
  alertThresholds: z.array(BudgetThresholdSchema).min(1).max(2),
  categoryIds: z.array(UuidSchema).min(1).max(MAX_BUDGET_CATEGORIES),
  categories: z.array(BudgetCategorySummaryDtoSchema),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  periodKey: z.string().min(4).max(32),
  periodFrom: DaySchema,
  periodTo: DaySchema,
  activeInPeriod: z.boolean(),
  carryMinor: DecimalBigIntStringSchema,
  effectiveLimitMinor: DecimalBigIntStringSchema,
  spentMinor: DecimalBigIntStringSchema,
  leftMinor: DecimalBigIntStringSchema,
  usedPercentBps: z.number().int().nonnegative(),
  thresholds: z.array(BudgetThresholdSchema),
  alerts: z.array(BudgetAlertDtoSchema),
});
export type EvaluatedBudgetDto = z.infer<typeof EvaluatedBudgetDtoSchema>;

export const ListBudgetsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  date: DaySchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
});
export type ListBudgetsQueryDto = z.infer<typeof ListBudgetsQuerySchema>;

export const EvaluateBudgetsBodySchema = z.strictObject({
  view: ViewSchema.optional(),
  date: DaySchema.optional(),
  includeArchived: z.boolean().optional(),
});
export type EvaluateBudgetsBodyDto = z.infer<typeof EvaluateBudgetsBodySchema>;

export const BudgetsEvaluationResponseSchema = z.strictObject({
  view: ViewSchema,
  date: DaySchema,
  baseCurrency: CurrencySchema,
  budgets: z.array(EvaluatedBudgetDtoSchema),
  alerts: z.array(BudgetAlertDtoSchema),
  newAlerts: z.array(BudgetAlertDtoSchema),
});
export type BudgetsEvaluationResponseDto = z.infer<
  typeof BudgetsEvaluationResponseSchema
>;

export const CreateBudgetBodySchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1, "Budget name is required")
      .max(120, "Budget name must be at most 120 characters"),
    visibility: AccountVisibilitySchema.optional(),
    periodKind: BudgetPeriodKindSchema,
    limitMinor: PositiveLimitMinorInputSchema,
    rollover: z.boolean().optional(),
    startsOn: DaySchema,
    endsOn: DaySchema.nullable().optional(),
    thresholds: z.array(BudgetThresholdSchema).min(1).max(2).optional(),
    categoryIds: z.array(UuidSchema).min(1).max(MAX_BUDGET_CATEGORIES),
  })
  .superRefine((data, ctx) => {
    if (data.periodKind === "custom") {
      if (!data.endsOn) {
        ctx.addIssue({
          code: "custom",
          path: ["endsOn"],
          message: "endsOn is required when periodKind is 'custom'",
        });
      } else if (data.endsOn <= data.startsOn) {
        ctx.addIssue({
          code: "custom",
          path: ["endsOn"],
          message: "endsOn must be strictly after startsOn",
        });
      }
    } else if (data.endsOn && data.endsOn <= data.startsOn) {
      ctx.addIssue({
        code: "custom",
        path: ["endsOn"],
        message: "endsOn must be strictly after startsOn",
      });
    }
  });
export type CreateBudgetBodyDto = z.infer<typeof CreateBudgetBodySchema>;

export const UpdateBudgetBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    name: z
      .string()
      .trim()
      .min(1, "Budget name must not be empty")
      .max(120, "Budget name must be at most 120 characters")
      .optional(),
    periodKind: BudgetPeriodKindSchema.optional(),
    limitMinor: PositiveLimitMinorInputSchema.optional(),
    rollover: z.boolean().optional(),
    startsOn: DaySchema.optional(),
    endsOn: DaySchema.nullable().optional(),
    thresholds: z.array(BudgetThresholdSchema).min(1).max(2).optional(),
    categoryIds: z
      .array(UuidSchema)
      .min(1)
      .max(MAX_BUDGET_CATEGORIES)
      .optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const hasUpdate =
      data.name !== undefined ||
      data.periodKind !== undefined ||
      data.limitMinor !== undefined ||
      data.rollover !== undefined ||
      data.startsOn !== undefined ||
      data.endsOn !== undefined ||
      data.thresholds !== undefined ||
      data.categoryIds !== undefined ||
      data.archived !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one budget field must be provided",
      });
    }
  });
export type UpdateBudgetBodyDto = z.infer<typeof UpdateBudgetBodySchema>;

export const BudgetResponseSchema = z.strictObject({
  budget: BudgetDtoSchema,
});
export type BudgetResponseDto = z.infer<typeof BudgetResponseSchema>;

export const ListBudgetAlertsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  budgetId: UuidSchema.optional(),
  periodKey: z.string().trim().min(4).max(32).optional(),
  unacknowledgedOnly: z.enum(["true", "false"]).optional(),
});
export type ListBudgetAlertsQueryDto = z.infer<
  typeof ListBudgetAlertsQuerySchema
>;

export const ListBudgetAlertsResponseSchema = z.strictObject({
  alerts: z.array(BudgetAlertDtoSchema),
});
export type ListBudgetAlertsResponseDto = z.infer<
  typeof ListBudgetAlertsResponseSchema
>;

export const BudgetAlertResponseSchema = z.strictObject({
  alert: BudgetAlertDtoSchema,
});
export type BudgetAlertResponseDto = z.infer<typeof BudgetAlertResponseSchema>;

export const ExportQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
});
export type ExportQueryDto = z.infer<typeof ExportQuerySchema>;

export const SettlementIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type SettlementIdParamsDto = z.infer<typeof SettlementIdParamsSchema>;

export const SharedSettlementAmountSchema = z.strictObject({
  minor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
});
export type SharedSettlementAmountDto = z.infer<
  typeof SharedSettlementAmountSchema
>;

export const SharedSettlementItemSchema = z.strictObject({
  id: UuidSchema,
  day: DaySchema,
  amount: SharedSettlementAmountSchema,
  label: z.string().min(1).max(240),
});
export type SharedSettlementItemDto = z.infer<
  typeof SharedSettlementItemSchema
>;

export const SettlementPreviewSnapshotSchema = z.strictObject({
  id: UuidSchema.nullable(),
  day: DaySchema,
  amount: SharedSettlementAmountSchema,
  label: z.string().min(1).max(240),
});
export type SettlementPreviewSnapshotDto = z.infer<
  typeof SettlementPreviewSnapshotSchema
>;

export const SharedSettlementLinkSchema = z.strictObject({
  settlementId: UuidSchema,
  copyUrl: z.string().min(1).max(256),
  hasReceipt: z.boolean(),
  sharedDocumentId: UuidSchema.nullable(),
  attachmentUrl: z.string().min(1).max(256).nullable(),
});
export type SharedSettlementLinkDto = z.infer<
  typeof SharedSettlementLinkSchema
>;

export const MySettlementLinkSchema = z.strictObject({
  shareId: UuidSchema,
  sourceTransactionId: UuidSchema,
  publishedSourceRevision: DecimalBigIntStringSchema,
  currentSourceRevision: DecimalBigIntStringSchema.nullable(),
  sourceVoided: z.boolean(),
  sourceDeleted: z.boolean(),
  outdated: z.boolean(),
  publishedAt: InstantSchema,
});
export type MySettlementLinkDto = z.infer<typeof MySettlementLinkSchema>;

export const PreviewSettlementBodySchema = z.strictObject({
  transactionId: UuidSchema,
  includeReceipt: z.boolean().optional(),
  sourceDocumentId: UuidSchema.optional(),
  label: z.string().trim().min(1).max(240).optional(),
});
export type PreviewSettlementBodyDto = z.infer<
  typeof PreviewSettlementBodySchema
>;

export const PreviewSettlementResponseSchema = z.strictObject({
  preview: SettlementPreviewSnapshotSchema,
  includeReceipt: z.boolean(),
  receiptSupported: z.boolean(),
  alreadyShared: z.boolean(),
  existingShareId: UuidSchema.nullable(),
});
export type PreviewSettlementResponseDto = z.infer<
  typeof PreviewSettlementResponseSchema
>;

export const CreateSettlementBodySchema = z.strictObject({
  transactionId: UuidSchema,
  includeReceipt: z.boolean().optional(),
  sourceDocumentId: UuidSchema.optional(),
  label: z.string().trim().min(1).max(240).optional(),
});
export type CreateSettlementBodyDto = z.infer<
  typeof CreateSettlementBodySchema
>;

export const CreateSettlementResponseSchema = z.strictObject({
  settlement: SharedSettlementItemSchema,
  link: SharedSettlementLinkSchema,
});
export type CreateSettlementResponseDto = z.infer<
  typeof CreateSettlementResponseSchema
>;

export const RepublishSettlementBodySchema = z.strictObject({
  includeReceipt: z.boolean().optional(),
  sourceDocumentId: UuidSchema.optional(),
  label: z.string().trim().min(1).max(240).optional(),
});
export type RepublishSettlementBodyDto = z.infer<
  typeof RepublishSettlementBodySchema
>;

export const SharedSettlementResponseSchema = z.strictObject({
  settlement: SharedSettlementItemSchema,
});
export type SharedSettlementResponseDto = z.infer<
  typeof SharedSettlementResponseSchema
>;

export const SharedSettlementLinkResponseSchema = z.strictObject({
  link: SharedSettlementLinkSchema,
});
export type SharedSettlementLinkResponseDto = z.infer<
  typeof SharedSettlementLinkResponseSchema
>;

export const ListSharedSettlementsResponseSchema = z.strictObject({
  settlements: z.array(SharedSettlementItemSchema),
  myLinks: z.array(MySettlementLinkSchema),
});
export type ListSharedSettlementsResponseDto = z.infer<
  typeof ListSharedSettlementsResponseSchema
>;

export const JOB_OUTBOX_STATUSES = [
  "pending",
  "dispatched",
  "running",
  "retry",
  "completed",
  "cancelled",
  "dead_letter",
] as const;
export const JobOutboxStatusSchema = z.enum(JOB_OUTBOX_STATUSES);
export type JobOutboxStatusDto = z.infer<typeof JobOutboxStatusSchema>;

export const JobIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type JobIdParamsDto = z.infer<typeof JobIdParamsSchema>;

export const ListDeadLetterJobsQuerySchema = z.strictObject({
  limit: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/, "limit must be a positive integer")
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v >= 1 && v <= 100, "limit must be between 1 and 100")
    .optional(),
});
export type ListDeadLetterJobsQueryDto = z.infer<
  typeof ListDeadLetterJobsQuerySchema
>;

export const JobOutboxItemSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  kind: z.string().min(1).max(128),
  moduleKey: ModuleKeySchema.nullable(),
  resourceId: UuidSchema,
  effectWindow: z.string().min(1).max(128),
  status: JobOutboxStatusSchema,
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().min(1).max(20),
  timeoutMs: z.number().int().min(50).max(3600000),
  availableAt: InstantSchema,
  deadLetteredAt: InstantSchema.nullable(),
  cancelReason: z.string().max(256).nullable(),
  lastErrorCode: z.string().max(128).nullable(),
  lastError: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type JobOutboxItemDto = z.infer<typeof JobOutboxItemSchema>;

export const ListDeadLetterJobsResponseSchema = z.strictObject({
  jobs: z.array(JobOutboxItemSchema),
});
export type ListDeadLetterJobsResponseDto = z.infer<
  typeof ListDeadLetterJobsResponseSchema
>;

export const RetryDeadLetterJobResponseSchema = z.strictObject({
  job: JobOutboxItemSchema,
});
export type RetryDeadLetterJobResponseDto = z.infer<
  typeof RetryDeadLetterJobResponseSchema
>;

export const BANK_PROVIDERS = ["enable_banking"] as const;
export const BankProviderSchema = z.enum(BANK_PROVIDERS);
export type BankProviderDto = z.infer<typeof BankProviderSchema>;

export const BANK_PSU_TYPES = ["personal", "business"] as const;
export const BankPsuTypeSchema = z.enum(BANK_PSU_TYPES);
export type BankPsuTypeDto = z.infer<typeof BankPsuTypeSchema>;

export const BANK_CONNECTION_STATUSES = [
  "active",
  "revoking",
  "revoked",
  "expired",
  "error",
] as const;
export const BankConnectionStatusSchema = z.enum(BANK_CONNECTION_STATUSES);
export type BankConnectionStatusDto = z.infer<
  typeof BankConnectionStatusSchema
>;

export const BANK_CREDENTIAL_SOURCES = [
  "env",
  "vault",
  "injected",
  "none",
] as const;
export const BankCredentialSourceSchema = z.enum(BANK_CREDENTIAL_SOURCES);
export type BankCredentialSourceDto = z.infer<
  typeof BankCredentialSourceSchema
>;

export const BankCountryInputSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2}$/, "Expected 2-letter ISO-3166 alpha-2 country code")
  .transform((value) => value.toUpperCase());

export const BankCountryOutputSchema = z
  .string()
  .regex(/^[A-Z]{2}$/, "Expected 2-letter uppercase ISO-3166 alpha-2 country code");

export const BankStatusResponseSchema = z.strictObject({
  provider: BankProviderSchema,
  configured: z.boolean(),
  source: BankCredentialSourceSchema,
  appIdMasked: z.string().min(1).max(128).nullable(),
  callbackUrl: z.string().min(1).max(512),
  canConfigure: z.boolean(),
});
export type BankStatusResponseDto = z.infer<typeof BankStatusResponseSchema>;

export const PutBankConfigBodySchema = z.strictObject({
  appId: z.string().trim().min(1).max(128),
  privateKeyPem: z.string().trim().min(32).max(16384),
  redirectUrl: z.string().trim().min(1).max(512).nullable().optional(),
});
export type PutBankConfigBodyDto = z.infer<typeof PutBankConfigBodySchema>;

export const BankAspspDtoSchema = z.strictObject({
  name: z.string().min(1).max(200),
  country: BankCountryOutputSchema,
  logo: z.string().min(1).max(1024).nullable(),
  bic: z.string().min(1).max(32).nullable(),
  maximumConsentValiditySeconds: z.number().int().positive().nullable(),
  psuTypes: z.array(BankPsuTypeSchema).min(1),
  beta: z.boolean(),
});
export type BankAspspDto = z.infer<typeof BankAspspDtoSchema>;

export const ListBankAspspsQuerySchema = z.strictObject({
  country: BankCountryInputSchema.optional(),
  psuType: BankPsuTypeSchema.optional(),
});
export type ListBankAspspsQueryDto = z.infer<typeof ListBankAspspsQuerySchema>;

export const ListBankAspspsResponseSchema = z.strictObject({
  country: BankCountryOutputSchema,
  aspsps: z.array(BankAspspDtoSchema),
});
export type ListBankAspspsResponseDto = z.infer<
  typeof ListBankAspspsResponseSchema
>;

export const ConnectBankBodySchema = z.strictObject({
  aspspName: z.string().trim().min(1).max(200),
  aspspCountry: BankCountryInputSchema,
  visibility: AccountVisibilitySchema,
  psuType: BankPsuTypeSchema.optional(),
  validDays: z.number().int().min(1).max(180).optional(),
});
export type ConnectBankBodyDto = z.infer<typeof ConnectBankBodySchema>;

export const ConnectBankResponseSchema = z.strictObject({
  url: z.string().min(1).max(2048),
  expiresAt: InstantSchema,
  aspspName: z.string().min(1).max(200),
  aspspCountry: BankCountryOutputSchema,
  visibility: AccountVisibilitySchema,
  psuType: BankPsuTypeSchema,
});
export type ConnectBankResponseDto = z.infer<typeof ConnectBankResponseSchema>;

export const BankCallbackQuerySchema = z.strictObject({
  code: z.string().max(2048).optional(),
  state: z.string().max(512).optional(),
  error: z.string().max(256).optional(),
  error_description: z.string().max(512).optional(),
});
export type BankCallbackQueryDto = z.infer<typeof BankCallbackQuerySchema>;

export const BankConnectionIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type BankConnectionIdParamsDto = z.infer<
  typeof BankConnectionIdParamsSchema
>;

export const BANK_REMINDER_WINDOWS = [14, 7, 1] as const;
export const BankReminderWindowSchema = z.union([
  z.literal(14),
  z.literal(7),
  z.literal(1),
]);
export type BankReminderWindowDto = z.infer<typeof BankReminderWindowSchema>;

export const BANK_SYNC_SKIP_REASONS = [
  "already_running",
  "rate_limited",
  "expired",
  "revoked",
  "mapping_confirmation_required",
  "no_mapped_accounts",
] as const;
export const BankSyncSkipReasonSchema = z.enum(BANK_SYNC_SKIP_REASONS);
export type BankSyncSkipReasonDto = z.infer<typeof BankSyncSkipReasonSchema>;

export const BankAccountLinkDtoSchema = z.strictObject({
  id: UuidSchema,
  bankConnectionId: UuidSchema,
  remoteAccountUid: z.string().min(1).max(256),
  accountId: UuidSchema.nullable(),
  ibanMasked: z.string().min(1).max(64).nullable(),
  accountName: z.string().min(1).max(160),
  currency: CurrencySchema,
  watermarkDate: DaySchema.nullable(),
  lastBalanceMinor: DecimalBigIntStringSchema.nullable(),
  lastBalanceCurrency: CurrencySchema.nullable(),
  lastBalanceAt: InstantSchema.nullable(),
  pendingCount: z.number().int().nonnegative(),
  active: z.boolean(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type BankAccountLinkDto = z.infer<typeof BankAccountLinkDtoSchema>;

export const BankConnectionDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  connectedByUserId: UuidSchema,
  provider: BankProviderSchema,
  aspspName: z.string().min(1).max(200),
  aspspCountry: BankCountryOutputSchema,
  psuType: BankPsuTypeSchema,
  status: BankConnectionStatusSchema,
  validUntil: InstantSchema,
  lastSyncAt: InstantSchema.nullable(),
  lastSuccessAt: InstantSchema.nullable(),
  nextSyncAt: InstantSchema.nullable(),
  retryAfterAt: InstantSchema.nullable(),
  lastErrorCode: z.string().min(1).max(128).nullable(),
  lastError: z.string().max(500).nullable(),
  reminderWindowsSent: z.array(BankReminderWindowSchema),
  needsMappingConfirmation: z.boolean(),
  revokedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  accounts: z.array(BankAccountLinkDtoSchema),
});
export type BankConnectionDto = z.infer<typeof BankConnectionDtoSchema>;

export const BankConnectionResponseSchema = z.strictObject({
  connection: BankConnectionDtoSchema,
});
export type BankConnectionResponseDto = z.infer<
  typeof BankConnectionResponseSchema
>;

export const ListBankConnectionsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  includeRevoked: z.enum(["true", "false"]).optional(),
});
export type ListBankConnectionsQueryDto = z.infer<
  typeof ListBankConnectionsQuerySchema
>;

export const ListBankConnectionsResponseSchema = z.strictObject({
  connections: z.array(BankConnectionDtoSchema),
});
export type ListBankConnectionsResponseDto = z.infer<
  typeof ListBankConnectionsResponseSchema
>;

export const MapBankAccountItemSchema = z.strictObject({
  linkId: UuidSchema,
  accountId: UuidSchema.nullable(),
});
export type MapBankAccountItemDto = z.infer<typeof MapBankAccountItemSchema>;

export const MapBankAccountsBodySchema = z.strictObject({
  mappings: z.array(MapBankAccountItemSchema).min(1).max(100),
});
export type MapBankAccountsBodyDto = z.infer<typeof MapBankAccountsBodySchema>;

export const SyncBankConnectionResponseSchema = z.strictObject({
  connection: BankConnectionDtoSchema,
  bookedCount: z.number().int().nonnegative(),
  duplicateCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  remindersEmitted: z.array(BankReminderWindowSchema),
  skippedReason: BankSyncSkipReasonSchema.nullable(),
});
export type SyncBankConnectionResponseDto = z.infer<
  typeof SyncBankConnectionResponseSchema
>;

export const ReconnectBankBodySchema = z.strictObject({
  validDays: z.number().int().min(1).max(180).optional(),
});
export type ReconnectBankBodyDto = z.infer<typeof ReconnectBankBodySchema>;

export const ReconnectBankResponseSchema = z.strictObject({
  connectionId: UuidSchema,
  url: z.string().min(1).max(2048),
  expiresAt: InstantSchema,
  aspspName: z.string().min(1).max(200),
  aspspCountry: BankCountryOutputSchema,
  visibility: AccountVisibilitySchema,
  psuType: BankPsuTypeSchema,
});
export type ReconnectBankResponseDto = z.infer<
  typeof ReconnectBankResponseSchema
>;

export const DisconnectBankConnectionResponseSchema = z.strictObject({
  connection: BankConnectionDtoSchema,
  remoteRevoked: z.boolean(),
  retryQueued: z.boolean(),
});
export type DisconnectBankConnectionResponseDto = z.infer<
  typeof DisconnectBankConnectionResponseSchema
>;

export const PaymentMethodKindSchema = z.enum(PAYMENT_METHOD_KINDS);
export type PaymentMethodKindDto = z.infer<typeof PaymentMethodKindSchema>;

export const PaymentMethodIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type PaymentMethodIdParamsDto = z.infer<
  typeof PaymentMethodIdParamsSchema
>;

export const PaymentMethodLast4Schema = z
  .string()
  .regex(/^[0-9]{4}$/, "last4 must be exactly 4 ASCII digits");

export const PaymentMethodExpiryMonthSchema = z
  .string()
  .regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/, "expiryMonth must use YYYY-MM format");

export const ListPaymentMethodsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
  accountId: UuidSchema.optional(),
  day: DaySchema.optional(),
});
export type ListPaymentMethodsQueryDto = z.infer<
  typeof ListPaymentMethodsQuerySchema
>;

export const CreatePaymentMethodBodySchema = z
  .strictObject({
    label: z
      .string()
      .trim()
      .min(1, "Payment method label is required")
      .max(120, "Payment method label must be at most 120 characters"),
    accountId: UuidSchema,
    kind: PaymentMethodKindSchema,
    ownerId: UuidSchema.optional(),
    last4: PaymentMethodLast4Schema.nullable().optional(),
    expiryMonth: PaymentMethodExpiryMonthSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.label) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message:
          "Field 'label' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      (data.kind === "physical" || data.kind === "virtual") &&
      (data.last4 === undefined || data.last4 === null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["last4"],
        message: "Card payment methods require exactly 4 ASCII digits in last4",
      });
    }
  });
export type CreatePaymentMethodBodyDto = z.infer<
  typeof CreatePaymentMethodBodySchema
>;

export const UpdatePaymentMethodBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    label: z
      .string()
      .trim()
      .min(1, "Payment method label must not be empty")
      .max(120, "Payment method label must be at most 120 characters")
      .optional(),
    accountId: UuidSchema.optional(),
    kind: PaymentMethodKindSchema.optional(),
    ownerId: UuidSchema.optional(),
    last4: PaymentMethodLast4Schema.nullable().optional(),
    expiryMonth: PaymentMethodExpiryMonthSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.label !== undefined &&
      detectCardSecretInText(data.label) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message:
          "Field 'label' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    const hasUpdate =
      data.label !== undefined ||
      data.accountId !== undefined ||
      data.kind !== undefined ||
      data.ownerId !== undefined ||
      data.last4 !== undefined ||
      data.expiryMonth !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one payment method field must be provided",
      });
    }
  });
export type UpdatePaymentMethodBodyDto = z.infer<
  typeof UpdatePaymentMethodBodySchema
>;

export const PaymentMethodDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  accountId: UuidSchema,
  accountName: z.string().min(1).max(120),
  accountCurrency: CurrencySchema,
  ownerId: UuidSchema,
  label: z.string().min(1).max(120),
  kind: PaymentMethodKindSchema,
  last4: PaymentMethodLast4Schema.nullable(),
  expiryMonth: PaymentMethodExpiryMonthSchema.nullable(),
  validThrough: DaySchema.nullable(),
  isExpired: z.boolean(),
  linkedTransactionCount: z.number().int().nonnegative(),
  linkedSubscriptionCount: z.number().int().nonnegative(),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type PaymentMethodDto = z.infer<typeof PaymentMethodDtoSchema>;

export const PaymentMethodResponseSchema = z.strictObject({
  paymentMethod: PaymentMethodDtoSchema,
});
export type PaymentMethodResponseDto = z.infer<
  typeof PaymentMethodResponseSchema
>;

export const ListPaymentMethodsResponseSchema = z.strictObject({
  workspaceKind: WorkspaceKindSchema,
  day: DaySchema,
  moduleEnabled: z.boolean(),
  paymentMethods: z.array(PaymentMethodDtoSchema),
});
export type ListPaymentMethodsResponseDto = z.infer<
  typeof ListPaymentMethodsResponseSchema
>;

export const SubscriptionCadenceSchema = z.enum(SUBSCRIPTION_CADENCES);
export type SubscriptionCadenceDto = z.infer<typeof SubscriptionCadenceSchema>;

export const SubscriptionStatusSchema = z.enum(SUBSCRIPTION_STATUSES);
export type SubscriptionStatusDto = z.infer<typeof SubscriptionStatusSchema>;

export const SubscriptionSourceSchema = z.enum(SUBSCRIPTION_SOURCES);
export type SubscriptionSourceDto = z.infer<typeof SubscriptionSourceSchema>;

export const SubscriptionAlertKindSchema = z.enum(SUBSCRIPTION_ALERT_KINDS);
export type SubscriptionAlertKindDto = z.infer<
  typeof SubscriptionAlertKindSchema
>;

export const SubscriptionAlertStatusSchema = z.enum(
  SUBSCRIPTION_ALERT_STATUSES,
);
export type SubscriptionAlertStatusDto = z.infer<
  typeof SubscriptionAlertStatusSchema
>;

export const SubscriptionAlertWindowSchema = z.union([
  z.literal(30),
  z.literal(7),
  z.literal(1),
]);
export type SubscriptionAlertWindowDto = z.infer<
  typeof SubscriptionAlertWindowSchema
>;

export const PositiveMinorAmountInputSchema = z
  .string()
  .trim()
  .max(
    MAX_PG_BIGINT_INPUT_CHARS,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  )
  .regex(/^[1-9]\d*$/, "Expected strictly positive base-10 integer string")
  .refine(
    isPgBigIntDecimalString,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  );

export const SubscriptionIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type SubscriptionIdParamsDto = z.infer<
  typeof SubscriptionIdParamsSchema
>;

export const ListSubscriptionsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  paymentMethodId: UuidSchema.optional(),
  status: SubscriptionStatusSchema.optional(),
});
export type ListSubscriptionsQueryDto = z.infer<
  typeof ListSubscriptionsQuerySchema
>;

export const ListSubscriptionSuggestionsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
});
export type ListSubscriptionSuggestionsQueryDto = z.infer<
  typeof ListSubscriptionSuggestionsQuerySchema
>;

export const ListSubscriptionAlertsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
  includeCancelled: z.enum(["true", "false"]).optional(),
});
export type ListSubscriptionAlertsQueryDto = z.infer<
  typeof ListSubscriptionAlertsQuerySchema
>;

export const PaymentMethodImpactQuerySchema = z.strictObject({
  asOf: DaySchema.optional(),
});
export type PaymentMethodImpactQueryDto = z.infer<
  typeof PaymentMethodImpactQuerySchema
>;

export const CreateSubscriptionBodySchema = z
  .strictObject({
    paymentMethodId: UuidSchema,
    payee: z
      .string()
      .trim()
      .min(1, "Subscription payee is required")
      .max(240, "Subscription payee must be at most 240 characters"),
    label: z
      .string()
      .trim()
      .min(1, "Subscription label must not be empty")
      .max(120, "Subscription label must be at most 120 characters")
      .optional(),
    amountMinor: PositiveMinorAmountInputSchema,
    currency: AccountCurrencyInputSchema,
    cadence: SubscriptionCadenceSchema,
    anchorDay: z.number().int().min(1).max(31).optional(),
    anchorMonth: z.number().int().min(1).max(12).nullable().optional(),
    nextDueOn: DaySchema,
    status: z.enum(["active", "paused"]).optional(),
    source: SubscriptionSourceSchema.optional(),
    notes: z
      .string()
      .trim()
      .max(500, "Subscription notes must be at most 500 characters")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.payee) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["payee"],
        message:
          "Field 'payee' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      data.label !== undefined &&
      detectCardSecretInText(data.label) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message:
          "Field 'label' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "Field 'notes' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreateSubscriptionBodyDto = z.infer<
  typeof CreateSubscriptionBodySchema
>;

export const UpdateSubscriptionBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    paymentMethodId: UuidSchema.optional(),
    payee: z
      .string()
      .trim()
      .min(1, "Subscription payee must not be empty")
      .max(240, "Subscription payee must be at most 240 characters")
      .optional(),
    label: z
      .string()
      .trim()
      .min(1, "Subscription label must not be empty")
      .max(120, "Subscription label must be at most 120 characters")
      .optional(),
    amountMinor: PositiveMinorAmountInputSchema.optional(),
    currency: AccountCurrencyInputSchema.optional(),
    cadence: SubscriptionCadenceSchema.optional(),
    anchorDay: z.number().int().min(1).max(31).optional(),
    anchorMonth: z.number().int().min(1).max(12).nullable().optional(),
    nextDueOn: DaySchema.optional(),
    status: SubscriptionStatusSchema.optional(),
    notes: z
      .string()
      .trim()
      .max(500, "Subscription notes must be at most 500 characters")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.payee !== undefined &&
      detectCardSecretInText(data.payee) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["payee"],
        message:
          "Field 'payee' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      data.label !== undefined &&
      detectCardSecretInText(data.label) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message:
          "Field 'label' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "Field 'notes' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    const hasUpdate =
      data.paymentMethodId !== undefined ||
      data.payee !== undefined ||
      data.label !== undefined ||
      data.amountMinor !== undefined ||
      data.currency !== undefined ||
      data.cadence !== undefined ||
      data.anchorDay !== undefined ||
      data.anchorMonth !== undefined ||
      data.nextDueOn !== undefined ||
      data.status !== undefined ||
      data.notes !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one subscription field must be provided",
      });
    }
  });
export type UpdateSubscriptionBodyDto = z.infer<
  typeof UpdateSubscriptionBodySchema
>;

export const SubscriptionPayeeSchema = z.string().min(1).max(240);

export const SubscriptionDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  paymentMethodId: UuidSchema,
  paymentMethodLabel: z.string().min(1).max(120),
  paymentMethodKind: PaymentMethodKindSchema,
  paymentMethodLast4: PaymentMethodLast4Schema.nullable(),
  paymentMethodExpiryMonth: PaymentMethodExpiryMonthSchema.nullable(),
  paymentMethodArchivedAt: InstantSchema.nullable(),
  payee: SubscriptionPayeeSchema,
  label: z.string().min(1).max(120),
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  monthlyMinor: DecimalBigIntStringSchema,
  annualMinor: DecimalBigIntStringSchema,
  cadence: SubscriptionCadenceSchema,
  anchorDay: z.number().int().min(1).max(31),
  anchorMonth: z.number().int().min(1).max(12).nullable(),
  nextDueOn: DaySchema,
  status: SubscriptionStatusSchema,
  source: SubscriptionSourceSchema,
  notes: z.string().max(500).nullable(),
  cancelledAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type SubscriptionDto = z.infer<typeof SubscriptionDtoSchema>;

export const SubscriptionResponseSchema = z.strictObject({
  subscription: SubscriptionDtoSchema,
});
export type SubscriptionResponseDto = z.infer<
  typeof SubscriptionResponseSchema
>;

export const ListSubscriptionsResponseSchema = z.strictObject({
  workspaceKind: WorkspaceKindSchema,
  baseCurrency: CurrencySchema,
  day: DaySchema,
  moduleEnabled: z.boolean(),
  subscriptions: z.array(SubscriptionDtoSchema),
});
export type ListSubscriptionsResponseDto = z.infer<
  typeof ListSubscriptionsResponseSchema
>;

export const RecurringProposalDtoSchema = z.strictObject({
  key: z.string().min(1).max(320),
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  payee: z.string().min(1).max(240),
  currency: CurrencySchema,
  amountMinor: DecimalBigIntStringSchema,
  cadence: SubscriptionCadenceSchema,
  anchorDay: z.number().int().min(1).max(31),
  anchorMonth: z.number().int().min(1).max(12).nullable(),
  lastOccurredOn: DaySchema,
  nextDueOn: DaySchema,
  occurrenceCount: z.number().int().min(3),
  transactionIds: z.array(UuidSchema).min(3),
  suggestedPaymentMethodId: UuidSchema.nullable(),
});
export type RecurringProposalDto = z.infer<typeof RecurringProposalDtoSchema>;

export const ListSubscriptionSuggestionsResponseSchema = z.strictObject({
  view: ViewSchema,
  asOf: DaySchema,
  moduleEnabled: z.boolean(),
  proposals: z.array(RecurringProposalDtoSchema),
});
export type ListSubscriptionSuggestionsResponseDto = z.infer<
  typeof ListSubscriptionSuggestionsResponseSchema
>;

export const PaymentMethodImpactItemDtoSchema = z.strictObject({
  id: UuidSchema,
  payee: z.string().min(1).max(240),
  label: z.string().min(1).max(120),
  cadence: SubscriptionCadenceSchema,
  anchorDay: z.number().int().min(1).max(31),
  anchorMonth: z.number().int().min(1).max(12).nullable(),
  nextDueOn: DaySchema,
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  monthlyMinor: DecimalBigIntStringSchema,
  annualMinor: DecimalBigIntStringSchema,
  baseAmountMinor: DecimalBigIntStringSchema,
  baseMonthlyMinor: DecimalBigIntStringSchema,
  baseAnnualMinor: DecimalBigIntStringSchema,
  baseCurrency: CurrencySchema,
  fxEffectiveDay: DaySchema,
  fxSource: z.string().min(1).max(64),
});
export type PaymentMethodImpactItemDto = z.infer<
  typeof PaymentMethodImpactItemDtoSchema
>;

export const PaymentMethodImpactResponseSchema = z.strictObject({
  paymentMethod: PaymentMethodDtoSchema,
  baseCurrency: CurrencySchema,
  valuationDate: DaySchema,
  fxEffectiveDay: DaySchema,
  monthlyMinor: DecimalBigIntStringSchema,
  annualMinor: DecimalBigIntStringSchema,
  activeIds: z.array(UuidSchema),
  items: z.array(PaymentMethodImpactItemDtoSchema),
});
export type PaymentMethodImpactResponseDto = z.infer<
  typeof PaymentMethodImpactResponseSchema
>;

export const SubscriptionAlertDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  subscriptionId: UuidSchema.nullable(),
  subscriptionLabel: z.string().min(1).max(120).nullable(),
  subscriptionCadence: SubscriptionCadenceSchema.nullable(),
  paymentMethodId: UuidSchema.nullable(),
  paymentMethodLabel: z.string().min(1).max(120).nullable(),
  paymentMethodLast4: PaymentMethodLast4Schema.nullable(),
  alertKind: SubscriptionAlertKindSchema,
  targetDate: DaySchema,
  windowDays: SubscriptionAlertWindowSchema,
  status: SubscriptionAlertStatusSchema,
  triggeredAt: InstantSchema.nullable(),
  cancelledAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type SubscriptionAlertDto = z.infer<typeof SubscriptionAlertDtoSchema>;

export const UpcomingSubscriptionAlertDtoSchema = z.strictObject({
  alertKind: SubscriptionAlertKindSchema,
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  subscriptionId: UuidSchema.nullable(),
  subscriptionLabel: z.string().min(1).max(120).nullable(),
  subscriptionCadence: SubscriptionCadenceSchema.nullable(),
  paymentMethodId: UuidSchema.nullable(),
  paymentMethodLabel: z.string().min(1).max(120).nullable(),
  paymentMethodLast4: PaymentMethodLast4Schema.nullable(),
  targetDate: DaySchema,
  windowDays: SubscriptionAlertWindowSchema,
  daysUntil: z.number().int().min(0),
});
export type UpcomingSubscriptionAlertDto = z.infer<
  typeof UpcomingSubscriptionAlertDtoSchema
>;

export const ListSubscriptionAlertsResponseSchema = z.strictObject({
  view: ViewSchema,
  asOf: DaySchema,
  moduleEnabled: z.boolean(),
  alerts: z.array(SubscriptionAlertDtoSchema),
  upcoming: z.array(UpcomingSubscriptionAlertDtoSchema),
});
export type ListSubscriptionAlertsResponseDto = z.infer<
  typeof ListSubscriptionAlertsResponseSchema
>;

// =============================================================================
// M2-09: Cashflow Forecast, What-If Simulation & Scheduled Flows
// =============================================================================

export const ForecastHorizonSchema = z.union([
  z.literal(1),
  z.literal(3),
  z.literal(6),
  z.literal(12),
]);
export type ForecastHorizonDto = z.infer<typeof ForecastHorizonSchema>;

export const ForecastHorizonQuerySchema = z.enum(["1", "3", "6", "12"]);
export type ForecastHorizonQueryDto = z.infer<typeof ForecastHorizonQuerySchema>;

export const ForecastHistoryBasisKindSchema = z.enum(
  FORECAST_HISTORY_BASIS_KINDS,
);
export type ForecastHistoryBasisKindDto = z.infer<
  typeof ForecastHistoryBasisKindSchema
>;

export const ScheduledFlowKindSchema = z.enum(SCHEDULED_FLOW_KINDS);
export type ScheduledFlowKindDto = z.infer<typeof ScheduledFlowKindSchema>;

export const ScheduledFlowCadenceSchema = z.enum(SCHEDULED_FLOW_CADENCES);
export type ScheduledFlowCadenceDto = z.infer<typeof ScheduledFlowCadenceSchema>;

export const ScheduledFlowStatusSchema = z.enum(SCHEDULED_FLOW_STATUSES);
export type ScheduledFlowStatusDto = z.infer<typeof ScheduledFlowStatusSchema>;

export const SignedMinorAmountInputSchema = z
  .string()
  .trim()
  .max(
    MAX_PG_BIGINT_INPUT_CHARS,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  )
  .regex(/^-?(?:0|[1-9]\d*)$/, "Expected canonical base-10 integer string")
  .refine(
    isPgBigIntDecimalString,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  );

export const ScheduledFlowIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type ScheduledFlowIdParamsDto = z.infer<
  typeof ScheduledFlowIdParamsSchema
>;

export const ListScheduledFlowsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  status: ScheduledFlowStatusSchema.optional(),
  includeCompleted: z.enum(["true", "false"]).optional(),
  assetId: UuidSchema.optional(),
});
export type ListScheduledFlowsQueryDto = z.infer<
  typeof ListScheduledFlowsQuerySchema
>;

export const CreateScheduledFlowBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    accountId: UuidSchema.nullable().optional(),
    assetId: UuidSchema.nullable().optional(),
    label: z
      .string()
      .trim()
      .min(1, "Scheduled flow label is required")
      .max(120, "Scheduled flow label must be at most 120 characters"),
    kind: ScheduledFlowKindSchema,
    amountMinor: PositiveMinorAmountInputSchema,
    currency: AccountCurrencyInputSchema,
    cadence: ScheduledFlowCadenceSchema,
    anchorDay: z.number().int().min(1).max(31).nullable().optional(),
    startOn: DaySchema,
    endOn: DaySchema.nullable().optional(),
    status: z.enum(["active", "paused"]).optional(),
    notes: z
      .string()
      .trim()
      .max(500, "Scheduled flow notes must be at most 500 characters")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.label) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message:
          "Field 'label' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "Field 'notes' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.endOn && data.endOn < data.startOn) {
      ctx.addIssue({
        code: "custom",
        path: ["endOn"],
        message: "Scheduled flow endOn cannot precede startOn",
      });
    }
  });
export type CreateScheduledFlowBodyDto = z.infer<
  typeof CreateScheduledFlowBodySchema
>;

export const UpdateScheduledFlowBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    accountId: UuidSchema.nullable().optional(),
    assetId: UuidSchema.nullable().optional(),
    label: z
      .string()
      .trim()
      .min(1, "Scheduled flow label must not be empty")
      .max(120, "Scheduled flow label must be at most 120 characters")
      .optional(),
    kind: ScheduledFlowKindSchema.optional(),
    amountMinor: PositiveMinorAmountInputSchema.optional(),
    currency: AccountCurrencyInputSchema.optional(),
    cadence: ScheduledFlowCadenceSchema.optional(),
    anchorDay: z.number().int().min(1).max(31).nullable().optional(),
    startOn: DaySchema.optional(),
    endOn: DaySchema.nullable().optional(),
    status: ScheduledFlowStatusSchema.optional(),
    notes: z
      .string()
      .trim()
      .max(500, "Scheduled flow notes must be at most 500 characters")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.label !== undefined &&
      detectCardSecretInText(data.label) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message:
          "Field 'label' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "Field 'notes' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.startOn && data.endOn && data.endOn < data.startOn) {
      ctx.addIssue({
        code: "custom",
        path: ["endOn"],
        message: "Scheduled flow endOn cannot precede startOn",
      });
    }
    const hasUpdate =
      data.accountId !== undefined ||
      data.assetId !== undefined ||
      data.label !== undefined ||
      data.kind !== undefined ||
      data.amountMinor !== undefined ||
      data.currency !== undefined ||
      data.cadence !== undefined ||
      data.anchorDay !== undefined ||
      data.startOn !== undefined ||
      data.endOn !== undefined ||
      data.status !== undefined ||
      data.notes !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one scheduled flow field must be provided",
      });
    }
  });
export type UpdateScheduledFlowBodyDto = z.infer<
  typeof UpdateScheduledFlowBodySchema
>;

export const ScheduledFlowDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  accountId: UuidSchema.nullable(),
  accountName: z.string().min(1).max(120).nullable(),
  assetId: UuidSchema.nullable(),
  label: z.string().min(1).max(120),
  kind: ScheduledFlowKindSchema,
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  cadence: ScheduledFlowCadenceSchema,
  anchorDay: z.number().int().min(1).max(31).nullable(),
  startOn: DaySchema,
  endOn: DaySchema.nullable(),
  status: ScheduledFlowStatusSchema,
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ScheduledFlowDto = z.infer<typeof ScheduledFlowDtoSchema>;

export const ScheduledFlowResponseSchema = z.strictObject({
  scheduledFlow: ScheduledFlowDtoSchema,
});
export type ScheduledFlowResponseDto = z.infer<
  typeof ScheduledFlowResponseSchema
>;

export const ListScheduledFlowsResponseSchema = z.strictObject({
  workspaceKind: WorkspaceKindSchema,
  baseCurrency: CurrencySchema,
  day: DaySchema,
  moduleEnabled: z.boolean(),
  scheduledFlows: z.array(ScheduledFlowDtoSchema),
});
export type ListScheduledFlowsResponseDto = z.infer<
  typeof ListScheduledFlowsResponseSchema
>;

export const ForecastScenarioItemSchema = z
  .strictObject({
    label: z
      .string()
      .trim()
      .min(1, "Scenario item label must not be empty")
      .max(120, "Scenario item label must be at most 120 characters")
      .optional(),
    month: z.number().int().min(1).max(12),
    minor: SignedMinorAmountInputSchema,
    recurring: z.boolean(),
    currency: AccountCurrencyInputSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.label !== undefined &&
      detectCardSecretInText(data.label) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message:
          "Field 'label' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type ForecastScenarioItemDto = z.infer<typeof ForecastScenarioItemSchema>;

export const GetForecastQuerySchema = z.strictObject({
  months: ForecastHorizonQuerySchema.optional(),
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
  excludeTypicalProjects: z.enum(["true", "false"]).optional(),
});
export type GetForecastQueryDto = z.infer<typeof GetForecastQuerySchema>;

export const ForecastScenarioInflationRateInputSchema = z
  .strictObject({
    n: DecimalBigIntStringSchema,
    d: z.string().regex(/^[1-9]\d*$/, "Expected strictly positive integer string"),
  })
  .superRefine((data, ctx) => {
    const n = BigInt(data.n);
    const d = BigInt(data.d);
    if (n <= -d) {
      ctx.addIssue({
        code: "custom",
        path: ["n"],
        message: "Annual inflation rate must be strictly greater than -100%",
      });
    }
    if (n > d * 10n) {
      ctx.addIssue({
        code: "custom",
        path: ["n"],
        message: "Annual inflation rate cannot exceed +1000%",
      });
    }
  });
export type ForecastScenarioInflationRateInputDto = z.infer<
  typeof ForecastScenarioInflationRateInputSchema
>;

export const ForecastScenarioInflationDtoSchema = z.strictObject({
  applied: z.boolean(),
  annualRate: z
    .strictObject({
      n: DecimalBigIntStringSchema,
      d: z.string().regex(/^[1-9]\d*$/, "Expected strictly positive integer string"),
    })
    .nullable(),
  target: z.literal("variable_expense_only"),
  fixedFlowsIndexed: z.literal(false),
  monthlyDeltasMinor: z.array(DecimalBigIntStringSchema),
});
export type ForecastScenarioInflationDto = z.infer<
  typeof ForecastScenarioInflationDtoSchema
>;

export const SimulateForecastBodySchema = z
  .strictObject({
    months: ForecastHorizonSchema.optional(),
    view: ViewSchema.optional(),
    asOf: DaySchema.optional(),
    excludeTypicalProjects: z.boolean().optional(),
    scenario: z.array(ForecastScenarioItemSchema).max(50).optional(),
    variableExpenseInflationRate:
      ForecastScenarioInflationRateInputSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const horizon = data.months ?? 3;
    for (let i = 0; i < (data.scenario ?? []).length; i += 1) {
      const item = data.scenario![i]!;
      if (item.month > horizon) {
        ctx.addIssue({
          code: "custom",
          path: ["scenario", i, "month"],
          message: `Scenario month ${item.month} exceeds requested horizon ${horizon}`,
        });
      }
    }
  });
export type SimulateForecastBodyDto = z.infer<typeof SimulateForecastBodySchema>;

export const ForecastHistoryBasisDtoSchema = z.strictObject({
  kind: ForecastHistoryBasisKindSchema,
  fullMonthsCount: z.number().int().min(0).max(3),
  from: DaySchema.nullable(),
  to: DaySchema.nullable(),
  months: z.array(z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)),
  totalVariableExpenseMinor: DecimalBigIntStringSchema,
  monthlyVariableExpenseMinor: DecimalBigIntStringSchema.nullable(),
  excludedTransferCount: z.number().int().min(0),
  excludedRecurringCount: z.number().int().min(0),
  excludeTypicalProjects: z.boolean().optional(),
  excludedProjectExpenseMinor: DecimalBigIntStringSchema.optional(),
  withProjectsMonthlyVariableExpenseMinor:
    DecimalBigIntStringSchema.nullable().optional(),
});
export type ForecastHistoryBasisDto = z.infer<
  typeof ForecastHistoryBasisDtoSchema
>;

export const DueStateSchema = z.enum(DUE_STATES);
export type DueStateDto = z.infer<typeof DueStateSchema>;

export const FlowOccurrenceIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type FlowOccurrenceIdParamsDto = z.infer<
  typeof FlowOccurrenceIdParamsSchema
>;

export const ForecastOccurrenceMoneyDtoSchema = z.strictObject({
  minor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
});
export type ForecastOccurrenceMoneyDto = z.infer<
  typeof ForecastOccurrenceMoneyDtoSchema
>;

export const ForecastOccurrenceDtoSchema = z.strictObject({
  id: UuidSchema.nullable(),
  scopeId: UuidSchema,
  source: z.string().min(1).max(64),
  sourceId: UuidSchema,
  key: z.string().min(1).max(240),
  due: DaySchema,
  month: z.number().int().min(1).max(12),
  label: z.string().min(1).max(240),
  amount: ForecastOccurrenceMoneyDtoSchema,
  baseAmountMinor: DecimalBigIntStringSchema.nullable(),
  state: DueStateSchema,
  scheduledFlowId: UuidSchema.nullable(),
  subscriptionId: UuidSchema.nullable(),
  loanId: UuidSchema.nullable(),
  okiStatementId: UuidSchema.nullable(),
  okiTaxYear: z.number().int().min(2027).max(2100).nullable(),
  contractPaymentId: UuidSchema.nullable(),
  rentDueId: UuidSchema.nullable(),
  businessReserveId: UuidSchema.nullable(),
  transactionId: UuidSchema.nullable(),
  revision: DecimalBigIntStringSchema.nullable(),
});
export type ForecastOccurrenceDto = z.infer<typeof ForecastOccurrenceDtoSchema>;

export const FlowOccurrenceRecordDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  occurrenceKey: z.string().min(1).max(240),
  dueOn: DaySchema,
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  state: DueStateSchema,
  scheduledFlowId: UuidSchema.nullable(),
  subscriptionId: UuidSchema.nullable(),
  loanId: UuidSchema.nullable(),
  okiStatementId: UuidSchema.nullable(),
  okiTaxYear: z.number().int().min(2027).max(2100).nullable(),
  contractPaymentId: UuidSchema.nullable(),
  rentDueId: UuidSchema.nullable(),
  businessReserveId: UuidSchema.nullable(),
  transactionId: UuidSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type FlowOccurrenceRecordDto = z.infer<
  typeof FlowOccurrenceRecordDtoSchema
>;

export const ListFlowOccurrencesQuerySchema = z
  .strictObject({
    view: ViewSchema.optional(),
    from: DaySchema.optional(),
    to: DaySchema.optional(),
    state: DueStateSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from >= data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Query 'to' must strictly follow 'from' ([from, to))",
      });
    }
  });
export type ListFlowOccurrencesQueryDto = z.infer<
  typeof ListFlowOccurrencesQuerySchema
>;

export const ListFlowOccurrencesResponseSchema = z.strictObject({
  view: ViewSchema,
  moduleEnabled: z.boolean(),
  occurrences: z.array(FlowOccurrenceRecordDtoSchema),
});
export type ListFlowOccurrencesResponseDto = z.infer<
  typeof ListFlowOccurrencesResponseSchema
>;

export const CreateFlowOccurrenceBodySchema = z
  .strictObject({
    occurrenceKey: z
      .string()
      .trim()
      .min(1, "Occurrence key is required")
      .max(240, "Occurrence key must be at most 240 characters"),
    dueOn: DaySchema,
    amountMinor: SignedMinorAmountInputSchema.refine(
      (v) => BigInt(v) !== 0n,
      "Occurrence amountMinor must be non-zero",
    ),
    currency: AccountCurrencyInputSchema,
    state: z.enum(["planned", "cancelled"]).optional(),
    scheduledFlowId: UuidSchema.nullable().optional(),
    subscriptionId: UuidSchema.nullable().optional(),
    loanId: UuidSchema.nullable().optional(),
    contractPaymentId: UuidSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.occurrenceKey) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["occurrenceKey"],
        message:
          "Field 'occurrenceKey' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      !data.scheduledFlowId &&
      !data.subscriptionId &&
      !data.loanId &&
      !data.contractPaymentId
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "At least one source link (scheduledFlowId, subscriptionId, loanId, or contractPaymentId) is required",
      });
    }
  });
export type CreateFlowOccurrenceBodyDto = z.infer<
  typeof CreateFlowOccurrenceBodySchema
>;

export const MatchFlowOccurrenceBodySchema = z.strictObject({
  transactionId: UuidSchema,
  revision: PositiveRevisionInputSchema.optional(),
});
export type MatchFlowOccurrenceBodyDto = z.infer<
  typeof MatchFlowOccurrenceBodySchema
>;

export const FlowOccurrenceResponseSchema = z.strictObject({
  occurrence: FlowOccurrenceRecordDtoSchema,
});
export type FlowOccurrenceResponseDto = z.infer<
  typeof FlowOccurrenceResponseSchema
>;

export const ForecastMonthPointDtoSchema = z.strictObject({
  month: z.number().int().min(1).max(12),
  label: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  from: DaySchema,
  to: DaySchema,
  subscriptionsMinor: DecimalBigIntStringSchema,
  loanInstallmentsMinor: DecimalBigIntStringSchema,
  scheduledIncomeMinor: DecimalBigIntStringSchema,
  scheduledExpenseMinor: DecimalBigIntStringSchema,
  variableExpenseMinor: DecimalBigIntStringSchema,
  baseNetMinor: DecimalBigIntStringSchema,
  scenarioDeltaMinor: DecimalBigIntStringSchema,
  whatIfNetMinor: DecimalBigIntStringSchema,
  baseBalanceMinor: DecimalBigIntStringSchema,
  whatIfBalanceMinor: DecimalBigIntStringSchema,
});
export type ForecastMonthPointDto = z.infer<typeof ForecastMonthPointDtoSchema>;

export const ForecastResponseSchema = z.strictObject({
  view: ViewSchema,
  months: ForecastHorizonSchema,
  valuationDate: DaySchema,
  fxEffectiveDay: DaySchema,
  baseCurrency: CurrencySchema,
  moduleEnabled: z.boolean(),
  persisted: z.literal(false),
  openingBalanceMinor: DecimalBigIntStringSchema,
  base: z.array(DecimalBigIntStringSchema),
  whatIf: z.array(DecimalBigIntStringSchema),
  deltaFinalMinor: DecimalBigIntStringSchema,
  historyBasis: ForecastHistoryBasisDtoSchema,
  points: z.array(ForecastMonthPointDtoSchema),
  occurrences: z.array(ForecastOccurrenceDtoSchema),
  activeSubscriptionCount: z.number().int().min(0),
  activeScheduledFlowCount: z.number().int().min(0),
  activeLoanCount: z.number().int().min(0),
  isComplete: z.boolean(),
  missing: z.array(z.string().min(1).max(128)),
  unknownOpeningAccountIds: z.array(UuidSchema),
  excludeTypicalProjects: z.boolean().optional(),
  withProjectsBase: z.array(DecimalBigIntStringSchema).optional(),
  scenarioInflation: ForecastScenarioInflationDtoSchema.optional(),
});
export type ForecastResponseDto = z.infer<typeof ForecastResponseSchema>;

// =============================================================================
// M2-10: Savings Goals & Envelopes (Anti-Double-Allocation)
// =============================================================================

export const GoalFundingModeSchema = z.enum(GOAL_FUNDING_MODES);
export type GoalFundingModeDto = z.infer<typeof GoalFundingModeSchema>;

export const GoalStatusSchema = z.enum(GOAL_STATUSES);
export type GoalStatusDto = z.infer<typeof GoalStatusSchema>;

export const SignedNonZeroMinorAmountInputSchema =
  SignedMinorAmountInputSchema.refine(
    (value) => BigInt(value) !== 0n,
    "Allocation amountMinor must be non-zero (> 0 to allocate, < 0 to release)",
  );

export const GoalIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type GoalIdParamsDto = z.infer<typeof GoalIdParamsSchema>;

export const ListGoalsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
});
export type ListGoalsQueryDto = z.infer<typeof ListGoalsQuerySchema>;

export const GetGoalQuerySchema = z.strictObject({
  asOf: DaySchema.optional(),
});
export type GetGoalQueryDto = z.infer<typeof GetGoalQuerySchema>;

export const CreateGoalBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    name: z
      .string()
      .trim()
      .min(1, "Goal name is required")
      .max(120, "Goal name must be at most 120 characters"),
    targetMinor: PositiveMinorAmountInputSchema,
    currency: AccountCurrencyInputSchema,
    targetOn: DaySchema.nullable().optional(),
    fundingMode: GoalFundingModeSchema.optional(),
    dedicatedAccountId: UuidSchema.nullable().optional(),
    notes: z
      .string()
      .trim()
      .max(500, "Goal notes must be at most 500 characters")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.name) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message:
          "Field 'name' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "Field 'notes' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    const mode = data.fundingMode ?? "envelope";
    if (
      mode === "dedicated_account" &&
      (data.dedicatedAccountId === undefined || data.dedicatedAccountId === null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["dedicatedAccountId"],
        message:
          "dedicatedAccountId is required when fundingMode is 'dedicated_account'",
      });
    }
    if (
      mode === "envelope" &&
      data.dedicatedAccountId !== undefined &&
      data.dedicatedAccountId !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["dedicatedAccountId"],
        message:
          "dedicatedAccountId must be null or omitted when fundingMode is 'envelope'",
      });
    }
  });
export type CreateGoalBodyDto = z.infer<typeof CreateGoalBodySchema>;

export const UpdateGoalBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    name: z
      .string()
      .trim()
      .min(1, "Goal name must not be empty")
      .max(120, "Goal name must be at most 120 characters")
      .optional(),
    targetMinor: PositiveMinorAmountInputSchema.optional(),
    currency: AccountCurrencyInputSchema.optional(),
    targetOn: DaySchema.nullable().optional(),
    fundingMode: GoalFundingModeSchema.optional(),
    dedicatedAccountId: UuidSchema.nullable().optional(),
    notes: z
      .string()
      .trim()
      .max(500, "Goal notes must be at most 500 characters")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.name !== undefined && detectCardSecretInText(data.name) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message:
          "Field 'name' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "Field 'notes' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      data.fundingMode === "envelope" &&
      data.dedicatedAccountId !== undefined &&
      data.dedicatedAccountId !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["dedicatedAccountId"],
        message:
          "dedicatedAccountId must be null or omitted when switching fundingMode to 'envelope'",
      });
    }
    if (
      data.fundingMode === "dedicated_account" &&
      data.dedicatedAccountId === null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["dedicatedAccountId"],
        message:
          "dedicatedAccountId cannot be null when fundingMode is 'dedicated_account'",
      });
    }
    const hasUpdate =
      data.name !== undefined ||
      data.targetMinor !== undefined ||
      data.currency !== undefined ||
      data.targetOn !== undefined ||
      data.fundingMode !== undefined ||
      data.dedicatedAccountId !== undefined ||
      data.notes !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one goal field must be provided",
      });
    }
  });
export type UpdateGoalBodyDto = z.infer<typeof UpdateGoalBodySchema>;

export const CreateGoalAllocationBodySchema = z
  .strictObject({
    accountId: UuidSchema,
    amountMinor: SignedNonZeroMinorAmountInputSchema,
    allocatedOn: DaySchema.optional(),
    notes: z
      .string()
      .trim()
      .max(500, "Allocation notes must be at most 500 characters")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "Field 'notes' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreateGoalAllocationBodyDto = z.infer<
  typeof CreateGoalAllocationBodySchema
>;

export const GoalAccountAllocationDtoSchema = z.strictObject({
  accountId: UuidSchema,
  accountName: z.string().min(1).max(120),
  currency: CurrencySchema,
  allocatedMinor: DecimalBigIntStringSchema,
  allocatedBaseMinor: DecimalBigIntStringSchema,
});
export type GoalAccountAllocationDto = z.infer<
  typeof GoalAccountAllocationDtoSchema
>;

export const GoalAllocationEntryDtoSchema = z.strictObject({
  id: UuidSchema,
  goalId: UuidSchema,
  accountId: UuidSchema,
  accountName: z.string().min(1).max(120),
  currency: CurrencySchema,
  amountMinor: DecimalBigIntStringSchema,
  allocatedOn: DaySchema,
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type GoalAllocationEntryDto = z.infer<
  typeof GoalAllocationEntryDtoSchema
>;

export const GoalAccountAvailabilityDtoSchema = z.strictObject({
  accountId: UuidSchema,
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(120),
  kind: AccountKindSchema,
  currency: CurrencySchema,
  balanceMinor: DecimalBigIntStringSchema,
  allocatedMinor: DecimalBigIntStringSchema,
  unallocatedMinor: DecimalBigIntStringSchema,
  dedicatedGoalId: UuidSchema.nullable(),
  dedicatedGoalName: z.string().min(1).max(120).nullable(),
});
export type GoalAccountAvailabilityDto = z.infer<
  typeof GoalAccountAvailabilityDtoSchema
>;

export const GoalDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(120),
  targetMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  targetOn: DaySchema.nullable(),
  fundingMode: GoalFundingModeSchema,
  dedicatedAccountId: UuidSchema.nullable(),
  dedicatedAccountName: z.string().min(1).max(120).nullable(),
  dedicatedAccountCurrency: CurrencySchema.nullable(),
  notes: z.string().max(500).nullable(),
  baseCurrency: CurrencySchema,
  balanceUnknown: z.boolean(),
  targetBaseMinor: DecimalBigIntStringSchema,
  savedBaseMinor: DecimalBigIntStringSchema.nullable(),
  remainingBaseMinor: DecimalBigIntStringSchema.nullable(),
  progressBps: z.number().int().min(0).nullable(),
  remainingMonths: z.number().int().min(0).nullable(),
  requiredMonthlyBaseMinor: DecimalBigIntStringSchema.nullable(),
  paceMonthlyBaseMinor: DecimalBigIntStringSchema.nullable(),
  etaMonths: z.number().int().min(0).nullable(),
  status: GoalStatusSchema.nullable(),
  allocations: z.array(GoalAccountAllocationDtoSchema),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type GoalDto = z.infer<typeof GoalDtoSchema>;

export const GoalsSummaryDtoSchema = z.strictObject({
  totalGoalsCount: z.number().int().min(0),
  activeGoalsCount: z.number().int().min(0),
  completedGoalsCount: z.number().int().min(0),
  overdueGoalsCount: z.number().int().min(0),
  unknownBalanceGoalsCount: z.number().int().min(0),
  totalTargetBaseMinor: DecimalBigIntStringSchema,
  totalSavedBaseMinor: DecimalBigIntStringSchema,
  totalRemainingBaseMinor: DecimalBigIntStringSchema,
  earmarkedInExistingAccounts: z.literal(true),
});
export type GoalsSummaryDto = z.infer<typeof GoalsSummaryDtoSchema>;

export const GoalResponseSchema = z.strictObject({
  goal: GoalDtoSchema,
});
export type GoalResponseDto = z.infer<typeof GoalResponseSchema>;

export const GoalDetailResponseSchema = z.strictObject({
  goal: GoalDtoSchema,
  history: z.array(GoalAllocationEntryDtoSchema),
});
export type GoalDetailResponseDto = z.infer<typeof GoalDetailResponseSchema>;

export const GoalAllocationResponseSchema = z.strictObject({
  allocation: GoalAllocationEntryDtoSchema,
  goal: GoalDtoSchema,
  account: GoalAccountAvailabilityDtoSchema,
});
export type GoalAllocationResponseDto = z.infer<
  typeof GoalAllocationResponseSchema
>;

export const ListGoalsResponseSchema = z.strictObject({
  view: ViewSchema,
  asOf: DaySchema,
  fxEffectiveDay: DaySchema,
  baseCurrency: CurrencySchema,
  moduleEnabled: z.boolean(),
  canWrite: z.boolean(),
  summary: GoalsSummaryDtoSchema,
  goals: z.array(GoalDtoSchema),
  accounts: z.array(GoalAccountAvailabilityDtoSchema),
});
export type ListGoalsResponseDto = z.infer<typeof ListGoalsResponseSchema>;

export const ExportManifestFileSchema = z.strictObject({
  path: z
    .string()
    .regex(
      /^(?:[a-z0-9_]+\.(?:csv|json)|documents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:webp|pdf))$/,
    ),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative(),
  rows: z.number().int().nonnegative(),
});
export type ExportManifestFileDto = z.infer<typeof ExportManifestFileSchema>;

export const ExportUiPreferencesSchema = z.strictObject({
  locale: LocaleIdSchema,
  theme: ThemeIdSchema,
  colorMode: ColorModeSchema,
  layout: LayoutVariantSchema,
  preset: OnboardingPresetSchema.nullable(),
  onboardingCompleted: z.boolean(),
});
export type ExportUiPreferencesDto = z.infer<typeof ExportUiPreferencesSchema>;

export const ExportWealthPeriodSchema = z.strictObject({
  from: DaySchema.nullable(),
  to: DaySchema.nullable(),
  dayCount: z.number().int().nonnegative(),
});
export type ExportWealthPeriodDto = z.infer<typeof ExportWealthPeriodSchema>;

export const ExportInstrumentRefSchema = z.strictObject({
  id: UuidSchema,
  symbol: z.string().min(1),
  mic: z.string().nullable(),
  isin: z.string().nullable(),
  kind: z.string().min(1),
  currency: z.string().regex(/^[A-Z]{3}$/),
  scale: z.number().int().min(0),
  name: z.string().min(1),
});
export type ExportInstrumentRefDto = z.infer<typeof ExportInstrumentRefSchema>;

export const ExportBondEarlyRedemptionRefSchema = z.strictObject({
  allowed: z.boolean(),
  forfeitInterest: z.boolean().optional(),
  feeMinorPerUnit: DecimalBigIntStringSchema,
  minHoldDays: z.number().int().min(0).optional(),
  cutoffDaysBeforeMaturity: z.number().int().min(0).optional(),
  settlementBusinessDays: z.number().int().min(0).optional(),
  capFeeAtAccrued: z.boolean().optional(),
});

export const ExportBondIssueTermRefSchema = z.strictObject({
  series: z.string().min(1),
  country: z.string().min(2),
  family: z.string().min(1),
  nominalMinor: DecimalBigIntStringSchema,
  currency: z.string().regex(/^[A-Z]{3}$/),
  termMonths: z.number().int().min(1),
  periodMonths: z.number().int().min(1),
  firstPeriodRateBps: z.number().int().min(0),
  indexKind: z.string().min(1),
  marginBps: z.number().int(),
  minRateBps: z.number().int(),
  cpiDeflationFloorBps: z.number().int().optional(),
  cpiLagMonths: z.number().int().min(0).optional(),
  dayCountBasis: z.string().min(1).optional(),
  payoutMode: z.string().min(1),
  earlyRedemption: ExportBondEarlyRedemptionRefSchema,
  saleStartOn: DaySchema,
  saleEndOn: DaySchema,
  sourceUrl: z.string(),
  letterRef: z.string(),
  version: z.string(),
});
export type ExportBondIssueTermRefDto = z.infer<
  typeof ExportBondIssueTermRefSchema
>;

export const ExportContributionLimitRefSchema = z.strictObject({
  country: z.string().min(2),
  year: z.number().int().min(1999).max(2100),
  kind: z.string().min(1),
  employmentProfile: z.string().min(1),
  allowedMinor: DecimalBigIntStringSchema.nullable(),
  rateBps: z.number().int().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  source: z.string().min(1),
  effectiveFrom: DaySchema,
  version: z.number().int().min(1),
});
export type ExportContributionLimitRefDto = z.infer<
  typeof ExportContributionLimitRefSchema
>;

export const ExportMacroObservationRefSchema = z.strictObject({
  country: z.string().min(2),
  seriesKind: z.string().min(1),
  period: z.string().min(1),
  publishedAt: DaySchema,
  effectiveFrom: DaySchema,
  valueN: DecimalBigIntStringSchema,
  valueD: DecimalBigIntStringSchema,
  valueBps: DecimalBigIntStringSchema,
  source: z.string().min(1),
  sourceUrl: z.string().nullable(),
  revision: z.number().int().min(1),
  isCurrent: z.boolean(),
});
export type ExportMacroObservationRefDto = z.infer<
  typeof ExportMacroObservationRefSchema
>;

export const ExportPermittedQuoteRefSchema = z.strictObject({
  scope: z.enum(["public", "byok"]),
  scopeId: UuidSchema.optional(),
  visibility: AccountVisibilitySchema.optional(),
  source: z.string().min(1),
  instrument: z.string().min(1),
  mic: z.string(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  effectiveDay: DaySchema,
  basis: z.string().min(1),
  interval: z.string().min(1),
  valueN: DecimalBigIntStringSchema,
  valueD: DecimalBigIntStringSchema,
  unit: z.enum(["g", "oz"]).optional(),
  revision: z.number().int().min(1),
  quotedAt: InstantSchema,
});
export type ExportPermittedQuoteRefDto = z.infer<
  typeof ExportPermittedQuoteRefSchema
>;

export const ExportPermittedFxQuoteRefSchema = z.strictObject({
  source: z.string().min(1),
  instrument: z.string().min(1),
  currency: z.string().regex(/^[A-Z]{3}$/),
  effectiveDay: DaySchema,
  basis: z.string().min(1),
  valueN: DecimalBigIntStringSchema,
  valueD: DecimalBigIntStringSchema,
  tableNumber: z.string().nullable(),
  quotedAt: InstantSchema,
});
export type ExportPermittedFxQuoteRefDto = z.infer<
  typeof ExportPermittedFxQuoteRefSchema
>;

export const ExportWealthReferenceCatalogSchema = z.strictObject({
  instruments: z.array(ExportInstrumentRefSchema),
  issueTerms: z.array(ExportBondIssueTermRefSchema),
  contributionLimits: z.array(ExportContributionLimitRefSchema),
  macroObservations: z.array(ExportMacroObservationRefSchema),
  permittedQuotes: z.array(ExportPermittedQuoteRefSchema),
  permittedFxQuotes: z.array(ExportPermittedFxQuoteRefSchema),
});
export type ExportWealthReferenceCatalogDto = z.infer<
  typeof ExportWealthReferenceCatalogSchema
>;

export const ExportNonRedistributableSeriesSchema = z.strictObject({
  instrumentKey: z.string().min(1),
  source: z.string().min(1),
  currency: z.string().regex(/^[A-Z]{3}$/),
  exchange: z.string().nullable(),
  interval: z.string().min(1),
  licenseTier: z.string().min(1),
  fromDay: DaySchema,
  toDay: DaySchema,
  sampleCount: z.number().int().positive(),
  redistributable: z.literal(false),
});
export type ExportNonRedistributableSeriesDto = z.infer<
  typeof ExportNonRedistributableSeriesSchema
>;

export const ExportWealthRecoveryInstructionsSchema = z.strictObject({
  docPath: z.string().min(1),
  summary: z.string().min(1),
  csvImportEndpoint: z.string().min(1),
  csvHeader: z.string().min(1),
  steps: z.array(z.string().min(1)),
});
export type ExportWealthRecoveryInstructionsDto = z.infer<
  typeof ExportWealthRecoveryInstructionsSchema
>;

export const ExportM3v2LimitsSchema = z.strictObject({
  maxArchiveBytes: z.number().int().positive(),
  maxUncompressedBytes: z.number().int().positive(),
  maxEntries: z.number().int().positive(),
});
export type ExportM3v2LimitsDto = z.infer<typeof ExportM3v2LimitsSchema>;

export const ExportM3v2ExtensionSchema = z.strictObject({
  version: z.literal(1),
  sections: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)).min(1),
  ruleVersions: z.record(z.string().min(1).max(64), z.string().min(1).max(64)),
  limits: ExportM3v2LimitsSchema,
  limitations: z.array(z.string().min(1).max(160)),
});
export type ExportM3v2ExtensionDto = z.infer<typeof ExportM3v2ExtensionSchema>;

export const ExportWealthExtensionsSchema = z.strictObject({
  m3v2: ExportM3v2ExtensionSchema.optional(),
});
export type ExportWealthExtensionsDto = z.infer<
  typeof ExportWealthExtensionsSchema
>;

export const ExportWealthManifestV1Schema = z.strictObject({
  version: z.literal("wealth.v1"),
  view: ViewSchema,
  baseCurrency: CurrencySchema,
  country: WorkspaceCountryOutputSchema,
  timezone: z.string().min(1).max(128),
  enabledModules: z.array(ModuleKeySchema),
  uiPreferences: ExportUiPreferencesSchema,
  wealthPeriod: ExportWealthPeriodSchema,
  referenceCatalog: ExportWealthReferenceCatalogSchema,
  nonRedistributableSeries: z.array(ExportNonRedistributableSeriesSchema),
  recoveryInstructions: ExportWealthRecoveryInstructionsSchema,
  extensions: ExportWealthExtensionsSchema.optional(),
});
export type ExportWealthManifestV1Dto = z.infer<
  typeof ExportWealthManifestV1Schema
>;

export const ExportManifestSchema = z.strictObject({
  schemaVersion: z.literal("1.0.0"),
  format: z.literal("tresorium-export-v1"),
  view: ViewSchema,
  exportedAt: InstantSchema,
  workspaceId: UuidSchema,
  workspaceKind: WorkspaceKindSchema,
  baseCurrency: CurrencySchema,
  timezone: z.string().min(1).max(128),
  country: WorkspaceCountryOutputSchema,
  enabledModules: z.array(ModuleKeySchema),
  documentsIncluded: z.boolean(),
  documentsNote: z.string().min(1).max(240),
  files: z.array(ExportManifestFileSchema),
  wealth: ExportWealthManifestV1Schema,
});
export type ExportManifestDto = z.infer<typeof ExportManifestSchema>;

export const RestoreManifestLegacySchema = z.strictObject({
  schemaVersion: z.literal("1.0.0"),
  format: z.literal("tresorium-export-v1"),
  view: ViewSchema,
  exportedAt: InstantSchema,
  workspaceId: UuidSchema,
  workspaceKind: WorkspaceKindSchema,
  baseCurrency: CurrencySchema,
  timezone: z.string().min(1).max(128),
  country: WorkspaceCountryOutputSchema,
  enabledModules: z.array(z.string().min(1).max(64)),
  documentsIncluded: z.boolean(),
  documentsNote: z.string().min(1).max(240),
  files: z.array(ExportManifestFileSchema),
  wealth: ExportWealthManifestV1Schema.optional(),
});
export type RestoreManifestLegacyDto = z.infer<
  typeof RestoreManifestLegacySchema
>;

export const RestorePlanSchema = z.strictObject({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  counts: z.record(z.string().min(1).max(64), z.number().int().nonnegative()),
  missing: z.array(z.string().min(1).max(256)),
  modules: z.array(ModuleKeySchema),
});
export type RestorePlanDto = z.infer<typeof RestorePlanSchema>;

export const RestorePreviewFieldsSchema = z.strictObject({
  includePrivate: z.enum(["true", "false"]).optional(),
  includeShared: z.enum(["true", "false"]).optional(),
});
export type RestorePreviewFieldsDto = z.infer<
  typeof RestorePreviewFieldsSchema
>;

export const RestoreCommitFieldsSchema = z.strictObject({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  includePrivate: z.enum(["true", "false"]).optional(),
  includeShared: z.enum(["true", "false"]).optional(),
});
export type RestoreCommitFieldsDto = z.infer<typeof RestoreCommitFieldsSchema>;

export const OpenApiDocumentResponseSchema = z.looseObject({
  openapi: z.literal("3.0.3"),
  info: z.looseObject({
    title: z.string().min(1),
    version: z.string().min(1),
  }),
  paths: z.record(z.string(), z.unknown()),
});
export type OpenApiDocumentResponseDto = z.infer<
  typeof OpenApiDocumentResponseSchema
>;

// =============================================================================
// M2-11: Camera Capture & Safe Document Ingest (Sanitization Preflight)
// =============================================================================

export const DocumentTypeSchema = z.enum(["receipt", "invoice", "bill"]);
export type DocumentTypeDto = z.infer<typeof DocumentTypeSchema>;

export const SanitizedDocumentMimeSchema = z.enum([
  "image/webp",
  "application/pdf",
]);
export type SanitizedDocumentMimeDto = z.infer<
  typeof SanitizedDocumentMimeSchema
>;

export const VatRateBpsStringSchema = z
  .string()
  .trim()
  .regex(/^\d{1,5}$/, "Expected integer VAT rate in basis points (0-10000)")
  .refine((val) => {
    const n = Number.parseInt(val, 10);
    return Number.isInteger(n) && n >= 0 && n <= 10000;
  }, "VAT rate must be between 0 and 10000 basis points (0%-100%)");

export const SanitizeDocumentFieldsSchema = z
  .strictObject({
    docType: DocumentTypeSchema.optional(),
    visibility: AccountVisibilitySchema.optional(),
    originalFilename: z
      .string()
      .trim()
      .min(1, "Filename must not be empty")
      .max(255, "Filename must be at most 255 characters")
      .optional(),
    counterpartyTaxId: z
      .string()
      .trim()
      .max(64, "Counterparty tax ID must be at most 64 characters")
      .optional(),
    netMinor: SignedMinorAmountInputSchema.optional(),
    vatMinor: SignedMinorAmountInputSchema.optional(),
    vatRateBps: VatRateBpsStringSchema.optional(),
    capturedOn: DaySchema.optional(),
    currency: AccountCurrencyInputSchema.optional(),
    totalMinor: SignedMinorAmountInputSchema.optional(),
    vendorName: z
      .string()
      .trim()
      .max(200, "Vendor name must be at most 200 characters")
      .optional(),
    warrantyUntil: DaySchema.optional(),
    statutoryWarrantyUntil: DaySchema.optional(),
    notes: z
      .string()
      .trim()
      .max(2000, "Document notes must be at most 2000 characters")
      .optional(),
  })
  .superRefine((data, ctx) => {
    for (const [field, value] of [
      ["originalFilename", data.originalFilename],
      ["counterpartyTaxId", data.counterpartyTaxId],
      ["vendorName", data.vendorName],
      ["notes", data.notes],
    ] as const) {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        detectCardSecretInText(value) !== null
      ) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `Field '${field}' must not contain a full card number (PAN), CVV/CVC, or PIN`,
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      }
    }
  });
export type SanitizeDocumentFieldsDto = z.infer<
  typeof SanitizeDocumentFieldsSchema
>;

export const SanitizedDocumentResultDtoSchema = z.strictObject({
  mime: SanitizedDocumentMimeSchema,
  width: z.number().int().min(1).nullable(),
  height: z.number().int().min(1).nullable(),
  sizeBytes: z.number().int().min(1).max(20_971_520),
  sha256Hex: z.string().regex(/^[0-9a-f]{64}$/),
  docType: DocumentTypeSchema,
  exifStripped: z.boolean(),
  b2bFieldsPresent: z.boolean(),
});
export type SanitizedDocumentResultDto = z.infer<
  typeof SanitizedDocumentResultDtoSchema
>;

export const SanitizeDocumentResponseSchema = z.strictObject({
  document: SanitizedDocumentResultDtoSchema,
});
export type SanitizeDocumentResponseDto = z.infer<
  typeof SanitizeDocumentResponseSchema
>;

// =============================================================================
// M2-12: Envelope-Encrypted Document Storage & Two-Pass Verified Download
// =============================================================================

export const DocumentIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type DocumentIdParamsDto = z.infer<typeof DocumentIdParamsSchema>;

export const ListDocumentsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  docType: DocumentTypeSchema.optional(),
  limit: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/, "limit must be a positive integer")
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v >= 1 && v <= 100, "limit must be between 1 and 100")
    .optional(),
});
export type ListDocumentsQueryDto = z.infer<typeof ListDocumentsQuerySchema>;

export const DownloadDocumentQuerySchema = z.strictObject({
  ticket: z.string().min(1).max(4096).optional(),
});
export type DownloadDocumentQueryDto = z.infer<
  typeof DownloadDocumentQuerySchema
>;

/**
 * Strictly non-secret document metadata returned by HTTP APIs.
 * NEVER includes storage keys, storage backends, presigned URLs, or AES-GCM
 * envelope material (`wrapped_file_key`, nonces, auth tags).
 */
export const DocumentSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  docType: DocumentTypeSchema,
  mimeType: SanitizedDocumentMimeSchema,
  plainSizeBytes: z.number().int().min(1).max(20_971_520),
  width: z.number().int().min(1).nullable(),
  height: z.number().int().min(1).nullable(),
  sha256Hex: z.string().regex(/^[0-9a-f]{64}$/),
  originalFilename: z.string().max(255).nullable(),
  capturedOn: DaySchema.nullable(),
  currency: CurrencySchema.nullable(),
  totalMinor: DecimalBigIntStringSchema.nullable(),
  vendorName: z.string().max(200).nullable(),
  notes: z.string().max(2000).nullable(),
  warrantyUntil: DaySchema.nullable(),
  statutoryWarrantyUntil: DaySchema.nullable(),
  counterpartyTaxId: z.string().max(64).nullable(),
  netMinor: DecimalBigIntStringSchema.nullable(),
  vatMinor: DecimalBigIntStringSchema.nullable(),
  vatRateBps: z.number().int().min(0).max(10000).nullable(),
  sourceSettlementId: UuidSchema.nullable(),
  assetId: UuidSchema.nullable(),
  version: z.number().int().min(1),
  revision: DecimalBigIntStringSchema,
  createdAt: InstantSchema,
});
export type DocumentSummaryDto = z.infer<typeof DocumentSummaryDtoSchema>;

export const DocumentResponseSchema = z.strictObject({
  document: DocumentSummaryDtoSchema,
});
export type DocumentResponseDto = z.infer<typeof DocumentResponseSchema>;

export const ListDocumentsResponseSchema = z.strictObject({
  documents: z.array(DocumentSummaryDtoSchema),
});
export type ListDocumentsResponseDto = z.infer<
  typeof ListDocumentsResponseSchema
>;

export const DocumentTicketResponseSchema = z.strictObject({
  ticket: z.string().min(16).max(4096),
  expiresInSeconds: z.literal(60),
  expiresAt: InstantSchema,
});
export type DocumentTicketResponseDto = z.infer<
  typeof DocumentTicketResponseSchema
>;

export const ExportDocumentManifestItemSchema = z.strictObject({
  id: UuidSchema,
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  docType: DocumentTypeSchema,
  mimeType: SanitizedDocumentMimeSchema,
  plainSizeBytes: z.number().int().min(1).max(20_971_520),
  width: z.number().int().min(1).nullable(),
  height: z.number().int().min(1).nullable(),
  capturedOn: DaySchema.nullable(),
  currency: CurrencySchema.nullable(),
  totalMinor: DecimalBigIntStringSchema.nullable(),
  vendorName: z.string().max(200).nullable(),
  notes: z.string().max(2000).nullable(),
  warrantyUntil: DaySchema.nullable(),
  statutoryWarrantyUntil: DaySchema.nullable(),
  counterpartyTaxId: z.string().max(64).nullable(),
  netMinor: DecimalBigIntStringSchema.nullable(),
  vatMinor: DecimalBigIntStringSchema.nullable(),
  vatRateBps: z.number().int().min(0).max(10000).nullable(),
  originalFilename: z.string().max(255).nullable(),
  assetId: UuidSchema.nullable().optional(),
  plainSha256Hex: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: InstantSchema,
  zipPath: z
    .string()
    .regex(
      /^documents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:webp|pdf)$/,
    ),
});
export type ExportDocumentManifestItemDto = z.infer<
  typeof ExportDocumentManifestItemSchema
>;

// =============================================================================
// M2-13: Document-Transaction Matching, N:M Links, Receipt Items & Splits
// =============================================================================

export const NonNegativeMinorAmountInputSchema = z
  .string()
  .trim()
  .max(
    MAX_PG_BIGINT_INPUT_CHARS,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  )
  .regex(/^(?:0|[1-9]\d*)$/, "Expected non-negative base-10 integer string")
  .refine(
    isPgBigIntDecimalString,
    "MONEY_OVERFLOW: integer exceeds PostgreSQL signed 64-bit bigint bounds",
  );

export const ReceiptItemDtoSchema = z.strictObject({
  id: UuidSchema,
  documentId: UuidSchema,
  lineNo: z.number().int().min(1),
  label: z.string().min(1).max(200),
  quantityMilli: z.number().int().min(1),
  grossMinor: DecimalBigIntStringSchema,
  discountMinor: DecimalBigIntStringSchema,
  amountMinor: DecimalBigIntStringSchema,
  categoryId: UuidSchema.nullable(),
  assetId: UuidSchema.nullable(),
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ReceiptItemDto = z.infer<typeof ReceiptItemDtoSchema>;

export const DocumentTransactionLinkDtoSchema = z.strictObject({
  id: UuidSchema,
  documentId: UuidSchema,
  transactionId: UuidSchema,
  allocatedMinor: DecimalBigIntStringSchema,
  transactionBookedOn: DaySchema,
  transactionAmountMinor: DecimalBigIntStringSchema,
  transactionCurrency: CurrencySchema,
  transactionPayee: z.string().max(240),
  transactionTitle: z.string().max(512),
  transactionAccountId: UuidSchema,
  transactionStatus: z.enum(["posted", "voided"]),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type DocumentTransactionLinkDto = z.infer<
  typeof DocumentTransactionLinkDtoSchema
>;

export const DocumentDetailTotalsDtoSchema = z.strictObject({
  allocatedTotalMinor: DecimalBigIntStringSchema,
  itemsGrossMinor: DecimalBigIntStringSchema,
  itemsDiscountMinor: DecimalBigIntStringSchema,
  itemsNetMinor: DecimalBigIntStringSchema,
  documentTotalMatchesItems: z.boolean().nullable(),
});
export type DocumentDetailTotalsDto = z.infer<
  typeof DocumentDetailTotalsDtoSchema
>;

export const DocumentDetailResponseSchema = z.strictObject({
  canWrite: z.boolean(),
  moduleEnabled: z.boolean(),
  document: DocumentSummaryDtoSchema,
  items: z.array(ReceiptItemDtoSchema),
  links: z.array(DocumentTransactionLinkDtoSchema),
  totals: DocumentDetailTotalsDtoSchema,
});
export type DocumentDetailResponseDto = z.infer<
  typeof DocumentDetailResponseSchema
>;

export const UpdateDocumentMetadataBodySchema = z
  .strictObject({
    docType: DocumentTypeSchema.optional(),
    vendorName: z
      .string()
      .trim()
      .max(200, "Vendor name must be at most 200 characters")
      .nullable()
      .optional(),
    notes: z
      .string()
      .trim()
      .max(2000, "Document notes must be at most 2000 characters")
      .nullable()
      .optional(),
    originalFilename: z
      .string()
      .trim()
      .min(1, "Filename must not be empty")
      .max(255, "Filename must be at most 255 characters")
      .nullable()
      .optional(),
    capturedOn: DaySchema.nullable().optional(),
    currency: AccountCurrencyInputSchema.nullable().optional(),
    totalMinor: SignedMinorAmountInputSchema.nullable().optional(),
    warrantyUntil: DaySchema.nullable().optional(),
    statutoryWarrantyUntil: DaySchema.nullable().optional(),
    counterpartyTaxId: z
      .string()
      .trim()
      .max(64, "Counterparty tax ID must be at most 64 characters")
      .nullable()
      .optional(),
    netMinor: SignedMinorAmountInputSchema.nullable().optional(),
    vatMinor: SignedMinorAmountInputSchema.nullable().optional(),
    vatRateBps: z.number().int().min(0).max(10000).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    for (const [field, value] of [
      ["vendorName", data.vendorName],
      ["notes", data.notes],
      ["originalFilename", data.originalFilename],
      ["counterpartyTaxId", data.counterpartyTaxId],
    ] as const) {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        detectCardSecretInText(value) !== null
      ) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `Field '${field}' must not contain a full card number (PAN), CVV/CVC, or PIN`,
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      }
    }
  });
export type UpdateDocumentMetadataBodyDto = z.infer<
  typeof UpdateDocumentMetadataBodySchema
>;

export const DocumentSuggestionsQuerySchema = z.strictObject({
  day: DaySchema.optional(),
  amountMinor: SignedMinorAmountInputSchema.optional(),
  currency: AccountCurrencyInputSchema.optional(),
  windowDays: z
    .string()
    .trim()
    .regex(/^(?:0|[1-9]\d?)$/, "windowDays must be an integer between 0 and 90")
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v >= 0 && v <= 90, "windowDays must be between 0 and 90")
    .optional(),
  allowInflow: z.enum(["true", "false"]).optional(),
  limit: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/, "limit must be a positive integer")
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v >= 1 && v <= 100, "limit must be between 1 and 100")
    .optional(),
});
export type DocumentSuggestionsQueryDto = z.infer<
  typeof DocumentSuggestionsQuerySchema
>;

export const DocumentMatchCandidateDtoSchema = z.strictObject({
  transactionId: UuidSchema,
  accountId: UuidSchema,
  bookedOn: DaySchema,
  occurredOn: DaySchema.nullable(),
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  payee: z.string().max(240),
  title: z.string().max(512),
  dayDistance: z.number().int().min(0),
  allocatedMinor: DecimalBigIntStringSchema,
  remainingUnallocatedMinor: DecimalBigIntStringSchema,
  alreadyLinkedToDocument: z.boolean(),
});
export type DocumentMatchCandidateDto = z.infer<
  typeof DocumentMatchCandidateDtoSchema
>;

export const DocumentSuggestionsResponseSchema = z.strictObject({
  documentId: UuidSchema,
  day: DaySchema.nullable(),
  currency: CurrencySchema.nullable(),
  targetMinor: DecimalBigIntStringSchema.nullable(),
  windowDays: z.number().int().min(0).max(90),
  autoLinkedCount: z.literal(0),
  candidates: z.array(DocumentMatchCandidateDtoSchema),
});
export type DocumentSuggestionsResponseDto = z.infer<
  typeof DocumentSuggestionsResponseSchema
>;

export const DocumentLinkInputSchema = z.strictObject({
  transactionId: UuidSchema,
  allocatedMinor: PositiveMinorAmountInputSchema,
});
export type DocumentLinkInputDto = z.infer<typeof DocumentLinkInputSchema>;

export const ReplaceDocumentLinksBodySchema = z.strictObject({
  links: z
    .array(DocumentLinkInputSchema)
    .max(100, "A document can be linked to at most 100 transactions"),
});
export type ReplaceDocumentLinksBodyDto = z.infer<
  typeof ReplaceDocumentLinksBodySchema
>;

export const ReceiptItemInputSchema = z
  .strictObject({
    id: UuidSchema.optional(),
    revision: PositiveRevisionInputSchema.optional(),
    label: z
      .string()
      .trim()
      .min(1, "Receipt item label is required")
      .max(200, "Receipt item label must be at most 200 characters"),
    quantityMilli: z
      .number()
      .int()
      .min(1, "Quantity must be strictly positive")
      .max(1_000_000_000)
      .optional(),
    grossMinor: NonNegativeMinorAmountInputSchema,
    discountMinor: NonNegativeMinorAmountInputSchema.optional(),
    amountMinor: SignedMinorAmountInputSchema.optional(),
    categoryId: UuidSchema.nullable().optional(),
    assetId: UuidSchema.nullable().optional(),
    notes: z
      .string()
      .trim()
      .max(500, "Receipt item notes must be at most 500 characters")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    for (const [field, value] of [
      ["label", data.label],
      ["notes", data.notes],
    ] as const) {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        detectCardSecretInText(value) !== null
      ) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `Field '${field}' must not contain a full card number (PAN), CVV/CVC, or PIN`,
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      }
    }
    if (data.amountMinor !== undefined) {
      const gross = BigInt(data.grossMinor);
      const discount = BigInt(data.discountMinor ?? "0");
      const expected = gross - discount;
      if (BigInt(data.amountMinor) !== expected) {
        ctx.addIssue({
          code: "custom",
          path: ["amountMinor"],
          message: "amountMinor must equal grossMinor - discountMinor",
        });
      }
    }
  });
export type ReceiptItemInputDto = z.infer<typeof ReceiptItemInputSchema>;

export const ReplaceReceiptItemsBodySchema = z.strictObject({
  items: z
    .array(ReceiptItemInputSchema)
    .max(200, "A receipt can contain at most 200 line items"),
  validateTotal: z.boolean().optional(),
  expectedDocumentRevision: PositiveRevisionInputSchema.optional(),
});
export type ReplaceReceiptItemsBodyDto = z.infer<
  typeof ReplaceReceiptItemsBodySchema
>;

export const ApplyReceiptItemsBodySchema = z.strictObject({
  transactionId: UuidSchema.optional(),
  fallbackCategoryId: UuidSchema.optional(),
});
export type ApplyReceiptItemsBodyDto = z.infer<
  typeof ApplyReceiptItemsBodySchema
>;

export const ApplyReceiptItemsResponseSchema = z.strictObject({
  canWrite: z.boolean(),
  moduleEnabled: z.boolean(),
  document: DocumentSummaryDtoSchema,
  items: z.array(ReceiptItemDtoSchema),
  links: z.array(DocumentTransactionLinkDtoSchema),
  totals: DocumentDetailTotalsDtoSchema,
  transaction: TransactionDtoSchema,
  appliedSplitsCount: z.number().int().min(1),
});
export type ApplyReceiptItemsResponseDto = z.infer<
  typeof ApplyReceiptItemsResponseSchema
>;

export const CreateDocumentTransactionBodySchema = z
  .strictObject({
    accountId: UuidSchema,
    bookedOn: DaySchema.optional(),
    occurredOn: DaySchema.nullable().optional(),
    amountMinor: SignedNonZeroMinorAmountInputSchema.optional(),
    allocatedMinor: PositiveMinorAmountInputSchema.optional(),
    payee: z
      .string()
      .trim()
      .max(240, "Payee must be at most 240 characters")
      .optional(),
    title: z
      .string()
      .trim()
      .max(512, "Title must be at most 512 characters")
      .optional(),
    categoryId: UuidSchema.nullable().optional(),
    paymentMethodId: UuidSchema.nullable().optional(),
    taxDeductiblePctBps: z
      .number()
      .int()
      .min(0)
      .max(10000)
      .nullable()
      .optional(),
    costCenter: z
      .string()
      .trim()
      .max(120, "Cost center must be at most 120 characters")
      .nullable()
      .optional(),
  })
  .superRefine((data, ctx) => {
    for (const [field, value] of [
      ["payee", data.payee],
      ["title", data.title],
      ["costCenter", data.costCenter],
    ] as const) {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        detectCardSecretInText(value) !== null
      ) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `Field '${field}' must not contain a full card number (PAN), CVV/CVC, or PIN`,
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      }
    }
  });
export type CreateDocumentTransactionBodyDto = z.infer<
  typeof CreateDocumentTransactionBodySchema
>;

export const CreateDocumentTransactionResponseSchema = z.strictObject({
  canWrite: z.boolean(),
  moduleEnabled: z.boolean(),
  document: DocumentSummaryDtoSchema,
  items: z.array(ReceiptItemDtoSchema),
  links: z.array(DocumentTransactionLinkDtoSchema),
  totals: DocumentDetailTotalsDtoSchema,
  transaction: TransactionDtoSchema,
});
export type CreateDocumentTransactionResponseDto = z.infer<
  typeof CreateDocumentTransactionResponseSchema
>;

// =============================================================================
// M2-14: Document Archive, PostgreSQL `simple` FTS & 30/7-Day Warranty Alerts
// =============================================================================

export const DOCUMENT_WARRANTY_KINDS = ["warranty", "statutory"] as const;
export const DocumentWarrantyKindSchema = z.enum(DOCUMENT_WARRANTY_KINDS);
export type DocumentWarrantyKindDto = z.infer<
  typeof DocumentWarrantyKindSchema
>;

export const DOCUMENT_WARRANTY_ALERT_STATUSES = [
  "active",
  "acknowledged",
  "cancelled",
] as const;
export const DocumentWarrantyAlertStatusSchema = z.enum(
  DOCUMENT_WARRANTY_ALERT_STATUSES,
);
export type DocumentWarrantyAlertStatusDto = z.infer<
  typeof DocumentWarrantyAlertStatusSchema
>;

export const DOCUMENT_WARRANTY_ALERT_WINDOWS = [30, 7] as const;
export const DocumentWarrantyAlertWindowSchema = z.union([
  z.literal(30),
  z.literal(7),
]);
export type DocumentWarrantyAlertWindowDto = z.infer<
  typeof DocumentWarrantyAlertWindowSchema
>;

export const DOCUMENT_WARRANTY_FILTER_STATUSES = [
  "all",
  "active",
  "expiring_30",
  "expiring_7",
  "expired",
] as const;
export const DocumentWarrantyFilterStatusSchema = z.enum(
  DOCUMENT_WARRANTY_FILTER_STATUSES,
);
export type DocumentWarrantyFilterStatusDto = z.infer<
  typeof DocumentWarrantyFilterStatusSchema
>;

export const DocumentWarrantyAlertIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type DocumentWarrantyAlertIdParamsDto = z.infer<
  typeof DocumentWarrantyAlertIdParamsSchema
>;

export const SearchDocumentsQuerySchema = z
  .strictObject({
    q: z.string().trim().max(256).optional(),
    view: ViewSchema.optional(),
    docType: DocumentTypeSchema.optional(),
    warrantyStatus: DocumentWarrantyFilterStatusSchema.optional(),
    hasWarranty: z.enum(["true", "false"]).optional(),
    from: DaySchema.optional(),
    to: DaySchema.optional(),
    asOf: DaySchema.optional(),
    limit: z
      .string()
      .trim()
      .regex(/^[1-9]\d*$/, "limit must be a positive integer")
      .transform((v) => Number.parseInt(v, 10))
      .refine((v) => v >= 1 && v <= 100, "limit must be between 1 and 100")
      .optional(),
    offset: z
      .string()
      .trim()
      .regex(/^(?:0|[1-9]\d*)$/, "offset must be a non-negative integer")
      .transform((v) => Number.parseInt(v, 10))
      .refine((v) => v >= 0 && v <= 10000, "offset must be between 0 and 10000")
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from > data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "to date must be on or after from date",
      });
    }
  });
export type SearchDocumentsQueryDto = z.infer<typeof SearchDocumentsQuerySchema>;

export const DocumentSearchFacetsDtoSchema = z.strictObject({
  receipt: z.number().int().nonnegative(),
  invoice: z.number().int().nonnegative(),
  bill: z.number().int().nonnegative(),
});
export type DocumentSearchFacetsDto = z.infer<
  typeof DocumentSearchFacetsDtoSchema
>;

export const DocumentWarrantyFacetsDtoSchema = z.strictObject({
  active: z.number().int().nonnegative(),
  expiring30: z.number().int().nonnegative(),
  expiring7: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
});
export type DocumentWarrantyFacetsDto = z.infer<
  typeof DocumentWarrantyFacetsDtoSchema
>;

export const DocumentSearchHitDtoSchema = z.strictObject({
  document: DocumentSummaryDtoSchema,
  rank: z.number().nonnegative(),
  itemCount: z.number().int().nonnegative(),
  matchedItems: z.array(z.string().min(1).max(200)),
  warrantyDaysRemaining: z.number().int().nullable(),
  statutoryWarrantyDaysRemaining: z.number().int().nullable(),
  activeAlertCount: z.number().int().nonnegative(),
  targetPath: z
    .string()
    .regex(
      /^\/receipts\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    ),
});
export type DocumentSearchHitDto = z.infer<typeof DocumentSearchHitDtoSchema>;

export const SearchDocumentsResponseSchema = z.strictObject({
  view: ViewSchema,
  query: z.string().max(256),
  asOf: DaySchema,
  moduleEnabled: z.boolean(),
  canWrite: z.boolean(),
  totalCount: z.number().int().nonnegative(),
  facets: DocumentSearchFacetsDtoSchema,
  warrantyFacets: DocumentWarrantyFacetsDtoSchema,
  items: z.array(DocumentSearchHitDtoSchema),
});
export type SearchDocumentsResponseDto = z.infer<
  typeof SearchDocumentsResponseSchema
>;

export const DocumentWarrantyAlertDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  documentId: UuidSchema,
  assetId: UuidSchema.nullable(),
  docType: DocumentTypeSchema,
  vendorName: z.string().max(200).nullable(),
  originalFilename: z.string().max(255).nullable(),
  warrantyKind: DocumentWarrantyKindSchema,
  dueOn: DaySchema,
  windowDays: DocumentWarrantyAlertWindowSchema,
  daysRemaining: z.number().int(),
  status: DocumentWarrantyAlertStatusSchema,
  targetPath: z
    .string()
    .regex(
      /^\/receipts\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    ),
  notifiedAt: InstantSchema,
  cancelledAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type DocumentWarrantyAlertDto = z.infer<
  typeof DocumentWarrantyAlertDtoSchema
>;

export const ListDocumentWarrantyAlertsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
  includeAcknowledged: z.enum(["true", "false"]).optional(),
});
export type ListDocumentWarrantyAlertsQueryDto = z.infer<
  typeof ListDocumentWarrantyAlertsQuerySchema
>;

export const ListDocumentWarrantyAlertsResponseSchema = z.strictObject({
  view: ViewSchema,
  asOf: DaySchema,
  moduleEnabled: z.boolean(),
  canWrite: z.boolean(),
  alerts: z.array(DocumentWarrantyAlertDtoSchema),
});
export type ListDocumentWarrantyAlertsResponseDto = z.infer<
  typeof ListDocumentWarrantyAlertsResponseSchema
>;

export const DocumentWarrantyAlertResponseSchema = z.strictObject({
  alert: DocumentWarrantyAlertDtoSchema,
});
export type DocumentWarrantyAlertResponseDto = z.infer<
  typeof DocumentWarrantyAlertResponseSchema
>;

export const EvaluateDocumentWarrantyAlertsBodySchema = z.strictObject({
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
  documentId: UuidSchema.optional(),
});
export type EvaluateDocumentWarrantyAlertsBodyDto = z.infer<
  typeof EvaluateDocumentWarrantyAlertsBodySchema
>;

export const EvaluateDocumentWarrantyAlertsResponseSchema = z.strictObject({
  evaluatedAsOf: DaySchema,
  moduleEnabled: z.boolean(),
  cancelledStaleCount: z.number().int().nonnegative(),
  insertedAlerts: z.array(DocumentWarrantyAlertDtoSchema),
});
export type EvaluateDocumentWarrantyAlertsResponseDto = z.infer<
  typeof EvaluateDocumentWarrantyAlertsResponseSchema
>;

// =============================================================================
// M2-15: Secure AI Transport, Per-User Opt-In Consent & Private-DEK BYOK Settings
// =============================================================================

export const AI_PROVIDER_MODES = [
  "disabled",
  "cloud_byok",
  "local_operator",
] as const;
export const AiProviderModeSchema = z.enum(AI_PROVIDER_MODES);
export type AiProviderModeDto = z.infer<typeof AiProviderModeSchema>;

export const AI_CLOUD_PROVIDERS = [
  "openai",
  "anthropic",
  "gemini",
  "openai_compatible",
] as const;
export const AiCloudProviderSchema = z.enum(AI_CLOUD_PROVIDERS);
export type AiCloudProviderDto = z.infer<typeof AiCloudProviderSchema>;

export const AI_CLOUD_PROTOCOL_PROFILES = [
  "openai_responses",
  "openai_chat_completions",
  "anthropic_messages",
  "gemini_generate_content",
] as const;
export const AiCloudProtocolProfileSchema = z.enum(AI_CLOUD_PROTOCOL_PROFILES);
export type AiCloudProtocolProfileDto = z.infer<
  typeof AiCloudProtocolProfileSchema
>;

export const AI_PURPOSES = [
  "receipt_ocr",
  "category_suggestions",
  "bank_pdf_preview",
  "assistant",
] as const;
export const AiPurposeSchema = z.enum(AI_PURPOSES);
export type AiPurposeDto = z.infer<typeof AiPurposeSchema>;

export const AiConsentsDtoSchema = z.strictObject({
  receiptOcr: z.boolean(),
  categorySuggestions: z.boolean(),
  bankPdfPreview: z.boolean(),
  assistant: z.boolean(),
  updatedAt: InstantSchema.nullable(),
});
export type AiConsentsDto = z.infer<typeof AiConsentsDtoSchema>;

export const AiConsentsInputSchema = z.strictObject({
  receiptOcr: z.boolean().optional(),
  categorySuggestions: z.boolean().optional(),
  bankPdfPreview: z.boolean().optional(),
  assistant: z.boolean().optional(),
});
export type AiConsentsInputDto = z.infer<typeof AiConsentsInputSchema>;

export const AiLocalOperatorStatusDtoSchema = z.strictObject({
  available: z.boolean(),
  host: z.string().max(255).nullable(),
  protocolProfile: z.string().max(64).nullable(),
});
export type AiLocalOperatorStatusDto = z.infer<
  typeof AiLocalOperatorStatusDtoSchema
>;

export const AiDisclosuresDtoSchema = z.strictObject({
  transmissionScopes: z.strictObject({
    receiptOcr: z.string().min(1).max(500),
    categorySuggestions: z.string().min(1).max(500),
    bankPdfPreview: z.string().min(1).max(500),
    assistant: z.string().min(1).max(500),
  }),
  costPolicy: z.strictObject({
    cloudByok: z.string().min(1).max(500),
    localOperator: z.string().min(1).max(500),
  }),
});
export type AiDisclosuresDto = z.infer<typeof AiDisclosuresDtoSchema>;

export const AiSettingsResponseSchema = z.strictObject({
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  canWrite: z.boolean(),
  providerMode: AiProviderModeSchema,
  cloudProvider: AiCloudProviderSchema.nullable(),
  cloudBaseUrl: z.string().max(255).nullable(),
  cloudProtocolProfile: AiCloudProtocolProfileSchema.nullable(),
  effectiveRecipientHost: z.string().max(255).nullable(),
  modelName: z.string().max(128).nullable(),
  localModelName: z.string().max(128).nullable(),
  hasApiKey: z.boolean(),
  apiKeyHint: z.string().max(16).nullable(),
  consents: AiConsentsDtoSchema,
  localOperator: AiLocalOperatorStatusDtoSchema,
  disclosures: AiDisclosuresDtoSchema,
  updatedAt: InstantSchema.nullable(),
  revision: DecimalBigIntStringSchema,
});
export type AiSettingsResponseDto = z.infer<typeof AiSettingsResponseSchema>;

export const PutAiSettingsBodySchema = z
  .strictObject({
    providerMode: AiProviderModeSchema.optional(),
    cloudProvider: AiCloudProviderSchema.nullable().optional(),
    cloudBaseUrl: z
      .string()
      .trim()
      .max(255, "Cloud base URL must be at most 255 characters")
      .nullable()
      .optional(),
    cloudProtocolProfile: AiCloudProtocolProfileSchema.nullable().optional(),
    recipientChangeConfirmed: z.boolean().optional(),
    modelName: z
      .string()
      .trim()
      .min(1, "Model name must not be empty")
      .max(128, "Model name must be at most 128 characters")
      .nullable()
      .optional(),
    localModelName: z
      .string()
      .trim()
      .min(1, "Local model name must not be empty")
      .max(128, "Local model name must be at most 128 characters")
      .nullable()
      .optional(),
    apiKey: z
      .string()
      .trim()
      .min(8, "BYOK API key must be at least 8 characters")
      .max(512, "BYOK API key must be at most 512 characters")
      .regex(
        /^[\x21-\x7e]+$/,
        "BYOK API key must contain printable ASCII characters without spaces",
      )
      .optional(),
    consents: AiConsentsInputSchema.optional(),
    revision: PositiveRevisionInputSchema.optional(),
  })
  .superRefine((data, ctx) => {
    for (const [field, val] of [
      ["cloudBaseUrl", data.cloudBaseUrl],
      ["modelName", data.modelName],
      ["localModelName", data.localModelName],
    ] as const) {
      if (
        typeof val === "string" &&
        val.length > 0 &&
        detectCardSecretInText(val) !== null
      ) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `Field '${field}' must not contain a full card number (PAN), CVV/CVC, or PIN`,
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      }
    }

    if (
      (data.cloudProvider === "anthropic" || data.cloudProvider === "gemini") &&
      typeof data.cloudBaseUrl === "string" &&
      data.cloudBaseUrl.length > 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["cloudBaseUrl"],
        message: `Native provider '${data.cloudProvider}' strictly pins its official host and does not accept a custom cloudBaseUrl`,
        params: { errorCode: "AI_URL_FORBIDDEN" },
      });
    }

    if (
      data.cloudProvider !== undefined &&
      data.cloudProvider !== null &&
      data.cloudProtocolProfile !== undefined &&
      data.cloudProtocolProfile !== null
    ) {
      const compat =
        (data.cloudProvider === "anthropic" &&
          data.cloudProtocolProfile === "anthropic_messages") ||
        (data.cloudProvider === "gemini" &&
          data.cloudProtocolProfile === "gemini_generate_content") ||
        ((data.cloudProvider === "openai" ||
          data.cloudProvider === "openai_compatible") &&
          (data.cloudProtocolProfile === "openai_responses" ||
            data.cloudProtocolProfile === "openai_chat_completions"));
      if (!compat) {
        ctx.addIssue({
          code: "custom",
          path: ["cloudProtocolProfile"],
          message: `Protocol profile '${data.cloudProtocolProfile}' is incompatible with cloudProvider '${data.cloudProvider}'`,
        });
      }
    }
  });
export type PutAiSettingsBodyDto = z.infer<typeof PutAiSettingsBodySchema>;

export const RevokeAiConsentBodySchema = z.strictObject({
  wipeKey: z.boolean().optional(),
});
export type RevokeAiConsentBodyDto = z.infer<typeof RevokeAiConsentBodySchema>;

// =============================================================================
// M2-16: AI Receipt OCR, Category Suggestions & Optional Bank PDF Preview Drafts
// =============================================================================

export const AI_DRAFT_KINDS = [
  "receipt_ocr",
  "category_suggestion",
  "bank_pdf_preview",
] as const;
export const AiDraftKindSchema = z.enum(AI_DRAFT_KINDS);
export type AiDraftKindDto = z.infer<typeof AiDraftKindSchema>;

export const AI_DRAFT_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "expired",
] as const;
export const AiDraftStatusSchema = z.enum(AI_DRAFT_STATUSES);
export type AiDraftStatusDto = z.infer<typeof AiDraftStatusSchema>;

export const AI_ACTIVE_PROVIDER_MODES = [
  "cloud_byok",
  "local_operator",
] as const;
export const AiActiveProviderModeSchema = z.enum(AI_ACTIVE_PROVIDER_MODES);
export type AiActiveProviderModeDto = z.infer<typeof AiActiveProviderModeSchema>;

export const AiDraftIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type AiDraftIdParamsDto = z.infer<typeof AiDraftIdParamsSchema>;

export const AiReceiptDraftItemDtoSchema = z.strictObject({
  label: z.string().min(1).max(200),
  minor: DecimalBigIntStringSchema,
  categoryId: UuidSchema.nullable(),
});
export type AiReceiptDraftItemDto = z.infer<typeof AiReceiptDraftItemDtoSchema>;

export const AiReceiptOcrPayloadDtoSchema = z.strictObject({
  vendor: z.string().min(1).max(200).nullable(),
  day: DaySchema.nullable(),
  currency: CurrencySchema.nullable(),
  minor: DecimalBigIntStringSchema.nullable(),
  items: z.array(AiReceiptDraftItemDtoSchema).max(100),
  suggestedTransactionIds: z.array(UuidSchema),
});
export type AiReceiptOcrPayloadDto = z.infer<
  typeof AiReceiptOcrPayloadDtoSchema
>;

export const AiCategorySuggestionPayloadDtoSchema = z.strictObject({
  transactionId: UuidSchema,
  categoryId: UuidSchema,
  categoryName: z.string().min(1).max(80),
  rationale: z.string().min(1).max(500).nullable(),
});
export type AiCategorySuggestionPayloadDto = z.infer<
  typeof AiCategorySuggestionPayloadDtoSchema
>;

export const AiBankPdfPreviewRowDtoSchema = z.strictObject({
  bookedOn: DaySchema,
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  payee: z.string().max(240),
  memo: z.string().max(512),
});
export type AiBankPdfPreviewRowDto = z.infer<
  typeof AiBankPdfPreviewRowDtoSchema
>;

export const AiBankPdfPreviewPayloadDtoSchema = z.strictObject({
  rows: z.array(AiBankPdfPreviewRowDtoSchema).max(500),
});
export type AiBankPdfPreviewPayloadDto = z.infer<
  typeof AiBankPdfPreviewPayloadDtoSchema
>;

export const AiDraftDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  draftKind: AiDraftKindSchema,
  documentId: UuidSchema.nullable(),
  transactionId: UuidSchema.nullable(),
  status: AiDraftStatusSchema,
  aiGenerated: z.literal(true),
  requiresApproval: z.boolean(),
  providerMode: AiActiveProviderModeSchema,
  modelName: z.string().min(1).max(128),
  receiptOcr: AiReceiptOcrPayloadDtoSchema.nullable(),
  categorySuggestion: AiCategorySuggestionPayloadDtoSchema.nullable(),
  bankPdfPreview: AiBankPdfPreviewPayloadDtoSchema.nullable(),
  createdByUserId: UuidSchema,
  decidedByUserId: UuidSchema.nullable(),
  decidedAt: InstantSchema.nullable(),
  expiresAt: InstantSchema,
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type AiDraftDto = z.infer<typeof AiDraftDtoSchema>;

export const AiDraftResponseSchema = z.strictObject({
  draft: AiDraftDtoSchema,
});
export type AiDraftResponseDto = z.infer<typeof AiDraftResponseSchema>;

export const ExtractDocumentBodySchema = z.strictObject({
  windowDays: z.number().int().min(0).max(90).optional(),
});
export type ExtractDocumentBodyDto = z.infer<typeof ExtractDocumentBodySchema>;

export const ExtractBankPdfPreviewBodySchema = z.strictObject({});
export type ExtractBankPdfPreviewBodyDto = z.infer<
  typeof ExtractBankPdfPreviewBodySchema
>;

export const SuggestTransactionCategoryBodySchema = z.strictObject({});
export type SuggestTransactionCategoryBodyDto = z.infer<
  typeof SuggestTransactionCategoryBodySchema
>;

export const SuggestTransactionCategoryResponseSchema = z.strictObject({
  source: z.enum(["deterministic_rule", "ai_draft", "none"]),
  aiCalls: z.number().int().nonnegative(),
  categoryId: UuidSchema.nullable(),
  ruleId: UuidSchema.nullable(),
  draft: AiDraftDtoSchema.nullable(),
});
export type SuggestTransactionCategoryResponseDto = z.infer<
  typeof SuggestTransactionCategoryResponseSchema
>;

export const ListAiDraftsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  draftKind: AiDraftKindSchema.optional(),
  status: AiDraftStatusSchema.optional(),
  documentId: UuidSchema.optional(),
  transactionId: UuidSchema.optional(),
  limit: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/, "limit must be a positive integer")
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v >= 1 && v <= 100, "limit must be between 1 and 100")
    .optional(),
});
export type ListAiDraftsQueryDto = z.infer<typeof ListAiDraftsQuerySchema>;

export const ListAiDraftsResponseSchema = z.strictObject({
  view: ViewSchema,
  moduleEnabled: z.boolean(),
  receiptsModuleEnabled: z.boolean(),
  aiAssistantModuleEnabled: z.boolean(),
  canWrite: z.boolean(),
  drafts: z.array(AiDraftDtoSchema),
  pendingTotalCount: z.number().int().min(0).optional(),
});
export type ListAiDraftsResponseDto = z.infer<typeof ListAiDraftsResponseSchema>;

export const ApproveAiDraftReceiptItemInputSchema = z.strictObject({
  label: z
    .string()
    .trim()
    .min(1, "Receipt item label is required")
    .max(200, "Receipt item label must be at most 200 characters"),
  minor: SignedMinorAmountInputSchema,
  categoryId: UuidSchema.nullable().optional(),
});
export type ApproveAiDraftReceiptItemInputDto = z.infer<
  typeof ApproveAiDraftReceiptItemInputSchema
>;

export const ApproveAiDraftBankPdfRowInputSchema = z.strictObject({
  bookedOn: DaySchema,
  amountMinor: SignedNonZeroMinorAmountInputSchema,
  currency: AccountCurrencyInputSchema,
  payee: z.string().trim().max(240, "Payee must be at most 240 characters"),
  memo: z.string().trim().max(512, "Memo must be at most 512 characters"),
});
export type ApproveAiDraftBankPdfRowInputDto = z.infer<
  typeof ApproveAiDraftBankPdfRowInputSchema
>;

export const ApproveAiDraftBodySchema = z
  .strictObject({
    vendor: z
      .string()
      .trim()
      .max(200, "Vendor name must be at most 200 characters")
      .nullable()
      .optional(),
    day: DaySchema.nullable().optional(),
    currency: AccountCurrencyInputSchema.nullable().optional(),
    minor: PositiveMinorAmountInputSchema.nullable().optional(),
    items: z
      .array(ApproveAiDraftReceiptItemInputSchema)
      .max(100, "At most 100 receipt items are allowed")
      .optional(),
    applyItems: z.boolean().optional(),
    transactionId: UuidSchema.optional(),
    fallbackCategoryId: UuidSchema.optional(),
    categoryId: UuidSchema.optional(),
    rows: z
      .array(ApproveAiDraftBankPdfRowInputSchema)
      .max(500, "At most 500 bank statement preview rows are allowed")
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (
      typeof data.vendor === "string" &&
      data.vendor.length > 0 &&
      detectCardSecretInText(data.vendor) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["vendor"],
        message:
          "Field 'vendor' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.items) {
      for (let i = 0; i < data.items.length; i += 1) {
        if (detectCardSecretInText(data.items[i]!.label) !== null) {
          ctx.addIssue({
            code: "custom",
            path: ["items", i, "label"],
            message:
              "Receipt item label must not contain a full card number (PAN), CVV/CVC, or PIN",
            params: { errorCode: "CARD_SECRET_FORBIDDEN" },
          });
        }
      }
    }
    if (data.rows) {
      for (let i = 0; i < data.rows.length; i += 1) {
        const row = data.rows[i]!;
        if (row.payee.length > 0 && detectCardSecretInText(row.payee) !== null) {
          ctx.addIssue({
            code: "custom",
            path: ["rows", i, "payee"],
            message:
              "Bank PDF preview payee must not contain a full card number (PAN), CVV/CVC, or PIN",
            params: { errorCode: "CARD_SECRET_FORBIDDEN" },
          });
        }
        if (row.memo.length > 0 && detectCardSecretInText(row.memo) !== null) {
          ctx.addIssue({
            code: "custom",
            path: ["rows", i, "memo"],
            message:
              "Bank PDF preview memo must not contain a full card number (PAN), CVV/CVC, or PIN",
            params: { errorCode: "CARD_SECRET_FORBIDDEN" },
          });
        }
      }
    }
  });
export type ApproveAiDraftBodyDto = z.infer<typeof ApproveAiDraftBodySchema>;

export const ApproveAiDraftResponseSchema = z.strictObject({
  draft: AiDraftDtoSchema,
  documentDetail: DocumentDetailResponseSchema.nullable(),
  transaction: TransactionDtoSchema.nullable(),
  bankPdfPreviewRows: z.array(AiBankPdfPreviewRowDtoSchema).nullable(),
});
export type ApproveAiDraftResponseDto = z.infer<
  typeof ApproveAiDraftResponseSchema
>;

export const RejectAiDraftBodySchema = z.strictObject({});
export type RejectAiDraftBodyDto = z.infer<typeof RejectAiDraftBodySchema>;

// =============================================================================
// M2-17: AI Assistant (BYOK/Ollama), Open SKILL.md Skills & Read-Only MCP
// =============================================================================

export const AI_PROPOSAL_KINDS = TRESO_PROPOSAL_KINDS;
export const AiProposalKindSchema = z.enum(AI_PROPOSAL_KINDS);
export type AiProposalKindDto = z.infer<typeof AiProposalKindSchema>;

export const Wave1ProposalKindSchema = z.enum(WAVE1_TRESO_PROPOSAL_KINDS);
export type Wave1ProposalKindDto = z.infer<typeof Wave1ProposalKindSchema>;

export const Wave2ProposalKindSchema = z.enum(WAVE2_TRESO_PROPOSAL_KINDS);
export type Wave2ProposalKindDto = z.infer<typeof Wave2ProposalKindSchema>;

export const Wave3ProposalKindSchema = z.enum(WAVE3_TRESO_PROPOSAL_KINDS);
export type Wave3ProposalKindDto = z.infer<typeof Wave3ProposalKindSchema>;

export const RegisteredProposalKindSchema = z.enum(
  REGISTERED_TRESO_PROPOSAL_KINDS,
);
export type RegisteredProposalKindDto = z.infer<
  typeof RegisteredProposalKindSchema
>;

export const TresoProposalSourceModeSchema = z.enum(TRESO_PROPOSAL_SOURCE_MODES);
export type TresoProposalSourceModeDto = z.infer<
  typeof TresoProposalSourceModeSchema
>;

export const AppliedResourceKindSchema = z.enum(APPLIED_RESOURCE_KINDS);
export type AppliedResourceKindDto = z.infer<typeof AppliedResourceKindSchema>;

export const TresoReportToolNameSchema = z.enum(READONLY_AI_TOOL_NAMES);
export type TresoReportToolNameDto = z.infer<typeof TresoReportToolNameSchema>;

export const AI_PROPOSAL_STATUSES = TRESO_PROPOSAL_STATUSES;
export const AiProposalStatusSchema = z.enum(AI_PROPOSAL_STATUSES);
export type AiProposalStatusDto = z.infer<typeof AiProposalStatusSchema>;

export const DeterministicImpactChipSchema = z.strictObject({
  text: z.string().min(1).max(120),
  sensitive: z.boolean(),
});
export type DeterministicImpactChipDto = z.infer<
  typeof DeterministicImpactChipSchema
>;

export const DeterministicImpactDiffRowSchema = z.strictObject({
  field: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  before: z.string().max(400),
  after: z.string().max(400),
  sensitive: z.boolean().optional(),
});
export type DeterministicImpactDiffRowDto = z.infer<
  typeof DeterministicImpactDiffRowSchema
>;

export const DeterministicImpactSummarySchema = z.strictObject({
  headline: z.string().min(1).max(300),
  chips: z.array(z.string().min(1).max(120)).max(64),
  chipItems: z.array(DeterministicImpactChipSchema).max(64).optional(),
  diffRows: z.array(DeterministicImpactDiffRowSchema).max(20).optional(),
  cautionLevel: z.enum(["normal", "caution"]),
});
export type DeterministicImpactSummaryDto = z.infer<
  typeof DeterministicImpactSummarySchema
>;

export const AiProposalIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type AiProposalIdParamsDto = z.infer<typeof AiProposalIdParamsSchema>;

export const AiSkillMetaDtoSchema = z.strictObject({
  name: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  description: z.string().min(1).max(400),
  allowedTools: z.array(z.string().min(1).max(64)),
  readOnly: z.boolean(),
});
export type AiSkillMetaDto = z.infer<typeof AiSkillMetaDtoSchema>;

export const ListAssistantSkillsResponseSchema = z.strictObject({
  skills: z.array(AiSkillMetaDtoSchema),
});
export type ListAssistantSkillsResponseDto = z.infer<
  typeof ListAssistantSkillsResponseSchema
>;

export const AiProposalRulePayloadDtoSchema = z.strictObject({
  pattern: z.string().min(1).max(200),
  matchField: z.enum(["payee", "title", "both"]),
  categoryId: UuidSchema,
  priority: z.number().int().min(1).max(10000),
  scopeVisibility: AccountVisibilitySchema,
});
export type AiProposalRulePayloadDto = z.infer<
  typeof AiProposalRulePayloadDtoSchema
>;

export const AiProposalBudgetPayloadDtoSchema = z.strictObject({
  categoryId: UuidSchema,
  limitMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .nullable(),
  scopeVisibility: AccountVisibilitySchema,
});
export type AiProposalBudgetPayloadDto = z.infer<
  typeof AiProposalBudgetPayloadDtoSchema
>;

export const AiProposalGoalPayloadDtoSchema = z.strictObject({
  name: z.string().min(1).max(120),
  targetMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  targetOn: DaySchema.nullable(),
  scopeVisibility: AccountVisibilitySchema,
  notes: z.string().max(500).nullable(),
});
export type AiProposalGoalPayloadDto = z.infer<
  typeof AiProposalGoalPayloadDtoSchema
>;

export const AiProposalDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  proposalKind: AiProposalKindSchema,
  status: AiProposalStatusSchema,
  title: z.string().min(1).max(200),
  rationale: z.string().min(1).max(1000),
  affectedCount: z.number().int().nonnegative().nullable(),
  ruleProposal: AiProposalRulePayloadDtoSchema.nullable(),
  budgetProposal: AiProposalBudgetPayloadDtoSchema.nullable(),
  goalProposal: AiProposalGoalPayloadDtoSchema.nullable(),
  createdByUserId: UuidSchema,
  decidedByUserId: UuidSchema.nullable(),
  decidedAt: InstantSchema.nullable(),
  expiresAt: InstantSchema,
  appliedResourceId: UuidSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  sourceMode: TresoProposalSourceModeSchema.optional(),
  actionPayload: z.record(z.string(), z.unknown()).nullable().optional(),
  approvedOverrides: z.record(z.string(), z.unknown()).nullable().optional(),
  appliedResourceKind: AppliedResourceKindSchema.nullable().optional(),
  appliedScopeId: UuidSchema.nullable().optional(),
  appliedSummary: z.record(z.string(), z.unknown()).nullable().optional(),
  stagedDocumentId: UuidSchema.nullable().optional(),
  deterministicSummary: DeterministicImpactSummarySchema.nullable().optional(),
  reviewPath: z.string().min(1).max(128).optional(),
  allowVisibilityOverride: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  highImpact: z.boolean().optional(),
});
export type AiProposalDto = z.infer<typeof AiProposalDtoSchema>;

export const AiProposalResponseSchema = z.strictObject({
  proposal: AiProposalDtoSchema,
});
export type AiProposalResponseDto = z.infer<typeof AiProposalResponseSchema>;

export const ASSISTANT_ALLOWED_SCREEN_IDS = [
  "dashboard",
  "wealth",
  "valuations",
  "cashflow",
  "budgets",
  "goals",
  "investments",
  "net_worth",
  "crypto",
  "metals",
  "property",
  "retirement",
  "bonds",
  "tax_report",
  "capture",
  "archive",
  "receipt",
  "subscriptions",
  "methods",
  "forecast",
  "household",
  "settlements",
  "transactions",
  "import",
  "banks",
  "connections",
  "accounts",
  "rules",
  "export",
  "onboarding",
  "assistant",
  "suggestions",
  "ai_settings",
  "data_health",
  "inbox",
  "projects",
  "personal_loans",
  "contracts",
  "personal_inflation",
  "emergency_vault",
  "family_allowances",
  "business",
  "accountant_pack",
  "security",
] as const;
export const AllowedScreenIdSchema = z.enum(ASSISTANT_ALLOWED_SCREEN_IDS);
export type AllowedScreenIdDto = z.infer<typeof AllowedScreenIdSchema>;

export const ASSISTANT_ALLOWED_SUB_TABS_BY_SCREEN: Readonly<
  Record<AllowedScreenIdDto, readonly string[]>
> = Object.freeze({
  dashboard: ["day0", "overview", "business"],
  wealth: ["empty", "cash_only", "partial", "complete", "error"],
  valuations: ["all", "equity", "crypto", "metal", "needs_update"],
  cashflow: ["sankey", "bars", "compare", "yearly"],
  budgets: ["active", "archived", "month"],
  goals: ["active", "archived", "envelope", "dedicated_account"],
  investments: [
    "portfolios",
    "holdings",
    "ledger",
    "trades",
    "dividends",
    "import_sync",
    "broker",
    "planning",
    "planning.rebalance",
    "planning.simulator",
    "portfolios.oki",
  ],
  net_worth: ["overview", "daily", "fire", "diagnostics"],
  crypto: ["overview", "manual", "address", "reconciliations", "prices"],
  metals: ["lots", "chart", "prices"],
  property: [
    "overview",
    "assets",
    "loans",
    "actual",
    "forecast",
    "costs",
    "vehicle_tco",
    "energy",
    "rental",
  ],
  retirement: [
    "overview",
    "ike",
    "ikze",
    "ppk",
    "ppe",
    "oipe",
    "employee",
    "self_employed",
  ],
  bonds: ["positions", "catalog", "simulation"],
  tax_report: ["pit38", "oki"],
  capture: ["camera", "file", "image", "pdf", "receipt", "invoice", "bill"],
  archive: [
    "all",
    "receipt",
    "invoice",
    "bill",
    "active",
    "expiring_30",
    "expiring_7",
    "expired",
  ],
  receipt: ["summary", "items", "metadata"],
  subscriptions: ["all", "active", "paused", "cancelled"],
  methods: ["active", "archived"],
  forecast: ["1", "3", "6", "12"],
  household: ["personal", "household", "members", "privacy", "invites"],
  settlements: ["share", "preview", "published"],
  transactions: ["expense", "income", "transfer"],
  import: ["upload", "mapping", "preview", "done"],
  banks: ["config", "directory", "connections", "revoked", "reconnect"],
  connections: [
    "overview",
    "enable_banking",
    "coingecko",
    "twelvedata",
    "metalpriceapi",
    "ai_byok",
  ],
  accounts: ["active", "archived", "create", "edit"],
  rules: ["rules", "categories", "tags"],
  export: ["export", "restore"],
  onboarding: ["1", "2", "3", "4", "step1", "step2", "step3", "step4"],
  assistant: ["chat", "disabled", "opt_in", "local_unavailable", "proposals"],
  suggestions: ["pending", "approved", "rejected", "all"],
  ai_settings: ["disabled", "cloud_byok", "local_operator"],
  data_health: [
    "all",
    "statements",
    "balances",
    "imports",
    "documents",
    "transfers",
    "lots",
    "market",
    "modules",
  ],
  inbox: [
    "pending",
    "review_required",
    "accepted",
    "matched",
    "rejected",
    "expired",
    "all",
  ],
  projects: ["active", "completed", "archived", "planned", "detail"],
  personal_loans: ["expense", "lent", "borrowed", "claims", "parties"],
  contracts: ["active", "archived"],
  personal_inflation: ["basket", "categories", "level1", "level2"],
  emergency_vault: [
    "items",
    "review",
    "inventory",
    "bundle",
    "explicit",
    "all_in_view",
  ],
  family_allowances: ["jars", "history", "guardians", "create", "entry"],
  business: ["boundary", "reserves", "costs", "profile", "accountant"],
  accountant_pack: ["pack", "workspace_required", "period", "recipient"],
  security: [
    "overview",
    "reauth",
    "passkeys",
    "totp",
    "recovery",
    "sessions",
    "pat",
    "inbox_aliases",
  ],
});

export const ASSISTANT_ALLOWED_SUB_TABS = [
  "1",
  "2",
  "3",
  "4",
  "6",
  "12",
  "accepted",
  "accountant",
  "active",
  "actual",
  "address",
  "ai_byok",
  "all",
  "all_in_view",
  "approved",
  "archived",
  "assets",
  "balances",
  "bars",
  "basket",
  "bill",
  "borrowed",
  "boundary",
  "broker",
  "bundle",
  "business",
  "camera",
  "cancelled",
  "cash_only",
  "catalog",
  "categories",
  "chart",
  "chat",
  "claims",
  "cloud_byok",
  "coingecko",
  "compare",
  "complete",
  "completed",
  "config",
  "connections",
  "costs",
  "create",
  "crypto",
  "daily",
  "day0",
  "dedicated_account",
  "detail",
  "diagnostics",
  "directory",
  "disabled",
  "dividends",
  "documents",
  "done",
  "edit",
  "employee",
  "empty",
  "enable_banking",
  "energy",
  "entry",
  "envelope",
  "equity",
  "error",
  "expense",
  "expired",
  "expiring_30",
  "expiring_7",
  "explicit",
  "export",
  "file",
  "fire",
  "forecast",
  "guardians",
  "history",
  "holdings",
  "household",
  "ike",
  "ikze",
  "image",
  "import_sync",
  "imports",
  "inbox_aliases",
  "income",
  "inventory",
  "invites",
  "invoice",
  "items",
  "jars",
  "ledger",
  "lent",
  "level1",
  "level2",
  "loans",
  "local_operator",
  "local_unavailable",
  "lots",
  "manual",
  "mapping",
  "market",
  "matched",
  "members",
  "metadata",
  "metal",
  "metalpriceapi",
  "modules",
  "month",
  "needs_update",
  "oipe",
  "oki",
  "opt_in",
  "overview",
  "pack",
  "partial",
  "parties",
  "passkeys",
  "pat",
  "paused",
  "pdf",
  "pending",
  "period",
  "personal",
  "pit38",
  "planned",
  "planning",
  "planning.rebalance",
  "planning.simulator",
  "portfolios",
  "portfolios.oki",
  "positions",
  "ppe",
  "ppk",
  "preview",
  "prices",
  "privacy",
  "profile",
  "proposals",
  "published",
  "reauth",
  "receipt",
  "recipient",
  "reconnect",
  "reconciliations",
  "recovery",
  "rejected",
  "rental",
  "reserves",
  "restore",
  "review",
  "review_required",
  "revoked",
  "rules",
  "sankey",
  "self_employed",
  "sessions",
  "share",
  "simulation",
  "statements",
  "step1",
  "step2",
  "step3",
  "step4",
  "summary",
  "tags",
  "totp",
  "trades",
  "transfer",
  "transfers",
  "twelvedata",
  "upload",
  "vehicle_tco",
  "workspace_required",
  "yearly",
] as const;

export const AllowedAssistantSubTabSchema = z.enum(ASSISTANT_ALLOWED_SUB_TABS);
export type AllowedAssistantSubTabDto = z.infer<
  typeof AllowedAssistantSubTabSchema
>;

export function isValidAssistantScreenSubTabPair(
  screenId: AllowedScreenIdDto,
  subTab: string,
): boolean {
  const allowed = ASSISTANT_ALLOWED_SUB_TABS_BY_SCREEN[screenId];
  return Array.isArray(allowed) && allowed.includes(subTab);
}

export const ASSISTANT_PERIOD_PRESETS = [
  "this_month",
  "last_month",
  "ytd",
  "full_year",
  "custom",
] as const;
export const PeriodPresetSchema = z.enum(ASSISTANT_PERIOD_PRESETS);
export type PeriodPresetDto = z.infer<typeof PeriodPresetSchema>;

export const ASSISTANT_MAX_HISTORY_MESSAGES = 12 as const;
export const ASSISTANT_MAX_HISTORY_MESSAGE_CHARS = 4000 as const;
export const ASSISTANT_MAX_HISTORY_TOTAL_CHARS = 16_000 as const;

export const AssistantHistoryMessageSchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  content: z
    .string()
    .trim()
    .min(1, "History message content is required")
    .max(
      ASSISTANT_MAX_HISTORY_MESSAGE_CHARS,
      "History message must be at most 4000 characters",
    ),
});
export type AssistantHistoryMessageDto = z.infer<
  typeof AssistantHistoryMessageSchema
>;

export const AssistantScreenContextSchema = z
  .strictObject({
    screenId: AllowedScreenIdSchema,
    subTab: AllowedAssistantSubTabSchema.optional(),
    periodPreset: PeriodPresetSchema.optional(),
    view: ViewSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.subTab !== undefined &&
      !isValidAssistantScreenSubTabPair(data.screenId, data.subTab)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["subTab"],
        message: `subTab '${data.subTab}' is not permitted for screen '${data.screenId}'`,
        params: { errorCode: "INVALID_SCREEN_CONTEXT" },
      });
    }
  });
export type AssistantScreenContextDto = z.infer<
  typeof AssistantScreenContextSchema
>;

export const AssistantQueryBodySchema = z
  .strictObject({
    prompt: z
      .string()
      .trim()
      .min(1, "Assistant prompt is required")
      .max(4000, "Assistant prompt must be at most 4000 characters"),
    skillId: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Invalid skill identifier")
      .nullable()
      .optional(),
    view: ViewSchema.optional(),
    history: z
      .array(AssistantHistoryMessageSchema)
      .max(
        ASSISTANT_MAX_HISTORY_MESSAGES,
        "Assistant history must contain at most 12 messages (6 turns)",
      )
      .optional(),
    screenContext: AssistantScreenContextSchema.optional(),
    stagedDocumentId: UuidSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.prompt) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["prompt"],
        message:
          "Prompt must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (detectCanonicalCredentialInText(data.prompt) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["prompt"],
        message:
          "Prompt must not contain access tokens, API keys, private keys, or credentials",
        params: { errorCode: "CREDENTIAL_SECRET_FORBIDDEN" },
      });
    }
    if (data.history && data.history.length > 0) {
      let totalChars = 0;
      for (let i = 0; i < data.history.length; i += 1) {
        const msg = data.history[i]!;
        totalChars += msg.content.length;
        if (detectCardSecretInText(msg.content) !== null) {
          ctx.addIssue({
            code: "custom",
            path: ["history", i, "content"],
            message:
              "Conversation history must not contain a full card number (PAN), CVV/CVC, or PIN",
            params: { errorCode: "CARD_SECRET_FORBIDDEN" },
          });
        }
        if (detectCanonicalCredentialInText(msg.content) !== null) {
          ctx.addIssue({
            code: "custom",
            path: ["history", i, "content"],
            message:
              "Conversation history must not contain access tokens, API keys, private keys, or credentials",
            params: { errorCode: "CREDENTIAL_SECRET_FORBIDDEN" },
          });
        }
      }
      if (totalChars > ASSISTANT_MAX_HISTORY_TOTAL_CHARS) {
        ctx.addIssue({
          code: "custom",
          path: ["history"],
          message: `Conversation history must not exceed ${ASSISTANT_MAX_HISTORY_TOTAL_CHARS} total characters`,
          params: { errorCode: "ASSISTANT_HISTORY_TOO_LARGE" },
        });
      }
    }
  });
export type AssistantQueryBodyDto = z.infer<typeof AssistantQueryBodySchema>;

export const AssistantQueryResponseSchema = z.strictObject({
  answer: z.string(),
  skillId: z.string().max(64).nullable(),
  providerMode: AiActiveProviderModeSchema,
  modelName: z.string().min(1).max(128),
  view: ViewSchema,
  toolCallsUsed: z.array(z.string().min(1).max(64)),
  proposalsCreated: z.array(AiProposalDtoSchema),
  failedProposalCount: z.number().int().min(0).max(50).optional(),
});
export type AssistantQueryResponseDto = z.infer<
  typeof AssistantQueryResponseSchema
>;

export const ListAiProposalsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  status: z.enum([...AI_PROPOSAL_STATUSES, "active"]).optional(),
  proposalKind: AiProposalKindSchema.optional(),
  limit: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/, "limit must be a positive integer")
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v >= 1 && v <= 100, "limit must be between 1 and 100")
    .optional(),
});
export type ListAiProposalsQueryDto = z.infer<typeof ListAiProposalsQuerySchema>;

export const ListAiProposalsResponseSchema = z.strictObject({
  view: ViewSchema,
  moduleEnabled: z.boolean(),
  canWrite: z.boolean(),
  proposals: z.array(AiProposalDtoSchema),
  pendingTotalCount: z.number().int().min(0).optional(),
});
export type ListAiProposalsResponseDto = z.infer<
  typeof ListAiProposalsResponseSchema
>;

export const ApproveAiProposalBodySchema = z.strictObject({
  view: ViewSchema.optional(),
  overrides: z.record(z.string(), z.unknown()).optional(),
});
export type ApproveAiProposalBodyDto = z.infer<
  typeof ApproveAiProposalBodySchema
>;

export const ApproveAiProposalResponseSchema = z.strictObject({
  proposal: AiProposalDtoSchema,
  appliedResourceId: UuidSchema.nullable(),
  appliedResourceKind: AppliedResourceKindSchema,
  appliedSummary: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type ApproveAiProposalResponseDto = z.infer<
  typeof ApproveAiProposalResponseSchema
>;

export const RejectAiProposalBodySchema = z.strictObject({});
export type RejectAiProposalBodyDto = z.infer<typeof RejectAiProposalBodySchema>;

export const PostTresoCommandBodySchema = z
  .strictObject({
    text: z
      .string()
      .trim()
      .min(1, "Command text is required")
      .max(1000, "Command text must be at most 1000 characters"),
    view: ViewSchema.optional(),
    scopeVisibility: AccountVisibilitySchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.text) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["text"],
        message:
          "Command must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (detectCanonicalCredentialInText(data.text) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["text"],
        message:
          "Command must not contain access tokens, API keys, private keys, or credentials",
        params: { errorCode: "CREDENTIAL_SECRET_FORBIDDEN" },
      });
    }
  });
export type PostTresoCommandBodyDto = z.infer<
  typeof PostTresoCommandBodySchema
>;

export const PostTresoCommandResponseSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("proposal"),
    proposal: AiProposalDtoSchema,
  }),
  z.strictObject({
    kind: z.literal("report"),
    toolName: TresoReportToolNameSchema,
    view: ViewSchema,
    result: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    kind: z.literal("ambiguous"),
    suggestedQuickActions: z.array(z.string().min(1).max(64)).min(1).max(5),
    messageCode: z.string().min(1).max(64),
  }),
]);
export type PostTresoCommandResponseDto = z.infer<
  typeof PostTresoCommandResponseSchema
>;

export const PostTresoProposalBodySchema = z.strictObject({
  proposalKind: AiProposalKindSchema,
  args: z.record(z.string(), z.unknown()),
  view: ViewSchema.optional(),
  sourceMode: z.enum(["local_quick_action", "local_command"]).optional(),
});
export type PostTresoProposalBodyDto = z.infer<
  typeof PostTresoProposalBodySchema
>;

const ReceiptStageBoolFlagSchema = z.enum(["true", "false", "1", "0"]);

export const ReceiptStageAiPolicySchema = z.enum(["local_only", "allow_ocr"]);
export type ReceiptStageAiPolicyDto = z.infer<
  typeof ReceiptStageAiPolicySchema
>;

export const ReceiptStageQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  visibility: AccountVisibilitySchema.optional(),
  skipOcr: ReceiptStageBoolFlagSchema.optional(),
  noAi: ReceiptStageBoolFlagSchema.optional(),
  aiPolicy: ReceiptStageAiPolicySchema.optional(),
});
export type ReceiptStageQueryDto = z.infer<typeof ReceiptStageQuerySchema>;

export const PostTresoReceiptStageResponseSchema = z.strictObject({
  proposal: AiProposalDtoSchema,
  stagedDocumentId: UuidSchema,
  document: DocumentSummaryDtoSchema.optional(),
  candidates: z.array(DocumentMatchCandidateDtoSchema).max(25).optional(),
  ocrUsed: z.boolean(),
  ocrWarningCode: z.string().min(1).max(64).nullable(),
  suggestedMatchCount: z.number().int().nonnegative(),
});
export type PostTresoReceiptStageResponseDto = z.infer<
  typeof PostTresoReceiptStageResponseSchema
>;

export const TresoReportToolNameParamsSchema = z.strictObject({
  toolName: z.string().trim().min(1).max(128),
});
export type TresoReportToolNameParamsDto = z.infer<
  typeof TresoReportToolNameParamsSchema
>;

export const PostTresoReportBodySchema = z.strictObject({
  view: ViewSchema.optional(),
  args: z.record(z.string(), z.unknown()).optional(),
});
export type PostTresoReportBodyDto = z.infer<typeof PostTresoReportBodySchema>;

export const PostTresoReportResponseSchema = z.strictObject({
  toolName: TresoReportToolNameSchema,
  view: ViewSchema,
  result: z.record(z.string(), z.unknown()),
});
export type PostTresoReportResponseDto = z.infer<
  typeof PostTresoReportResponseSchema
>;

export const McpJsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number().int()]).nullable().optional(),
  method: z.string().min(1).max(128),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type McpJsonRpcRequestDto = z.infer<typeof McpJsonRpcRequestSchema>;

export const McpJsonRpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number().int()]).nullable().optional(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z
    .object({
      code: z.number().int(),
      message: z.string(),
      data: z.unknown().optional(),
    })
    .optional(),
});
export type McpJsonRpcResponseDto = z.infer<typeof McpJsonRpcResponseSchema>;

// =============================================================================
// M3-01 · Wealth Portfolios, Instruments & Immutable Trade Ledger Contracts
// =============================================================================

export const PortfolioTaxWrapperSchema = z.enum(PORTFOLIO_TAX_WRAPPERS);

export const OkiGroupSchema = z.enum(OKI_GROUPS);
export type OkiGroupDto = z.infer<typeof OkiGroupSchema>;

export const OkiAccountFormSchema = z.enum(OKI_ACCOUNT_FORMS);
export type OkiAccountFormDto = z.infer<typeof OkiAccountFormSchema>;

export const OkiCashKindSchema = z.enum(OKI_CASH_KINDS);
export type OkiCashKindDto = z.infer<typeof OkiCashKindSchema>;

export const OkiAccountSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  portfolioId: UuidSchema,
  taxpayerId: UuidSchema,
  taxpayerConfirmed: z.boolean(),
  institutionName: z.string().min(1).max(160),
  accountForm: OkiAccountFormSchema,
  openedOn: DaySchema,
  closedOn: DaySchema.nullable(),
  fundException: z.boolean(),
  fundExceptionBasis: z.string().min(1).max(200).nullable(),
  fundExceptionSource: z.string().min(1).max(200).nullable(),
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type OkiAccountSummaryDto = z.infer<typeof OkiAccountSummaryDtoSchema>;

export const CreateOkiAccountConfigSchema = z
  .strictObject({
    taxpayerId: UuidSchema,
    taxpayerConfirmed: z.boolean().optional(),
    institutionName: z
      .string()
      .trim()
      .min(1, "OKI institution name is required")
      .max(160, "OKI institution name must be at most 160 characters"),
    accountForm: OkiAccountFormSchema,
    openedOn: DaySchema,
    closedOn: DaySchema.nullable().optional(),
    fundException: z.boolean().optional().default(false),
    fundExceptionBasis: z.string().trim().min(1).max(200).nullable().optional(),
    fundExceptionSource: z.string().trim().min(1).max(200).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.institutionName) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["institutionName"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.fundExceptionBasis === "string" &&
      detectCardSecretInText(data.fundExceptionBasis) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["fundExceptionBasis"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.fundExceptionSource === "string" &&
      detectCardSecretInText(data.fundExceptionSource) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["fundExceptionSource"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.closedOn && data.closedOn < data.openedOn) {
      ctx.addIssue({
        code: "custom",
        path: ["closedOn"],
        message: "OKI closedOn date cannot precede openedOn date",
      });
    }
    if (
      data.fundException &&
      (!data.fundExceptionBasis || !data.fundExceptionSource)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["fundExceptionBasis"],
        message:
          "Art. 23 ust. 5 fund exception requires documented legal basis and source",
      });
    }
  });
export type CreateOkiAccountConfigDto = z.infer<
  typeof CreateOkiAccountConfigSchema
>;
export type PortfolioTaxWrapperDto = z.infer<typeof PortfolioTaxWrapperSchema>;

export const PortfolioAssetClassSchema = z.enum(PORTFOLIO_ASSET_CLASSES);
export type PortfolioAssetClassDto = z.infer<typeof PortfolioAssetClassSchema>;

export const InstrumentKindSchema = z.enum(INSTRUMENT_KINDS);
export type InstrumentKindDto = z.infer<typeof InstrumentKindSchema>;

export const TradeKindSchema = z.enum(TRADE_KINDS);
export type TradeKindDto = z.infer<typeof TradeKindSchema>;

export const TradeStatusSchema = z.enum(TRADE_STATUSES);
export type TradeStatusDto = z.infer<typeof TradeStatusSchema>;

export const PositiveNumeric78StringSchema = z
  .string()
  .trim()
  .regex(
    /^[1-9]\d{0,77}$/,
    "Expected strictly positive base-10 integer string (up to 78 digits)",
  );

export const QtyDtoSchema = z.strictObject({
  atoms: z.string().regex(/^-?\d+$/, "Expected base-10 integer string"),
  scale: z.number().int().min(0).max(MAX_INSTRUMENT_SCALE),
});
export type QtyDto = z.infer<typeof QtyDtoSchema>;

export const PositiveQtyInputSchema = z.strictObject({
  atoms: PositiveNumeric78StringSchema,
  scale: z.number().int().min(0).max(MAX_INSTRUMENT_SCALE),
});
export type PositiveQtyInputDto = z.infer<typeof PositiveQtyInputSchema>;

export const MoneyDtoSchema = z.strictObject({
  minor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
});
export type MoneyDto = z.infer<typeof MoneyDtoSchema>;

export const MoneyInputSchema = z.strictObject({
  minor: PgBigIntDecimalInputSchema,
  currency: AccountCurrencyInputSchema,
});
export type MoneyInputDto = z.infer<typeof MoneyInputSchema>;

export const PositiveRatioDtoSchema = z.strictObject({
  n: PositiveNumeric78StringSchema,
  d: PositiveNumeric78StringSchema,
});
export type PositiveRatioDto = z.infer<typeof PositiveRatioDtoSchema>;

export const PositiveBigIntStringSchema = z
  .string()
  .regex(/^[1-9]\d*$/, "Expected strictly positive base-10 integer string");

export const DerivedPositiveRatioDtoSchema = z.strictObject({
  n: PositiveBigIntStringSchema,
  d: PositiveBigIntStringSchema,
});
export type DerivedPositiveRatioDto = z.infer<
  typeof DerivedPositiveRatioDtoSchema
>;

export const InstrumentDtoSchema = z.strictObject({
  id: UuidSchema,
  isin: z.string().min(2).max(32).nullable(),
  mic: z.string().min(2).max(16).nullable(),
  symbol: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  kind: InstrumentKindSchema,
  currency: CurrencySchema,
  scale: z.number().int().min(0).max(MAX_INSTRUMENT_SCALE),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
});
export type InstrumentDto = z.infer<typeof InstrumentDtoSchema>;

export const CreateInstrumentBodySchema = z
  .strictObject({
    isin: z
      .string()
      .trim()
      .min(2)
      .max(32)
      .regex(/^[A-Za-z0-9._-]+$/, "Invalid ISIN format")
      .transform((v) => v.toUpperCase())
      .nullable()
      .optional(),
    mic: z
      .string()
      .trim()
      .min(2)
      .max(16)
      .regex(/^[A-Za-z0-9]+$/, "Invalid MIC format")
      .transform((v) => v.toUpperCase())
      .nullable()
      .optional(),
    symbol: z
      .string()
      .trim()
      .min(1, "Instrument symbol is required")
      .max(64, "Instrument symbol must be at most 64 characters"),
    name: z
      .string()
      .trim()
      .min(1, "Instrument name is required")
      .max(200, "Instrument name must be at most 200 characters"),
    kind: InstrumentKindSchema,
    currency: AccountCurrencyInputSchema,
    scale: z.number().int().min(0).max(MAX_INSTRUMENT_SCALE).optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.symbol) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["symbol"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (detectCardSecretInText(data.name) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreateInstrumentBodyDto = z.infer<typeof CreateInstrumentBodySchema>;

export const ListInstrumentsQuerySchema = z.strictObject({
  q: z.string().trim().max(120).optional(),
  kind: InstrumentKindSchema.optional(),
  limit: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/, "limit must be a positive integer")
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v >= 1 && v <= 200, "limit must be between 1 and 200")
    .optional(),
});
export type ListInstrumentsQueryDto = z.infer<typeof ListInstrumentsQuerySchema>;

export const InstrumentResponseSchema = z.strictObject({
  instrument: InstrumentDtoSchema,
});
export type InstrumentResponseDto = z.infer<typeof InstrumentResponseSchema>;

export const ListInstrumentsResponseSchema = z.strictObject({
  instruments: z.array(InstrumentDtoSchema),
});
export type ListInstrumentsResponseDto = z.infer<
  typeof ListInstrumentsResponseSchema
>;

export const PortfolioIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type PortfolioIdParamsDto = z.infer<typeof PortfolioIdParamsSchema>;

export const TradeIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type TradeIdParamsDto = z.infer<typeof TradeIdParamsSchema>;

export const PortfolioDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(120),
  taxWrapper: PortfolioTaxWrapperSchema,
  assetClass: PortfolioAssetClassSchema,
  currency: CurrencySchema,
  brokerName: z.string().min(1).max(120).nullable(),
  settlementAccountId: UuidSchema.nullable(),
  settlementAccountName: z.string().min(1).max(120).nullable(),
  notes: z.string().max(500).nullable(),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  oki: OkiAccountSummaryDtoSchema.nullable().optional(),
});
export type PortfolioDto = z.infer<typeof PortfolioDtoSchema>;

export const PortfolioPositionDtoSchema = z.strictObject({
  portfolioId: UuidSchema,
  instrument: InstrumentDtoSchema,
  quantity: QtyDtoSchema,
});
export type PortfolioPositionDto = z.infer<typeof PortfolioPositionDtoSchema>;

export const PortfolioWithPositionsDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(120),
  taxWrapper: PortfolioTaxWrapperSchema,
  assetClass: PortfolioAssetClassSchema,
  currency: CurrencySchema,
  brokerName: z.string().min(1).max(120).nullable(),
  settlementAccountId: UuidSchema.nullable(),
  settlementAccountName: z.string().min(1).max(120).nullable(),
  notes: z.string().max(500).nullable(),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  oki: OkiAccountSummaryDtoSchema.nullable().optional(),
  positions: z.array(PortfolioPositionDtoSchema),
  tradeCount: z.number().int().nonnegative(),
});
export type PortfolioWithPositionsDto = z.infer<
  typeof PortfolioWithPositionsDtoSchema
>;

export const TradeDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  portfolioId: UuidSchema,
  instrumentId: UuidSchema.nullable(),
  instrumentSymbol: z.string().min(1).max(64).nullable(),
  instrumentIsin: z.string().min(2).max(32).nullable(),
  instrumentMic: z.string().min(2).max(16).nullable(),
  instrumentName: z.string().min(1).max(200).nullable(),
  instrumentKind: InstrumentKindSchema.nullable(),
  kind: TradeKindSchema,
  occurredAt: InstantSchema,
  sequence: z.number().int().nonnegative(),
  taxDay: DaySchema,
  quantity: QtyDtoSchema.nullable(),
  gross: MoneyDtoSchema.nullable(),
  fee: MoneyDtoSchema.nullable(),
  splitRatio: PositiveRatioDtoSchema.nullable(),
  externalId: z.string().min(1).max(256).nullable(),
  settlementAccountId: UuidSchema.nullable(),
  linkedTransactionId: UuidSchema.nullable(),
  cashPosted: z.boolean(),
  status: TradeStatusSchema,
  version: z.number().int().min(1),
  supersedesTradeId: UuidSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type TradeDto = z.infer<typeof TradeDtoSchema>;

export const ListPortfoliosQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
});
export type ListPortfoliosQueryDto = z.infer<typeof ListPortfoliosQuerySchema>;

export const CreatePortfolioBodySchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1, "Portfolio name is required")
      .max(120, "Portfolio name must be at most 120 characters"),
    taxWrapper: PortfolioTaxWrapperSchema.optional(),
    assetClass: PortfolioAssetClassSchema.optional(),
    currency: AccountCurrencyInputSchema,
    brokerName: z.string().trim().min(1).max(120).nullable().optional(),
    settlementAccountId: UuidSchema.nullable().optional(),
    visibility: AccountVisibilitySchema.optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    oki: CreateOkiAccountConfigSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const wrapper = data.taxWrapper ?? "taxable";
    const vis = data.visibility ?? "shared";
    if (wrapper === "oki" && !data.oki) {
      ctx.addIssue({
        code: "custom",
        path: ["oki"],
        message:
          "OKI portfolios require complete OKI configuration including explicit taxpayer binding",
      });
    }
    if (wrapper !== "oki" && data.oki !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["oki"],
        message: "OKI configuration is only allowed when taxWrapper is 'oki'",
      });
    }
    if (wrapper === "oki" && data.oki && vis === "shared" && data.oki.taxpayerConfirmed !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["oki", "taxpayerConfirmed"],
        message:
          "Shared OKI portfolio requires explicit taxpayer assignment confirmation",
      });
    }
    if (detectCardSecretInText(data.name) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.brokerName === "string" &&
      detectCardSecretInText(data.brokerName) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["brokerName"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreatePortfolioBodyDto = z.infer<typeof CreatePortfolioBodySchema>;

export const UpdatePortfolioBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    name: z.string().trim().min(1).max(120).optional(),
    taxWrapper: PortfolioTaxWrapperSchema.optional(),
    assetClass: PortfolioAssetClassSchema.optional(),
    brokerName: z.string().trim().min(1).max(120).nullable().optional(),
    settlementAccountId: UuidSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    const hasUpdate =
      data.name !== undefined ||
      data.taxWrapper !== undefined ||
      data.assetClass !== undefined ||
      data.brokerName !== undefined ||
      data.settlementAccountId !== undefined ||
      data.notes !== undefined ||
      data.archived !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one portfolio field must be provided",
      });
    }
    if (data.name !== undefined && detectCardSecretInText(data.name) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.brokerName === "string" &&
      detectCardSecretInText(data.brokerName) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["brokerName"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type UpdatePortfolioBodyDto = z.infer<typeof UpdatePortfolioBodySchema>;

export const PortfolioResponseSchema = z.strictObject({
  portfolio: PortfolioDtoSchema,
});
export type PortfolioResponseDto = z.infer<typeof PortfolioResponseSchema>;

export const PortfolioDetailQuerySchema = z.strictObject({
  includeInactive: z.enum(["true", "false"]).optional(),
});
export type PortfolioDetailQueryDto = z.infer<typeof PortfolioDetailQuerySchema>;

export const PortfolioDetailResponseSchema = z.strictObject({
  portfolio: PortfolioWithPositionsDtoSchema,
  trades: z.array(TradeDtoSchema),
  canWrite: z.boolean(),
});
export type PortfolioDetailResponseDto = z.infer<
  typeof PortfolioDetailResponseSchema
>;

export const ListPortfoliosResponseSchema = z.strictObject({
  view: ViewSchema,
  canWrite: z.boolean(),
  portfolios: z.array(PortfolioWithPositionsDtoSchema),
});
export type ListPortfoliosResponseDto = z.infer<
  typeof ListPortfoliosResponseSchema
>;

export const PortfolioPositionsQuerySchema = z.strictObject({
  asOf: InstantSchema.optional(),
  includeZero: z.enum(["true", "false"]).optional(),
});
export type PortfolioPositionsQueryDto = z.infer<
  typeof PortfolioPositionsQuerySchema
>;

export const PortfolioPositionsResponseSchema = z.strictObject({
  portfolioId: UuidSchema,
  positions: z.array(PortfolioPositionDtoSchema),
});
export type PortfolioPositionsResponseDto = z.infer<
  typeof PortfolioPositionsResponseSchema
>;

export const PortfolioTradesQuerySchema = z.strictObject({
  includeInactive: z.enum(["true", "false"]).optional(),
  limit: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/, "limit must be a positive integer")
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v >= 1 && v <= 1000, "limit must be between 1 and 1000")
    .optional(),
});
export type PortfolioTradesQueryDto = z.infer<typeof PortfolioTradesQuerySchema>;

export const PortfolioTradesResponseSchema = z.strictObject({
  portfolioId: UuidSchema,
  trades: z.array(TradeDtoSchema),
});
export type PortfolioTradesResponseDto = z.infer<
  typeof PortfolioTradesResponseSchema
>;

export const CreateTradeBodySchema = z
  .strictObject({
    id: UuidSchema.optional(),
    portfolioId: UuidSchema,
    instrumentId: UuidSchema.nullable().optional(),
    instrument: CreateInstrumentBodySchema.nullable().optional(),
    kind: TradeKindSchema,
    occurredAt: InstantSchema,
    sequence: z.number().int().min(0).max(2147483647).optional(),
    taxDay: DaySchema,
    quantity: PositiveQtyInputSchema.nullable().optional(),
    gross: MoneyInputSchema.nullable().optional(),
    fee: MoneyInputSchema.nullable().optional(),
    splitRatio: PositiveRatioDtoSchema.nullable().optional(),
    externalId: z.string().trim().min(1).max(256).nullable().optional(),
    settlementAccountId: UuidSchema.nullable().optional(),
    linkedTransactionId: UuidSchema.nullable().optional(),
    postCashMovement: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (
      typeof data.externalId === "string" &&
      detectCardSecretInText(data.externalId) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["externalId"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreateTradeBodyDto = z.infer<typeof CreateTradeBodySchema>;

export const TradeResponseSchema = z.strictObject({
  trade: TradeDtoSchema,
});
export type TradeResponseDto = z.infer<typeof TradeResponseSchema>;

export const ListTradesQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  portfolioId: UuidSchema.optional(),
  instrumentId: UuidSchema.optional(),
  includeInactive: z.enum(["true", "false"]).optional(),
  limit: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/, "limit must be a positive integer")
    .transform((v) => Number.parseInt(v, 10))
    .refine((v) => v >= 1 && v <= 1000, "limit must be between 1 and 1000")
    .optional(),
});
export type ListTradesQueryDto = z.infer<typeof ListTradesQuerySchema>;

export const ListTradesResponseSchema = z.strictObject({
  view: ViewSchema,
  canWrite: z.boolean(),
  trades: z.array(TradeDtoSchema),
});
export type ListTradesResponseDto = z.infer<typeof ListTradesResponseSchema>;

export const LinkTradeCashBodySchema = z.strictObject({
  transactionId: UuidSchema,
});
export type LinkTradeCashBodyDto = z.infer<typeof LinkTradeCashBodySchema>;

export const VoidTradeBodySchema = z.strictObject({});
export type VoidTradeBodyDto = z.infer<typeof VoidTradeBodySchema>;

export const BrokerDateFormatSchema = z.enum(BROKER_DATE_FORMATS);
export type BrokerDateFormatDto = z.infer<typeof BrokerDateFormatSchema>;

export const BrokerDecimalSeparatorSchema = z.enum(BROKER_DECIMAL_SEPARATORS);
export type BrokerDecimalSeparatorDto = z.infer<
  typeof BrokerDecimalSeparatorSchema
>;

export const BrokerSignConventionSchema = z.enum(BROKER_SIGN_CONVENTIONS);
export type BrokerSignConventionDto = z.infer<
  typeof BrokerSignConventionSchema
>;

export const BrokerMappingColumnsSchema = z.strictObject({
  occurredAt: ColumnIndexSchema.nullable().optional(),
  occurredDate: ColumnIndexSchema.nullable().optional(),
  occurredTime: ColumnIndexSchema.nullable().optional(),
  taxDay: ColumnIndexSchema.nullable().optional(),
  kind: ColumnIndexSchema.nullable().optional(),
  symbol: ColumnIndexSchema.nullable().optional(),
  isin: ColumnIndexSchema.nullable().optional(),
  mic: ColumnIndexSchema.nullable().optional(),
  name: ColumnIndexSchema.nullable().optional(),
  instrumentKind: ColumnIndexSchema.nullable().optional(),
  quantity: ColumnIndexSchema.nullable().optional(),
  unitPrice: ColumnIndexSchema.nullable().optional(),
  gross: ColumnIndexSchema.nullable().optional(),
  fee: ColumnIndexSchema.nullable().optional(),
  currency: ColumnIndexSchema.nullable().optional(),
  feeCurrency: ColumnIndexSchema.nullable().optional(),
  externalId: ColumnIndexSchema.nullable().optional(),
  splitRatio: ColumnIndexSchema.nullable().optional(),
  comment: ColumnIndexSchema.nullable().optional(),
});

export const BrokerMappingConfigSchema = z
  .strictObject({
    delimiter: CsvDelimiterSchema.optional(),
    headerRowIndex: z.number().int().min(-1).max(500),
    firstDataRowIndex: z.number().int().min(0).max(501).optional(),
    columns: BrokerMappingColumnsSchema,
    dateFormat: BrokerDateFormatSchema,
    decimalSeparator: BrokerDecimalSeparatorSchema,
    signConvention: BrokerSignConventionSchema.optional(),
    defaultCurrency: AccountCurrencyInputSchema.optional(),
    defaultKind: TradeKindSchema.optional(),
    defaultInstrumentKind: InstrumentKindSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.firstDataRowIndex !== undefined &&
      data.firstDataRowIndex <= data.headerRowIndex
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["firstDataRowIndex"],
        message: "firstDataRowIndex must be greater than headerRowIndex",
      });
    }
    const hasOccurred =
      (data.columns.occurredAt !== undefined &&
        data.columns.occurredAt !== null) ||
      (data.columns.occurredDate !== undefined &&
        data.columns.occurredDate !== null);
    if (!hasOccurred) {
      ctx.addIssue({
        code: "custom",
        path: ["columns", "occurredAt"],
        message: "Either columns.occurredAt or columns.occurredDate is required",
      });
    }
    const hasCurrencyCol =
      data.columns.currency !== undefined && data.columns.currency !== null;
    if (!hasCurrencyCol && !data.defaultCurrency) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultCurrency"],
        message: "Either columns.currency or defaultCurrency must be provided",
      });
    }
  });
export type BrokerMappingConfigDto = z.infer<typeof BrokerMappingConfigSchema>;

export const BrokerParserInfoDtoSchema = z.strictObject({
  id: z.string().min(1).max(120),
  version: z.string().min(1).max(32),
  brokerKey: z.string().min(1).max(64),
  brokerName: z.string().min(1).max(120),
  exportVersion: z.string().min(1).max(120),
  verifiedOnRealSample: z.boolean(),
});
export type BrokerParserInfoDto = z.infer<typeof BrokerParserInfoDtoSchema>;

export const ListBrokerParsersResponseSchema = z.strictObject({
  parsers: z.array(BrokerParserInfoDtoSchema),
});
export type ListBrokerParsersResponseDto = z.infer<
  typeof ListBrokerParsersResponseSchema
>;

const BrokerIsinOverridesSchema = z.record(
  z.string(),
  z
    .string()
    .trim()
    .min(2)
    .max(32)
    .regex(/^[A-Za-z0-9._-]+$/, "Invalid ISIN format")
    .transform((v) => v.toUpperCase()),
);
const BrokerTaxDayOverridesSchema = z.record(z.string(), DaySchema);
const BrokerSequenceOverridesSchema = z.record(
  z.string(),
  z.number().int().min(0).max(2147483647),
);

function assertBrokerOverrideKeys(
  data: {
    readonly isinOverrides?: Readonly<Record<string, string>>;
    readonly taxDayOverrides?: Readonly<Record<string, string>>;
    readonly sequenceOverrides?: Readonly<Record<string, number>>;
  },
  ctx: z.RefinementCtx,
): void {
  if (data.isinOverrides) {
    for (const [key, val] of Object.entries(data.isinOverrides)) {
      if (key.trim().length === 0 || key.length > 64) {
        ctx.addIssue({
          code: "custom",
          path: ["isinOverrides", key],
          message: "Override key must be between 1 and 64 characters",
        });
      }
      if (detectCardSecretInText(val) !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["isinOverrides", key],
          message: "Card secrets are forbidden",
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      }
    }
  }
  if (data.taxDayOverrides) {
    for (const key of Object.keys(data.taxDayOverrides)) {
      if (!/^\d+$/.test(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["taxDayOverrides", key],
          message: "taxDayOverrides keys must be non-negative row indices",
        });
      }
    }
  }
  if (data.sequenceOverrides) {
    for (const key of Object.keys(data.sequenceOverrides)) {
      if (!/^\d+$/.test(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["sequenceOverrides", key],
          message: "sequenceOverrides keys must be non-negative row indices",
        });
      }
    }
  }
}

export const BrokerImportPreviewBodySchema = z
  .strictObject({
    broker: z.string().trim().min(1).max(64),
    fileBase64: z.string().min(1).max(20_000_000),
    encoding: ImportEncodingSchema.optional(),
    delimiter: CsvDelimiterSchema.optional(),
    mapping: BrokerMappingConfigSchema.optional(),
    isinOverrides: BrokerIsinOverridesSchema.optional(),
    taxDayOverrides: BrokerTaxDayOverridesSchema.optional(),
    sequenceOverrides: BrokerSequenceOverridesSchema.optional(),
  })
  .superRefine((data, ctx) => {
    assertBrokerOverrideKeys(data, ctx);
  });
export type BrokerImportPreviewBodyDto = z.infer<
  typeof BrokerImportPreviewBodySchema
>;

export const BrokerPreviewInstrumentDtoSchema = z.strictObject({
  isin: z.string().min(2).max(32).nullable(),
  mic: z.string().min(2).max(16).nullable(),
  symbol: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  kind: InstrumentKindSchema,
  currency: CurrencySchema,
  scale: z.number().int().min(0).max(MAX_INSTRUMENT_SCALE),
});
export type BrokerPreviewInstrumentDto = z.infer<
  typeof BrokerPreviewInstrumentDtoSchema
>;

export const BrokerPreviewTradeDtoSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  gridRowIndex: z.number().int().nonnegative(),
  kind: TradeKindSchema,
  occurredAt: InstantSchema,
  sequence: z.number().int().nonnegative(),
  taxDay: DaySchema,
  hasExplicitTime: z.boolean(),
  hasExplicitTaxDay: z.boolean(),
  instrument: BrokerPreviewInstrumentDtoSchema.nullable(),
  quantity: QtyDtoSchema.nullable(),
  gross: MoneyDtoSchema.nullable(),
  fee: MoneyDtoSchema.nullable(),
  splitRatio: PositiveRatioDtoSchema.nullable(),
  externalId: z.string().min(1).max(256).nullable(),
  alreadyImported: z.boolean(),
  existingTradeId: UuidSchema.nullable(),
});
export type BrokerPreviewTradeDto = z.infer<typeof BrokerPreviewTradeDtoSchema>;

export const BrokerRejectedRowDtoSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  gridRowIndex: z.number().int().nonnegative(),
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(512),
  rawRow: z.array(z.string().max(512)).max(120),
});
export type BrokerRejectedRowDto = z.infer<typeof BrokerRejectedRowDtoSchema>;

export const BrokerMissingIsinDtoSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  gridRowIndex: z.number().int().nonnegative(),
  symbol: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  kind: InstrumentKindSchema,
  currency: CurrencySchema,
});
export type BrokerMissingIsinDto = z.infer<typeof BrokerMissingIsinDtoSchema>;

export const BrokerIntradayConflictDtoSchema = z.strictObject({
  day: DaySchema,
  instrumentKey: z.string().min(1).max(128),
  symbol: z.string().min(1).max(64),
  isin: z.string().min(2).max(32).nullable(),
  reason: z.enum(["MISSING_INTRADAY_TIME", "EQUAL_TIMESTAMP_CONFLICT"]),
  hasMixedDirections: z.boolean(),
  rowIndices: z.array(z.number().int().nonnegative()),
  suggestedSequences: z.record(z.string(), z.number().int().nonnegative()),
});
export type BrokerIntradayConflictDto = z.infer<
  typeof BrokerIntradayConflictDtoSchema
>;

export const BrokerAmbiguousTaxDayDtoSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  gridRowIndex: z.number().int().nonnegative(),
  symbol: z.string().min(1).max(64).nullable(),
  kind: TradeKindSchema,
  occurredDay: DaySchema,
  inferredTaxDay: DaySchema,
  reason: z.enum([
    "MISSING_SETTLEMENT_DATE",
    "AMBIGUOUS_NUMERIC_DATE",
    "CROSS_YEAR_SETTLEMENT",
    "SETTLEMENT_BEFORE_TRADE",
  ]),
});
export type BrokerAmbiguousTaxDayDto = z.infer<
  typeof BrokerAmbiguousTaxDayDtoSchema
>;

export const BrokerControlCheckDtoSchema = z.strictObject({
  matched: z.boolean(),
  tradeCount: z.number().int().nonnegative(),
  grossByCurrency: z.record(z.string(), DecimalBigIntStringSchema),
  feeByCurrency: z.record(z.string(), DecimalBigIntStringSchema),
  netCashByCurrency: z.record(z.string(), DecimalBigIntStringSchema),
  rowMismatches: z.number().int().nonnegative(),
  declaredMismatchMessage: z.string().max(512).nullable(),
});
export type BrokerControlCheckDto = z.infer<typeof BrokerControlCheckDtoSchema>;

export const BrokerImportPreviewSummaryDtoSchema = z.strictObject({
  totalRows: z.number().int().nonnegative(),
  parsedCount: z.number().int().nonnegative(),
  newCount: z.number().int().nonnegative(),
  duplicateCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  missingIsinCount: z.number().int().nonnegative(),
  intradayConflictCount: z.number().int().nonnegative(),
  ambiguousTaxDayCount: z.number().int().nonnegative(),
});
export type BrokerImportPreviewSummaryDto = z.infer<
  typeof BrokerImportPreviewSummaryDtoSchema
>;

export const BrokerImportConfirmationsSchema = z.strictObject({
  intradayOrder: z.boolean().optional(),
  taxDay: z.boolean().optional(),
});
export type BrokerImportConfirmationsDto = z.infer<
  typeof BrokerImportConfirmationsSchema
>;

export const BrokerImportPreviewResponseSchema = z.strictObject({
  portfolioId: UuidSchema,
  brokerId: z.string().min(1).max(120),
  brokerName: z.string().min(1).max(120),
  exportVersion: z.string().min(1).max(120),
  verifiedOnRealSample: z.boolean(),
  detectedFormat: z.enum(["csv", "xlsx"]),
  previewDigest: Sha256HexSchema,
  needsMapping: z.boolean(),
  sampleRows: z.array(z.array(z.string().max(512)).max(120)).max(20),
  detectedColumns: z.array(z.string().max(120)).max(120),
  suggestedDelimiter: CsvDelimiterSchema.nullable(),
  events: z.array(BrokerPreviewTradeDtoSchema),
  rejectedRows: z.array(BrokerRejectedRowDtoSchema),
  missingIsins: z.array(BrokerMissingIsinDtoSchema),
  intradayOrderConflicts: z.array(BrokerIntradayConflictDtoSchema),
  ambiguousTaxDays: z.array(BrokerAmbiguousTaxDayDtoSchema),
  controlCheck: BrokerControlCheckDtoSchema,
  summary: BrokerImportPreviewSummaryDtoSchema,
  requiresConfirmation: z.strictObject({
    intradayOrder: z.boolean(),
    taxDay: z.boolean(),
  }),
});
export type BrokerImportPreviewResponseDto = z.infer<
  typeof BrokerImportPreviewResponseSchema
>;

export const BrokerImportCommitBodySchema = z
  .strictObject({
    broker: z.string().trim().min(1).max(64),
    fileBase64: z.string().min(1).max(20_000_000),
    encoding: ImportEncodingSchema.optional(),
    delimiter: CsvDelimiterSchema.optional(),
    mapping: BrokerMappingConfigSchema.optional(),
    isinOverrides: BrokerIsinOverridesSchema.optional(),
    taxDayOverrides: BrokerTaxDayOverridesSchema.optional(),
    sequenceOverrides: BrokerSequenceOverridesSchema.optional(),
    previewDigest: Sha256HexSchema.optional(),
    confirmations: BrokerImportConfirmationsSchema.optional(),
    skipRejected: z.boolean().optional(),
    postCashMovement: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    assertBrokerOverrideKeys(data, ctx);
  });
export type BrokerImportCommitBodyDto = z.infer<
  typeof BrokerImportCommitBodySchema
>;

export const BrokerImportCommitResponseSchema = z.strictObject({
  portfolioId: UuidSchema,
  brokerId: z.string().min(1).max(120),
  previewDigest: Sha256HexSchema,
  insertedIds: z.array(UuidSchema),
  insertedCount: z.number().int().nonnegative(),
  duplicateIds: z.array(UuidSchema),
  duplicateCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  trades: z.array(TradeDtoSchema),
});
export type BrokerImportCommitResponseDto = z.infer<
  typeof BrokerImportCommitResponseSchema
>;

// =============================================================================
// M3-04 · FIFO Tax Lots, Frozen FX Provenance & Generation History Contracts
// =============================================================================

export const LotMatchKindSchema = z.enum(LOT_MATCH_KINDS);
export type LotMatchKindDto = z.infer<typeof LotMatchKindSchema>;

export const LotRunReasonSchema = z.enum(LOT_RUN_REASONS);
export type LotRunReasonDto = z.infer<typeof LotRunReasonSchema>;

export const TaxSummaryStatusSchema = z.enum([
  "ready",
  "pending_fx",
  "not_computed",
]);
export type TaxSummaryStatusDto = z.infer<typeof TaxSummaryStatusSchema>;

export const TaxFxPendingCodeSchema = z.enum([
  "MISSING_FIX",
  "PROVIDER_ERROR",
  "INVALID_PROVIDER_RESPONSE",
]);
export type TaxFxPendingCodeDto = z.infer<typeof TaxFxPendingCodeSchema>;

export const TaxFxPendingReasonDtoSchema = z.strictObject({
  tradeId: UuidSchema,
  leg: z.enum([
    "gross",
    "fee",
    "withholdingTax",
    "cashInLieuProceeds",
    "cashInLieuFee",
  ]),
  legTaxDay: DaySchema,
  fromCurrency: CurrencySchema,
  toCurrency: CurrencySchema,
  code: TaxFxPendingCodeSchema,
  message: z.string().min(1).max(512),
});
export type TaxFxPendingReasonDto = z.infer<typeof TaxFxPendingReasonDtoSchema>;

export const FractionalQtyDtoSchema = z.strictObject({
  n: PositiveNumeric78StringSchema,
  d: PositiveNumeric78StringSchema,
  scale: z.number().int().min(0).max(MAX_INSTRUMENT_SCALE),
});
export type FractionalQtyDto = z.infer<typeof FractionalQtyDtoSchema>;

export const LotDtoSchema = z.strictObject({
  id: UuidSchema,
  portfolioId: UuidSchema,
  instrumentId: UuidSchema,
  buyTradeId: UuidSchema,
  runId: UuidSchema,
  recalcGeneration: z.number().int().min(1),
  lotIndex: z.number().int().nonnegative(),
  acquiredAt: InstantSchema,
  acquiredSequence: z.number().int().nonnegative(),
  taxDay: DaySchema,
  originalQty: QtyDtoSchema,
  basisQty: QtyDtoSchema,
  remainingQty: QtyDtoSchema,
  originalGross: MoneyDtoSchema.nullable(),
  originalFee: MoneyDtoSchema.nullable(),
  buyGrossPln: DecimalBigIntStringSchema,
  buyFeePln: DecimalBigIntStringSchema,
  costBasisPln: DecimalBigIntStringSchema,
  basisCostPln: DecimalBigIntStringSchema,
  remainingCostBasisPln: DecimalBigIntStringSchema,
  grossFxTableNumber: z.string().min(1).max(64).nullable(),
  grossFxEffectiveDay: DaySchema.nullable(),
  grossFxRate: PositiveRatioDtoSchema.nullable(),
  feeFxTableNumber: z.string().min(1).max(64).nullable(),
  feeFxEffectiveDay: DaySchema.nullable(),
  feeFxRate: PositiveRatioDtoSchema.nullable(),
  calcVersion: z.string().min(1).max(64),
  fxPending: z.boolean(),
  closed: z.boolean(),
});
export type LotDto = z.infer<typeof LotDtoSchema>;

export const LotMatchDtoSchema = z.strictObject({
  id: UuidSchema,
  portfolioId: UuidSchema,
  instrumentId: UuidSchema,
  lotId: UuidSchema,
  buyTradeId: UuidSchema,
  sellTradeId: UuidSchema,
  runId: UuidSchema,
  recalcGeneration: z.number().int().min(1),
  kind: LotMatchKindSchema,
  matchIndex: z.number().int().nonnegative(),
  acquiredAt: InstantSchema,
  acquiredTaxDay: DaySchema,
  disposedAt: InstantSchema,
  disposedTaxDay: DaySchema,
  matchedQty: QtyDtoSchema,
  fractionalQty: FractionalQtyDtoSchema.nullable(),
  originalTradeGross: MoneyDtoSchema.nullable(),
  originalTradeFee: MoneyDtoSchema.nullable(),
  costBasisPln: DecimalBigIntStringSchema,
  grossProceedsPln: DecimalBigIntStringSchema,
  sellFeePln: DecimalBigIntStringSchema,
  netProceedsPln: DecimalBigIntStringSchema,
  realizedGainPln: DecimalBigIntStringSchema,
  grossFxTableNumber: z.string().min(1).max(64).nullable(),
  grossFxEffectiveDay: DaySchema.nullable(),
  grossFxRate: PositiveRatioDtoSchema.nullable(),
  feeFxTableNumber: z.string().min(1).max(64).nullable(),
  feeFxEffectiveDay: DaySchema.nullable(),
  feeFxRate: PositiveRatioDtoSchema.nullable(),
  calcVersion: z.string().min(1).max(64),
  fxPending: z.boolean(),
});
export type LotMatchDto = z.infer<typeof LotMatchDtoSchema>;

export const TaxLotsSummaryDtoSchema = z.strictObject({
  openCostBasisPln: DecimalBigIntStringSchema.nullable(),
  realizedGrossProceedsPln: DecimalBigIntStringSchema.nullable(),
  realizedSellFeesPln: DecimalBigIntStringSchema.nullable(),
  realizedNetProceedsPln: DecimalBigIntStringSchema.nullable(),
  realizedCostBasisPln: DecimalBigIntStringSchema.nullable(),
  realizedGainPln: DecimalBigIntStringSchema.nullable(),
  estimatedPitTaxPln: DecimalBigIntStringSchema.nullable(),
});
export type TaxLotsSummaryDto = z.infer<typeof TaxLotsSummaryDtoSchema>;

export const LotRunDtoSchema = z.strictObject({
  id: UuidSchema,
  portfolioId: UuidSchema,
  generation: z.number().int().min(1),
  isCurrent: z.boolean(),
  reason: LotRunReasonSchema,
  triggerTradeId: UuidSchema.nullable(),
  calcVersion: z.string().min(1).max(64),
  fxPendingCount: z.number().int().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  lotCount: z.number().int().nonnegative(),
  matchCount: z.number().int().nonnegative(),
  supersededAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  lots: z.array(LotDtoSchema).optional(),
  matches: z.array(LotMatchDtoSchema).optional(),
});
export type LotRunDto = z.infer<typeof LotRunDtoSchema>;

export const PortfolioLotsQuerySchema = z.strictObject({
  includeClosed: z.enum(["true", "false"]).optional(),
});
export type PortfolioLotsQueryDto = z.infer<typeof PortfolioLotsQuerySchema>;

export const PortfolioLotsResponseSchema = z.strictObject({
  portfolioId: UuidSchema,
  taxWrapper: PortfolioTaxWrapperSchema,
  calculationVersion: z.string().min(1).max(64).nullable(),
  generation: z.number().int().min(1).nullable(),
  runId: UuidSchema.nullable(),
  finalTaxBlocked: z.boolean(),
  taxSummaryStatus: TaxSummaryStatusSchema,
  pendingFxCount: z.number().int().nonnegative(),
  pendingFxTradeIds: z.array(UuidSchema),
  summary: TaxLotsSummaryDtoSchema,
  lots: z.array(LotDtoSchema),
  matches: z.array(LotMatchDtoSchema),
});
export type PortfolioLotsResponseDto = z.infer<
  typeof PortfolioLotsResponseSchema
>;

export const PortfolioLotRunsQuerySchema = z.strictObject({
  includeEntries: z.enum(["true", "false"]).optional(),
});
export type PortfolioLotRunsQueryDto = z.infer<
  typeof PortfolioLotRunsQuerySchema
>;

export const PortfolioLotRunsResponseSchema = z.strictObject({
  portfolioId: UuidSchema,
  currentGeneration: z.number().int().min(1).nullable(),
  runs: z.array(LotRunDtoSchema),
});
export type PortfolioLotRunsResponseDto = z.infer<
  typeof PortfolioLotRunsResponseSchema
>;

export const TaxLegOverrideInputSchema = z.strictObject({
  feeTaxDay: DaySchema.optional(),
  withholdingTaxDay: DaySchema.optional(),
  withholdingTax: MoneyInputSchema.nullable().optional(),
  cashInLieu: z
    .strictObject({
      proceeds: MoneyInputSchema,
      fee: MoneyInputSchema.nullable().optional(),
      taxDay: DaySchema.optional(),
      feeTaxDay: DaySchema.optional(),
    })
    .nullable()
    .optional(),
});
export type TaxLegOverrideInputDto = z.infer<typeof TaxLegOverrideInputSchema>;

export const RecomputePortfolioLotsBodySchema = z
  .strictObject({
    reason: LotRunReasonSchema.optional(),
    triggerTradeId: UuidSchema.nullable().optional(),
    confirmProviderCorrection: z.boolean().optional(),
    calcVersion: z.string().trim().min(1).max(64).optional(),
    legOverrides: z.record(z.string(), TaxLegOverrideInputSchema).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.legOverrides) {
      for (const tradeIdKey of Object.keys(data.legOverrides)) {
        if (!isUuid(tradeIdKey)) {
          ctx.addIssue({
            code: "custom",
            path: ["legOverrides", tradeIdKey],
            message: "legOverrides keys must be valid trade UUIDs",
          });
        }
      }
    }
  });
export type RecomputePortfolioLotsBodyDto = z.infer<
  typeof RecomputePortfolioLotsBodySchema
>;

export const RecomputePortfolioLotsResponseSchema = z.strictObject({
  portfolioId: UuidSchema,
  taxWrapper: PortfolioTaxWrapperSchema,
  calculationVersion: z.string().min(1).max(64),
  generation: z.number().int().min(1),
  runId: UuidSchema,
  finalTaxBlocked: z.boolean(),
  taxSummaryStatus: TaxSummaryStatusSchema,
  pendingFxCount: z.number().int().nonnegative(),
  pendingFxTradeIds: z.array(UuidSchema),
  pendingReasons: z.array(TaxFxPendingReasonDtoSchema),
  appliedCorrectionCount: z.number().int().nonnegative(),
  run: LotRunDtoSchema,
  summary: TaxLotsSummaryDtoSchema,
  lots: z.array(LotDtoSchema),
  matches: z.array(LotMatchDtoSchema),
});
export type RecomputePortfolioLotsResponseDto = z.infer<
  typeof RecomputePortfolioLotsResponseSchema
>;

// =============================================================================
// M3-05 · Dividends, Foreign Withholding, DRIP Reinvest & 4-Bucket P&L Contracts
// =============================================================================

export const DividendFxLegProvenanceDtoSchema = z.strictObject({
  source: z.string().min(1).max(64).nullable(),
  tableNumber: z.string().min(1).max(64).nullable(),
  effectiveDay: DaySchema.nullable(),
  rate: PositiveRatioDtoSchema.nullable(),
});
export type DividendFxLegProvenanceDto = z.infer<
  typeof DividendFxLegProvenanceDtoSchema
>;

export const DividendDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  portfolioId: UuidSchema,
  instrumentId: UuidSchema,
  instrumentSymbol: z.string().min(1).max(64),
  instrumentIsin: z.string().min(2).max(32).nullable(),
  instrumentMic: z.string().min(2).max(16).nullable(),
  instrumentName: z.string().min(1).max(200),
  instrumentKind: InstrumentKindSchema,
  country: z.string().regex(/^[A-Z]{2}$/),
  exDay: DaySchema.nullable(),
  payDay: DaySchema,
  withholdingTaxDay: DaySchema,
  feeTaxDay: DaySchema,
  gross: MoneyDtoSchema,
  withheld: MoneyDtoSchema,
  fee: MoneyDtoSchema,
  net: MoneyDtoSchema,
  grossPln: DecimalBigIntStringSchema.nullable(),
  withheldPln: DecimalBigIntStringSchema.nullable(),
  feePln: DecimalBigIntStringSchema.nullable(),
  netPln: DecimalBigIntStringSchema.nullable(),
  grossFx: DividendFxLegProvenanceDtoSchema,
  withheldFx: DividendFxLegProvenanceDtoSchema,
  feeFx: DividendFxLegProvenanceDtoSchema,
  calcVersion: z.string().min(1).max(64),
  fxPending: z.boolean(),
  reinvestTradeId: UuidSchema.nullable(),
  reinvestQuantity: QtyDtoSchema.nullable(),
  externalId: z.string().min(1).max(256).nullable(),
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type DividendDto = z.infer<typeof DividendDtoSchema>;

export const DividendReinvestInputSchema = z
  .strictObject({
    quantity: PositiveQtyInputSchema,
    occurredAt: InstantSchema.optional(),
    taxDay: DaySchema.optional(),
    sequence: z.number().int().min(0).max(2147483647).optional(),
    gross: MoneyInputSchema.optional(),
    fee: MoneyInputSchema.nullable().optional(),
    externalId: z.string().trim().min(1).max(256).nullable().optional(),
    settlementAccountId: UuidSchema.nullable().optional(),
    postCashMovement: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (
      typeof data.externalId === "string" &&
      detectCardSecretInText(data.externalId) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["externalId"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type DividendReinvestInputDto = z.infer<
  typeof DividendReinvestInputSchema
>;

export const RecordDividendBodySchema = z
  .strictObject({
    id: UuidSchema.optional(),
    instrumentId: UuidSchema.nullable().optional(),
    instrument: CreateInstrumentBodySchema.nullable().optional(),
    country: z
      .string()
      .trim()
      .transform((s) => s.toUpperCase())
      .refine((s) => /^[A-Z]{2}$/.test(s), {
        message: "Country must be a 2-letter ISO-3166 alpha-2 code",
      }),
    exDay: DaySchema.nullable().optional(),
    payDay: DaySchema,
    withholdingTaxDay: DaySchema.optional(),
    feeTaxDay: DaySchema.optional(),
    gross: MoneyInputSchema,
    withheld: MoneyInputSchema.nullable().optional(),
    fee: MoneyInputSchema.nullable().optional(),
    externalId: z.string().trim().min(1).max(256).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    calcVersion: z.string().trim().min(1).max(64).optional(),
    reinvest: DividendReinvestInputSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const hasId =
      data.instrumentId !== undefined && data.instrumentId !== null;
    const hasSpec =
      data.instrument !== undefined && data.instrument !== null;
    if (!hasId && !hasSpec) {
      ctx.addIssue({
        code: "custom",
        path: ["instrumentId"],
        message: "Either instrumentId or instrument specification is required",
      });
    }
    if (
      typeof data.externalId === "string" &&
      detectCardSecretInText(data.externalId) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["externalId"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type RecordDividendBodyDto = z.infer<typeof RecordDividendBodySchema>;

export const RecordDividendResponseSchema = z.strictObject({
  dividend: DividendDtoSchema,
});
export type RecordDividendResponseDto = z.infer<
  typeof RecordDividendResponseSchema
>;

export const PortfolioMarkPriceInputSchema = z
  .strictObject({
    unitPriceMinor: PgBigIntDecimalInputSchema.optional(),
    totalMarkMinor: PgBigIntDecimalInputSchema.optional(),
    currency: AccountCurrencyInputSchema,
  })
  .superRefine((data, ctx) => {
    const hasUnit = data.unitPriceMinor !== undefined;
    const hasTotal = data.totalMarkMinor !== undefined;
    if (hasUnit === hasTotal) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of unitPriceMinor or totalMarkMinor",
      });
    }
  });
export type PortfolioMarkPriceInputDto = z.infer<
  typeof PortfolioMarkPriceInputSchema
>;

export const PortfolioMarkPricesMapSchema = z
  .record(z.string(), PortfolioMarkPriceInputSchema)
  .superRefine((data, ctx) => {
    for (const key of Object.keys(data)) {
      if (!isUuid(key)) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "Mark price keys must be valid instrument UUIDs",
        });
      }
    }
  });

export const PortfolioDividendsQuerySchema = z.strictObject({
  marks: z.string().max(32768).optional(),
});
export type PortfolioDividendsQueryDto = z.infer<
  typeof PortfolioDividendsQuerySchema
>;

export const DividendCurrencyTotalsDtoSchema = z.strictObject({
  currency: CurrencySchema,
  grossMinor: DecimalBigIntStringSchema,
  withheldMinor: DecimalBigIntStringSchema,
  feeMinor: DecimalBigIntStringSchema,
  netMinor: DecimalBigIntStringSchema,
});
export type DividendCurrencyTotalsDto = z.infer<
  typeof DividendCurrencyTotalsDtoSchema
>;

export const RealizedPnlBucketDtoSchema = z.strictObject({
  fxMode: z.enum(["tax"]),
  status: TaxSummaryStatusSchema,
  finalTaxBlocked: z.boolean(),
  pendingFxCount: z.number().int().nonnegative(),
  openCostBasisPln: DecimalBigIntStringSchema.nullable(),
  grossProceedsPln: DecimalBigIntStringSchema.nullable(),
  sellFeesPln: DecimalBigIntStringSchema.nullable(),
  netProceedsPln: DecimalBigIntStringSchema.nullable(),
  costBasisPln: DecimalBigIntStringSchema.nullable(),
  gainPln: DecimalBigIntStringSchema.nullable(),
  estimatedPitTaxPln: DecimalBigIntStringSchema.nullable(),
});
export type RealizedPnlBucketDto = z.infer<typeof RealizedPnlBucketDtoSchema>;

export const UnrealizedValuationStatusSchema = z.enum([
  "ready",
  "awaiting_marks",
  "missing_live_fx",
  "blocked_tax_basis",
]);
export type UnrealizedValuationStatusDto = z.infer<
  typeof UnrealizedValuationStatusSchema
>;

export const UnrealizedPositionDtoSchema = z.strictObject({
  instrumentId: UuidSchema,
  symbol: z.string().min(1).max(64),
  isin: z.string().min(2).max(32).nullable(),
  remainingQty: QtyDtoSchema,
  basisPln: DecimalBigIntStringSchema,
  markUnitPrice: MoneyDtoSchema.nullable(),
  markNative: MoneyDtoSchema.nullable(),
  markPln: DecimalBigIntStringSchema.nullable(),
  deltaPln: DecimalBigIntStringSchema.nullable(),
  liveFxSource: z.string().min(1).max(64).nullable(),
  liveFxEffectiveDay: DaySchema.nullable(),
  liveFxRate: PositiveRatioDtoSchema.nullable(),
  liveFxAt: InstantSchema.nullable(),
});
export type UnrealizedPositionDto = z.infer<typeof UnrealizedPositionDtoSchema>;

export const UnrealizedPnlBucketDtoSchema = z.strictObject({
  fxMode: z.enum(["live"]),
  status: UnrealizedValuationStatusSchema,
  basisPln: DecimalBigIntStringSchema.nullable(),
  markPln: DecimalBigIntStringSchema.nullable(),
  deltaPln: DecimalBigIntStringSchema.nullable(),
  valuedInstrumentCount: z.number().int().nonnegative(),
  totalOpenInstrumentCount: z.number().int().nonnegative(),
  missingMarkInstrumentIds: z.array(UuidSchema),
  positions: z.array(UnrealizedPositionDtoSchema),
});
export type UnrealizedPnlBucketDto = z.infer<
  typeof UnrealizedPnlBucketDtoSchema
>;

export const DividendsPnlBucketDtoSchema = z.strictObject({
  fxMode: z.enum(["tax"]),
  count: z.number().int().nonnegative(),
  reinvestedCount: z.number().int().nonnegative(),
  finalTaxBlocked: z.boolean(),
  fxPendingCount: z.number().int().nonnegative(),
  grossPln: DecimalBigIntStringSchema.nullable(),
  withheldPln: DecimalBigIntStringSchema.nullable(),
  feePln: DecimalBigIntStringSchema.nullable(),
  netPln: DecimalBigIntStringSchema.nullable(),
  byCurrency: z.array(DividendCurrencyTotalsDtoSchema),
});
export type DividendsPnlBucketDto = z.infer<typeof DividendsPnlBucketDtoSchema>;

export const FeesPnlBucketDtoSchema = z.strictObject({
  fxMode: z.enum(["tax"]),
  finalTaxBlocked: z.boolean(),
  standaloneFeesPln: DecimalBigIntStringSchema.nullable(),
  buyFeesPln: DecimalBigIntStringSchema.nullable(),
  sellFeesPln: DecimalBigIntStringSchema.nullable(),
  dividendFeesPln: DecimalBigIntStringSchema.nullable(),
  totalPln: DecimalBigIntStringSchema.nullable(),
});
export type FeesPnlBucketDto = z.infer<typeof FeesPnlBucketDtoSchema>;

export const PortfolioPnlBreakdownDtoSchema = z.strictObject({
  realized: RealizedPnlBucketDtoSchema,
  unrealized: UnrealizedPnlBucketDtoSchema,
  dividends: DividendsPnlBucketDtoSchema,
  fees: FeesPnlBucketDtoSchema,
});
export type PortfolioPnlBreakdownDto = z.infer<
  typeof PortfolioPnlBreakdownDtoSchema
>;

export const PortfolioDividendsResponseSchema = z.strictObject({
  portfolioId: UuidSchema,
  taxWrapper: PortfolioTaxWrapperSchema,
  portfolioCurrency: CurrencySchema,
  dividends: z.array(DividendDtoSchema),
  pnl: PortfolioPnlBreakdownDtoSchema,
});
export type PortfolioDividendsResponseDto = z.infer<
  typeof PortfolioDividendsResponseSchema
>;

// =============================================================================
// M3-07 · Market Data Adapters, Active-View Quote Polling & CSV EOD Contracts
// =============================================================================

export const MARKET_KINDS = ["equity", "crypto", "metal", "goldPL"] as const;
export const MarketKindSchema = z.enum(MARKET_KINDS);
export type MarketKindDto = z.infer<typeof MarketKindSchema>;

export const QUOTE_BASES = ["raw", "adjusted", "fixing"] as const;
export const QuoteBasisSchema = z.enum(QUOTE_BASES);
export type QuoteBasisDto = z.infer<typeof QuoteBasisSchema>;

export const QUOTE_CACHE_SCOPES = [
  "shared",
  "byok",
  "manual_csv",
  "manual_entry",
] as const;
export const QuoteCacheScopeSchema = z.enum(QUOTE_CACHE_SCOPES);
export type QuoteCacheScopeDto = z.infer<typeof QuoteCacheScopeSchema>;

export const MARKET_PROVIDER_IDS = [
  "twelvedata",
  "coingecko",
  "metalpriceapi",
] as const;
export const MarketProviderIdSchema = z.enum(MARKET_PROVIDER_IDS);
export type MarketProviderIdDto = z.infer<typeof MarketProviderIdSchema>;

export const MARKET_PROVIDER_TIERS = ["free", "demo", "paid", "pro"] as const;
export const MarketProviderTierSchema = z.enum(MARKET_PROVIDER_TIERS);
export type MarketProviderTierDto = z.infer<typeof MarketProviderTierSchema>;

export const MARKET_PROVIDER_CREDENTIAL_SOURCES = [
  "vault",
  "env",
  "none",
] as const;
export const MarketProviderCredentialSourceSchema = z.enum(
  MARKET_PROVIDER_CREDENTIAL_SOURCES,
);
export type MarketProviderCredentialSourceDto = z.infer<
  typeof MarketProviderCredentialSourceSchema
>;

export const MarketProviderParamsSchema = z.strictObject({
  provider: MarketProviderIdSchema,
});
export type MarketProviderParamsDto = z.infer<typeof MarketProviderParamsSchema>;

export const MarketProviderStatusDtoSchema = z.strictObject({
  provider: MarketProviderIdSchema,
  configured: z.boolean(),
  source: MarketProviderCredentialSourceSchema,
  tier: MarketProviderTierSchema.nullable(),
  keyHint: z.string().min(1).max(32).nullable(),
  lastTestedAt: InstantSchema.nullable(),
  lastTestOk: z.boolean().nullable(),
  canConfigure: z.boolean(),
});
export type MarketProviderStatusDto = z.infer<
  typeof MarketProviderStatusDtoSchema
>;

export const GetMarketProvidersResponseSchema = z.strictObject({
  providers: z.array(MarketProviderStatusDtoSchema),
  canConfigure: z.boolean(),
});
export type GetMarketProvidersResponseDto = z.infer<
  typeof GetMarketProvidersResponseSchema
>;

export const PutMarketProviderBodySchema = z.strictObject({
  apiKey: z.string().trim().min(1).max(512),
  tier: MarketProviderTierSchema.optional(),
});
export type PutMarketProviderBodyDto = z.infer<
  typeof PutMarketProviderBodySchema
>;

export const TestMarketProviderBodySchema = z.strictObject({
  apiKey: z.string().trim().min(1).max(512).optional(),
  tier: MarketProviderTierSchema.optional(),
});
export type TestMarketProviderBodyDto = z.infer<
  typeof TestMarketProviderBodySchema
>;

export const TestMarketProviderResponseSchema = z.strictObject({
  provider: MarketProviderIdSchema,
  tier: MarketProviderTierSchema.nullable(),
  ok: z.boolean(),
  testedAt: InstantSchema,
  latencyMs: z.number().int().nonnegative(),
  errorCode: z.string().min(1).max(64).nullable(),
  errorMessage: z.string().min(1).max(256).nullable(),
  retryAfterSeconds: z.number().int().nonnegative().nullable(),
  sampleInstrument: z.string().min(1).max(64).nullable(),
  sampleCurrency: CurrencySchema.nullable(),
  samplePriceDecimal: z.string().min(1).max(160).nullable(),
});
export type TestMarketProviderResponseDto = z.infer<
  typeof TestMarketProviderResponseSchema
>;

export const MarketQuoteDtoSchema = z.strictObject({
  instrument: z.string().min(1).max(64),
  currency: CurrencySchema,
  value: PositiveRatioDtoSchema,
  decimalPrice: z.string().min(1).max(160),
  at: InstantSchema,
  quotedAt: InstantSchema,
  fetchedAt: InstantSchema,
  effectiveDay: DaySchema,
  source: z.string().min(1).max(64),
  basis: QuoteBasisSchema,
  mic: z.string().max(16),
  interval: z.string().min(1).max(32),
  revision: z.number().int().min(1),
  delayedSeconds: z.number().int().nonnegative(),
  stale: z.boolean(),
});
export type MarketQuoteDto = z.infer<typeof MarketQuoteDtoSchema>;

export const GetSpotQuoteQuerySchema = z.strictObject({
  kind: MarketKindSchema,
  instrument: z.string().trim().min(1).max(64),
  currency: AccountCurrencyInputSchema,
  mic: z.string().trim().min(2).max(16).optional(),
  basis: QuoteBasisSchema.optional(),
  source: z.string().trim().min(1).max(64).optional(),
  viewActive: z.enum(["true", "false"]).optional(),
  forceRefresh: z.enum(["true", "false"]).optional(),
  visibility: AccountVisibilitySchema.optional(),
});
export type GetSpotQuoteQueryDto = z.infer<typeof GetSpotQuoteQuerySchema>;

export const SpotQuoteResponseSchema = z.strictObject({
  kind: MarketKindSchema,
  canonicalInstrument: z.string().min(1).max(64),
  quote: MarketQuoteDtoSchema.nullable(),
  delayedSeconds: z.number().int().nonnegative(),
  quotedAt: InstantSchema.nullable(),
  fetchedAt: InstantSchema.nullable(),
  stale: z.boolean(),
  ttlSeconds: z.number().int().nonnegative(),
  marketOpen: z.boolean(),
  entitlementMissing: z.boolean(),
  entitlementError: z.string().max(256).nullable(),
  fromCache: z.boolean(),
  refreshSkipped: z.boolean(),
  cacheScope: QuoteCacheScopeSchema,
});
export type SpotQuoteResponseDto = z.infer<typeof SpotQuoteResponseSchema>;

export const GetQuoteHistoryQuerySchema = z.strictObject({
  kind: MarketKindSchema,
  instrument: z.string().trim().min(1).max(64),
  currency: AccountCurrencyInputSchema,
  from: DaySchema,
  to: DaySchema,
  mic: z.string().trim().min(2).max(16).optional(),
  basis: QuoteBasisSchema.optional(),
  source: z.string().trim().min(1).max(64).optional(),
  viewActive: z.enum(["true", "false"]).optional(),
  forceRefresh: z.enum(["true", "false"]).optional(),
  visibility: AccountVisibilitySchema.optional(),
});
export type GetQuoteHistoryQueryDto = z.infer<
  typeof GetQuoteHistoryQuerySchema
>;

export const SplitAdjustmentGapDtoSchema = z.strictObject({
  day: DaySchema,
  reason: z.enum([
    "adjusted_basis_rejected",
    "missing_raw_close",
    "split_discontinuity",
  ]),
  detail: z.string().min(1).max(256),
});
export type SplitAdjustmentGapDto = z.infer<typeof SplitAdjustmentGapDtoSchema>;

export const QuoteHistoryResponseSchema = z.strictObject({
  kind: MarketKindSchema,
  canonicalInstrument: z.string().min(1).max(64),
  quotes: z.array(MarketQuoteDtoSchema),
  delayedSeconds: z.number().int().nonnegative(),
  quotedAt: InstantSchema.nullable(),
  fetchedAt: InstantSchema.nullable(),
  stale: z.boolean(),
  missingDays: z.array(DaySchema),
  entitlementMissing: z.boolean(),
  entitlementError: z.string().max(256).nullable(),
  rawPriceGap: z.boolean(),
  splitAdjustmentDetected: z.boolean(),
  gapDetails: z.array(SplitAdjustmentGapDtoSchema),
  fromCache: z.boolean(),
  refreshSkipped: z.boolean(),
  cacheScope: QuoteCacheScopeSchema,
});
export type QuoteHistoryResponseDto = z.infer<typeof QuoteHistoryResponseSchema>;

export const ImportQuotesCsvBodySchema = z
  .strictObject({
    csvText: z.string().min(1).max(5_000_000).optional(),
    fileBase64: z.string().min(1).max(10_000_000).optional(),
    encoding: ImportEncodingSchema.optional(),
    delimiter: CsvDelimiterSchema.optional(),
    visibility: AccountVisibilitySchema.optional(),
    defaultMic: z.string().trim().min(2).max(16).optional(),
  })
  .superRefine((data, ctx) => {
    const hasText = typeof data.csvText === "string";
    const hasB64 = typeof data.fileBase64 === "string";
    if (hasText === hasB64) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of csvText or fileBase64",
      });
    }
  });
export type ImportQuotesCsvBodyDto = z.infer<typeof ImportQuotesCsvBodySchema>;

export const ImportQuotesCsvResponseSchema = z.strictObject({
  source: z.enum(["manual_csv"]),
  scopeVisibility: AccountVisibilitySchema,
  importedCount: z.number().int().nonnegative(),
  unchangedCount: z.number().int().nonnegative(),
  supersededCount: z.number().int().nonnegative(),
  quotes: z.array(MarketQuoteDtoSchema),
});
export type ImportQuotesCsvResponseDto = z.infer<
  typeof ImportQuotesCsvResponseSchema
>;

// =============================================================================
// M3-08 · Crypto Watch-Only Public Addresses, Manual Holdings & Reconciliation
// =============================================================================

export const CryptoChainSchema = z.enum(CRYPTO_CHAINS);
export type CryptoChainDto = z.infer<typeof CryptoChainSchema>;

export const CryptoManualChainSchema = z.enum(CRYPTO_MANUAL_CHAINS);
export type CryptoManualChainDto = z.infer<typeof CryptoManualChainSchema>;

export const CryptoReconciliationChoiceSchema = z.enum(
  CRYPTO_RECONCILIATION_CHOICES,
);
export type CryptoReconciliationChoiceDto = z.infer<
  typeof CryptoReconciliationChoiceSchema
>;

export const CRYPTO_RECONCILIATION_STATUSES = [
  "aligned",
  "conflict",
  "resolved",
  "manual_only",
  "pending_observation",
] as const;
export const CryptoReconciliationStatusSchema = z.enum(
  CRYPTO_RECONCILIATION_STATUSES,
);
export type CryptoReconciliationStatusDto = z.infer<
  typeof CryptoReconciliationStatusSchema
>;

export const CRYPTO_MANUAL_SOURCES = ["manual", "exchange_csv"] as const;
export const CryptoManualSourceSchema = z.enum(CRYPTO_MANUAL_SOURCES);
export type CryptoManualSourceDto = z.infer<typeof CryptoManualSourceSchema>;

export const CRYPTO_MANUAL_TRADE_KINDS = [
  "buy",
  "sell",
  "deposit",
  "withdrawal",
  "fee",
] as const;
export const CryptoManualTradeKindSchema = z.enum(CRYPTO_MANUAL_TRADE_KINDS);
export type CryptoManualTradeKindDto = z.infer<
  typeof CryptoManualTradeKindSchema
>;

export const CryptoQtyDtoSchema = z.strictObject({
  atoms: z.string().regex(/^\d+$/, "Expected non-negative base-10 integer string"),
  scale: z.number().int().min(8).max(MAX_INSTRUMENT_SCALE),
});
export type CryptoQtyDto = z.infer<typeof CryptoQtyDtoSchema>;

export const CryptoAddressIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type CryptoAddressIdParamsDto = z.infer<
  typeof CryptoAddressIdParamsSchema
>;

export const CryptoBalanceObservationDtoSchema = z.strictObject({
  id: UuidSchema,
  addressId: UuidSchema,
  chain: CryptoChainSchema,
  coingeckoId: z.string().min(1).max(56),
  observedAt: InstantSchema,
  quantity: CryptoQtyDtoSchema,
  provider: z.string().min(1).max(64),
  createdAt: InstantSchema,
});
export type CryptoBalanceObservationDto = z.infer<
  typeof CryptoBalanceObservationDtoSchema
>;

export const CryptoAddressDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  chain: CryptoChainSchema,
  address: z.string().min(16).max(128),
  label: z.string().min(1).max(120),
  coingeckoId: z.string().min(1).max(56),
  nativeSymbol: z.string().min(1).max(16),
  disclosureAcknowledgedAt: InstantSchema,
  latestQuantity: CryptoQtyDtoSchema.nullable(),
  latestObservedAt: InstantSchema.nullable(),
  latestProvider: z.string().min(1).max(64).nullable(),
  reconciliationStatus: z.enum([
    "aligned",
    "conflict",
    "resolved",
    "pending_observation",
  ]),
  reconciliationChoice: CryptoReconciliationChoiceSchema.nullable(),
  reconciledAt: InstantSchema.nullable(),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  valuation: MoneyDtoSchema.nullable(),
  observations: z.array(CryptoBalanceObservationDtoSchema),
});
export type CryptoAddressDto = z.infer<typeof CryptoAddressDtoSchema>;

export const CryptoManualPositionDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  source: CryptoManualSourceSchema,
  tradeKind: CryptoManualTradeKindSchema,
  chain: CryptoManualChainSchema,
  coingeckoId: z.string().min(1).max(56),
  symbol: z.string().min(1).max(32),
  quantity: CryptoQtyDtoSchema,
  costBasis: MoneyDtoSchema.nullable(),
  fee: MoneyDtoSchema.nullable(),
  acquiredAt: InstantSchema,
  taxDay: DaySchema,
  externalId: z.string().min(1).max(256).nullable(),
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  valuation: MoneyDtoSchema.nullable(),
});
export type CryptoManualPositionDto = z.infer<
  typeof CryptoManualPositionDtoSchema
>;

export const CryptoAssetReconciliationDtoSchema = z.strictObject({
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  chain: CryptoManualChainSchema,
  coingeckoId: z.string().min(1).max(56),
  symbol: z.string().min(1).max(32),
  scale: z.number().int().min(8).max(MAX_INSTRUMENT_SCALE),
  manualAtoms: DecimalBigIntStringSchema,
  observedAtoms: DecimalBigIntStringSchema.nullable(),
  deltaAtoms: DecimalBigIntStringSchema,
  status: CryptoReconciliationStatusSchema,
  requiresReconciliation: z.boolean(),
  choice: CryptoReconciliationChoiceSchema.nullable(),
  reconciledAt: InstantSchema.nullable(),
  note: z.string().max(500).nullable(),
  latestObservedAt: InstantSchema.nullable(),
  observedAddressCount: z.number().int().nonnegative(),
  manualPositionCount: z.number().int().nonnegative(),
});
export type CryptoAssetReconciliationDto = z.infer<
  typeof CryptoAssetReconciliationDtoSchema
>;

export const CryptoAssetPriceSeriesDtoSchema = z.strictObject({
  coingeckoId: z.string().min(1).max(56),
  canonicalInstrument: z.string().min(1).max(64),
  visibility: AccountVisibilitySchema,
  currency: CurrencySchema,
  spotQuote: MarketQuoteDtoSchema.nullable(),
  spotStale: z.boolean(),
  entitlementMissing: z.boolean(),
  entitlementError: z.string().max(256).nullable(),
  history: z.array(MarketQuoteDtoSchema),
  fromCache: z.boolean(),
  refreshSkipped: z.boolean(),
});
export type CryptoAssetPriceSeriesDto = z.infer<
  typeof CryptoAssetPriceSeriesDtoSchema
>;

export const GetCryptoOverviewQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  viewActive: z.enum(["true", "false"]).optional(),
  currency: AccountCurrencyInputSchema.optional(),
  from: DaySchema.optional(),
  to: DaySchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
});
export type GetCryptoOverviewQueryDto = z.infer<
  typeof GetCryptoOverviewQuerySchema
>;

export const CryptoOverviewResponseSchema = z.strictObject({
  view: ViewSchema,
  canWrite: z.boolean(),
  valuationCurrency: CurrencySchema,
  addresses: z.array(CryptoAddressDtoSchema),
  manualPositions: z.array(CryptoManualPositionDtoSchema),
  reconciliations: z.array(CryptoAssetReconciliationDtoSchema),
  assetPrices: z.array(CryptoAssetPriceSeriesDtoSchema),
});
export type CryptoOverviewResponseDto = z.infer<
  typeof CryptoOverviewResponseSchema
>;

export const RegisterCryptoAddressBodySchema = z
  .strictObject({
    chain: z.string().trim().min(1).max(32),
    address: z.string().trim().min(1).max(4096),
    label: z.string().trim().min(1).max(120),
    visibility: AccountVisibilitySchema.optional(),
    coingeckoId: z
      .string()
      .trim()
      .min(1)
      .max(56)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Expected canonical CoinGecko id")
      .optional(),
    acknowledgeProviderDisclosure: z.boolean(),
    fetchInitialBalance: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCryptoSecretInput(data.address, { mode: "address" }) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["address"],
        message: "Private keys, seed phrases, and keystores are forbidden",
        params: { errorCode: "CRYPTO_SECRET_FORBIDDEN" },
      });
    }
    if (detectCryptoSecretInput(data.label, { mode: "prose" }) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message: "Private keys, seed phrases, and keystores are forbidden",
        params: { errorCode: "CRYPTO_SECRET_FORBIDDEN" },
      });
    }
    if (detectCardSecretInText(data.label) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (!data.acknowledgeProviderDisclosure) {
      ctx.addIssue({
        code: "custom",
        path: ["acknowledgeProviderDisclosure"],
        message:
          "You must acknowledge that this public address will be disclosed to the blockchain RPC/Esplora provider",
        params: { errorCode: "PROVIDER_DISCLOSURE_REQUIRED" },
      });
    }
  });
export type RegisterCryptoAddressBodyDto = z.infer<
  typeof RegisterCryptoAddressBodySchema
>;

export const CryptoAddressResponseSchema = z.strictObject({
  address: CryptoAddressDtoSchema,
});
export type CryptoAddressResponseDto = z.infer<
  typeof CryptoAddressResponseSchema
>;

export const RefreshCryptoAddressBodySchema = z.strictObject({});
export type RefreshCryptoAddressBodyDto = z.infer<
  typeof RefreshCryptoAddressBodySchema
>;

export const RefreshCryptoAddressResponseSchema = z.strictObject({
  address: CryptoAddressDtoSchema,
  observation: CryptoBalanceObservationDtoSchema,
  reconciliation: CryptoAssetReconciliationDtoSchema.nullable(),
});
export type RefreshCryptoAddressResponseDto = z.infer<
  typeof RefreshCryptoAddressResponseSchema
>;

export const CreateManualCryptoPositionBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    chain: z.string().trim().min(1).max(32),
    coingeckoId: z
      .string()
      .trim()
      .min(1)
      .max(56)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Expected canonical CoinGecko id")
      .optional(),
    symbol: z.string().trim().min(1).max(32),
    tradeKind: CryptoManualTradeKindSchema.optional(),
    quantity: CryptoQtyDtoSchema,
    costBasis: MoneyInputSchema.nullable().optional(),
    fee: MoneyInputSchema.nullable().optional(),
    acquiredAt: InstantSchema,
    taxDay: DaySchema.optional(),
    externalId: z.string().trim().min(1).max(256).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const kind = data.tradeKind ?? "buy";
    const atomsBig = BigInt(data.quantity.atoms);
    if (atomsBig < 0n || (kind !== "fee" && atomsBig <= 0n)) {
      ctx.addIssue({
        code: "custom",
        path: ["quantity", "atoms"],
        message: "Quantity must be non-negative (strictly positive unless fee)",
        params: { errorCode: "INVALID_QUANTITY" },
      });
    }
    if (data.costBasis && BigInt(data.costBasis.minor) < 0n) {
      ctx.addIssue({
        code: "custom",
        path: ["costBasis", "minor"],
        message: "Cost basis minor amount must be non-negative",
        params: { errorCode: "INVALID_AMOUNT" },
      });
    }
    if (data.fee && BigInt(data.fee.minor) < 0n) {
      ctx.addIssue({
        code: "custom",
        path: ["fee", "minor"],
        message: "Fee minor amount must be non-negative",
        params: { errorCode: "INVALID_AMOUNT" },
      });
    }
    if (detectCryptoSecretInput(data.symbol, { mode: "prose" }) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["symbol"],
        message: "Private keys and seed phrases are forbidden",
        params: { errorCode: "CRYPTO_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.externalId === "string" &&
      detectCryptoSecretInput(data.externalId, { mode: "address" }) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["externalId"],
        message: "Private keys and seed phrases are forbidden",
        params: { errorCode: "CRYPTO_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      detectCryptoSecretInput(data.notes, { mode: "prose" }) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Private keys and seed phrases are forbidden",
        params: { errorCode: "CRYPTO_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreateManualCryptoPositionBodyDto = z.infer<
  typeof CreateManualCryptoPositionBodySchema
>;

export const CryptoManualPositionResponseSchema = z.strictObject({
  position: CryptoManualPositionDtoSchema,
});
export type CryptoManualPositionResponseDto = z.infer<
  typeof CryptoManualPositionResponseSchema
>;

export const ImportExchangeCsvBodySchema = z
  .strictObject({
    csvText: z.string().min(1).max(5_000_000).optional(),
    fileBase64: z.string().min(1).max(10_000_000).optional(),
    encoding: ImportEncodingSchema.optional(),
    delimiter: CsvDelimiterSchema.optional(),
    visibility: AccountVisibilitySchema.optional(),
    defaultCurrency: AccountCurrencyInputSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const hasText = typeof data.csvText === "string";
    const hasB64 = typeof data.fileBase64 === "string";
    if (hasText === hasB64) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of csvText or fileBase64",
      });
    }
    if (
      hasText &&
      detectCryptoSecretInput(data.csvText!, { mode: "prose" }) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["csvText"],
        message: "Private keys, seed phrases, and keystores are forbidden",
        params: { errorCode: "CRYPTO_SECRET_FORBIDDEN" },
      });
    }
  });
export type ImportExchangeCsvBodyDto = z.infer<
  typeof ImportExchangeCsvBodySchema
>;

export const ExchangeCsvTradeSummaryDtoSchema = z.strictObject({
  kind: TradeKindSchema,
  symbol: z.string().min(1).max(32),
  occurredAt: InstantSchema,
  taxDay: DaySchema,
  quantity: CryptoQtyDtoSchema,
  gross: MoneyDtoSchema.nullable(),
  fee: MoneyDtoSchema.nullable(),
  externalId: z.string().min(1).max(256).nullable(),
});
export type ExchangeCsvTradeSummaryDto = z.infer<
  typeof ExchangeCsvTradeSummaryDtoSchema
>;

export const ImportExchangeCsvResponseSchema = z.strictObject({
  importedCount: z.number().int().nonnegative(),
  duplicateCount: z.number().int().nonnegative(),
  positions: z.array(CryptoManualPositionDtoSchema),
  trades: z.array(ExchangeCsvTradeSummaryDtoSchema),
});
export type ImportExchangeCsvResponseDto = z.infer<
  typeof ImportExchangeCsvResponseSchema
>;

export const ReconcileCryptoBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    chain: CryptoChainSchema,
    coingeckoId: z
      .string()
      .trim()
      .min(1)
      .max(56)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Expected canonical CoinGecko id"),
    choice: CryptoReconciliationChoiceSchema,
    note: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (
      typeof data.note === "string" &&
      detectCryptoSecretInput(data.note, { mode: "prose" }) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["note"],
        message: "Private keys and seed phrases are forbidden",
        params: { errorCode: "CRYPTO_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.note === "string" &&
      data.note.length > 0 &&
      detectCardSecretInText(data.note) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["note"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type ReconcileCryptoBodyDto = z.infer<typeof ReconcileCryptoBodySchema>;

export const ReconcileCryptoResponseSchema = z.strictObject({
  reconciliation: CryptoAssetReconciliationDtoSchema,
});
export type ReconcileCryptoResponseDto = z.infer<
  typeof ReconcileCryptoResponseSchema
>;

// =============================================================================
// M3-09 · Physical Precious Metals (XAU/XAG/XPT/XPD), Buyback & NBP Gold
// =============================================================================

export const MetalCodeSchema = z.enum(PRECIOUS_METAL_CODES);
export type MetalCodeDto = z.infer<typeof MetalCodeSchema>;

export const MetalFormSchema = z.enum(METAL_FORMS);
export type MetalFormDto = z.infer<typeof MetalFormSchema>;

export const MetalDisplayUnitSchema = z.enum(METAL_DISPLAY_UNITS);
export type MetalDisplayUnitDto = z.infer<typeof MetalDisplayUnitSchema>;

export const MetalLotIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type MetalLotIdParamsDto = z.infer<typeof MetalLotIdParamsSchema>;

export const GetMetalsOverviewQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  unit: MetalDisplayUnitSchema.optional(),
  currency: AccountCurrencyInputSchema.optional(),
  metal: MetalCodeSchema.optional(),
  from: DaySchema.optional(),
  to: DaySchema.optional(),
  viewActive: z.enum(["true", "false"]).optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
});
export type GetMetalsOverviewQueryDto = z.infer<
  typeof GetMetalsOverviewQuerySchema
>;

export const MetalLotValuationDtoSchema = z.strictObject({
  displayCurrency: CurrencySchema,
  displayUnit: MetalDisplayUnitSchema,
  pureMassDisplay: z.string().min(1).max(80),
  minorPerGram: PositiveRatioDtoSchema.nullable(),
  spotValue: MoneyDtoSchema.nullable(),
  buybackValue: MoneyDtoSchema.nullable(),
  costInDisplayCurrency: MoneyDtoSchema.nullable(),
  spotGainLoss: MoneyDtoSchema.nullable(),
  buybackGainLoss: MoneyDtoSchema.nullable(),
  spreadCost: MoneyDtoSchema.nullable(),
  fxMissing: z.boolean(),
  quoteAt: InstantSchema.nullable(),
  quoteSource: z.string().min(1).max(64).nullable(),
  delayedSeconds: z.number().int().nonnegative(),
  stale: z.boolean(),
});
export type MetalLotValuationDto = z.infer<typeof MetalLotValuationDtoSchema>;

export const MetalLotDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  metalCode: MetalCodeSchema,
  name: z.string().min(1).max(120),
  form: MetalFormSchema,
  units: z.number().int().min(1),
  unitGrossGrams: PositiveRatioDtoSchema,
  unitGrossGramsDecimal: z.string().min(1).max(80),
  totalGrossGrams: PositiveRatioDtoSchema,
  totalGrossGramsDecimal: z.string().min(1).max(80),
  purityPerMille: PositiveRatioDtoSchema,
  purityPerMilleDecimal: z.string().min(1).max(40),
  pureGrams: PositiveRatioDtoSchema,
  pureGramsDecimal: z.string().min(1).max(80),
  pureTroyOunces: PositiveRatioDtoSchema,
  pureTroyOuncesDecimal: z.string().min(1).max(80),
  acquiredOn: DaySchema,
  cost: MoneyDtoSchema,
  spreadBps: DecimalBigIntStringSchema,
  notes: z.string().max(500).nullable(),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  valuation: MetalLotValuationDtoSchema,
});
export type MetalLotDto = z.infer<typeof MetalLotDtoSchema>;

export const MetalChartPointDtoSchema = z.strictObject({
  day: DaySchema,
  quotedAt: InstantSchema,
  unitPriceDecimal: z.string().min(1).max(80),
  unitPriceMinor: DecimalBigIntStringSchema,
  source: z.string().min(1).max(64),
  delayedSeconds: z.number().int().nonnegative(),
});
export type MetalChartPointDto = z.infer<typeof MetalChartPointDtoSchema>;

export const MetalPriceSeriesDtoSchema = z.strictObject({
  metalCode: MetalCodeSchema,
  canonicalInstrument: z.string().min(1).max(64),
  visibility: AccountVisibilitySchema,
  currency: CurrencySchema,
  displayUnit: MetalDisplayUnitSchema,
  spotQuote: MarketQuoteDtoSchema.nullable(),
  spotPerDisplayUnitDecimal: z.string().min(1).max(80).nullable(),
  spotPerDisplayUnitMinor: DecimalBigIntStringSchema.nullable(),
  delayedSeconds: z.number().int().nonnegative(),
  quotedAt: InstantSchema.nullable(),
  fetchedAt: InstantSchema.nullable(),
  stale: z.boolean(),
  entitlementMissing: z.boolean(),
  entitlementError: z.string().max(256).nullable(),
  licenseTier: z.string().min(1).max(64),
  recommendedPollIntervalSeconds: z.number().int().positive(),
  commercialUseAllowed: z.boolean(),
  attribution: z.string().min(1).max(256),
  history: z.array(MetalChartPointDtoSchema),
  fromCache: z.boolean(),
  refreshSkipped: z.boolean(),
});
export type MetalPriceSeriesDto = z.infer<typeof MetalPriceSeriesDtoSchema>;

export const NbpGoldPanelDtoSchema = z.strictObject({
  instrument: z.literal("goldPL:XAU"),
  source: z.string().min(1).max(64),
  basis: z.literal("fixing"),
  unit: z.literal("g"),
  currency: z.literal("PLN"),
  latestQuote: MarketQuoteDtoSchema.nullable(),
  history: z.array(MarketQuoteDtoSchema),
  stale: z.boolean(),
  fromCache: z.boolean(),
  refreshSkipped: z.boolean(),
});
export type NbpGoldPanelDto = z.infer<typeof NbpGoldPanelDtoSchema>;

export const MetalsByMetalSummaryDtoSchema = z.strictObject({
  metalCode: MetalCodeSchema,
  pureGramsDecimal: z.string().min(1).max(80),
  pureTroyOuncesDecimal: z.string().min(1).max(80),
  costMinor: DecimalBigIntStringSchema.nullable(),
  spotMinor: DecimalBigIntStringSchema.nullable(),
  buybackMinor: DecimalBigIntStringSchema.nullable(),
});
export type MetalsByMetalSummaryDto = z.infer<
  typeof MetalsByMetalSummaryDtoSchema
>;

export const MetalsOverviewSummaryDtoSchema = z.strictObject({
  lotCount: z.number().int().nonnegative(),
  valuedLotCount: z.number().int().nonnegative(),
  displayCurrency: CurrencySchema,
  displayUnit: MetalDisplayUnitSchema,
  totalCostMinor: DecimalBigIntStringSchema.nullable(),
  totalSpotMinor: DecimalBigIntStringSchema.nullable(),
  totalBuybackMinor: DecimalBigIntStringSchema.nullable(),
  spotGainLossMinor: DecimalBigIntStringSchema.nullable(),
  buybackGainLossMinor: DecimalBigIntStringSchema.nullable(),
  totalSpreadCostMinor: DecimalBigIntStringSchema.nullable(),
  totalsByMetal: z.array(MetalsByMetalSummaryDtoSchema),
});
export type MetalsOverviewSummaryDto = z.infer<
  typeof MetalsOverviewSummaryDtoSchema
>;

export const MetalsOverviewResponseSchema = z.strictObject({
  view: ViewSchema,
  canWrite: z.boolean(),
  displayCurrency: CurrencySchema,
  displayUnit: MetalDisplayUnitSchema,
  selectedMetal: MetalCodeSchema,
  recommendedPollIntervalSeconds: z.number().int().positive(),
  lots: z.array(MetalLotDtoSchema),
  summary: MetalsOverviewSummaryDtoSchema,
  series: z.array(MetalPriceSeriesDtoSchema),
  nbpGold: NbpGoldPanelDtoSchema,
});
export type MetalsOverviewResponseDto = z.infer<
  typeof MetalsOverviewResponseSchema
>;

export const CreateMetalLotBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    metalCode: MetalCodeSchema,
    name: z.string().trim().min(1).max(120),
    form: MetalFormSchema,
    units: z.number().int().min(1).max(1_000_000).optional(),
    grossWeight: z.string().trim().min(1).max(40),
    grossUnit: MetalDisplayUnitSchema.optional(),
    purityPerMille: z.string().trim().min(1).max(32),
    acquiredOn: DaySchema,
    cost: MoneyInputSchema,
    spreadBps: z.number().int().min(0).max(10_000).optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    try {
      parsePositiveDecimalToRatio(data.grossWeight, 12);
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["grossWeight"],
        message: "Gross weight must be a strictly positive decimal number",
      });
    }
    try {
      const p = parsePositiveDecimalToRatio(data.purityPerMille, 6);
      assertPurityPerMille(p);
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["purityPerMille"],
        message: "Purity per mille must be strictly > 0 and <= 1000",
      });
    }
    if (BigInt(data.cost.minor) < 0n) {
      ctx.addIssue({
        code: "custom",
        path: ["cost", "minor"],
        message: "Cost minor amount must be non-negative",
      });
    }
    if (detectCardSecretInText(data.name) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreateMetalLotBodyDto = z.infer<typeof CreateMetalLotBodySchema>;

export const UpdateMetalLotBodySchema = z
  .strictObject({
    metalCode: MetalCodeSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    form: MetalFormSchema.optional(),
    units: z.number().int().min(1).max(1_000_000).optional(),
    grossWeight: z.string().trim().min(1).max(40).optional(),
    grossUnit: MetalDisplayUnitSchema.optional(),
    purityPerMille: z.string().trim().min(1).max(32).optional(),
    acquiredOn: DaySchema.optional(),
    cost: MoneyInputSchema.optional(),
    spreadBps: z.number().int().min(0).max(10_000).optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.grossWeight !== undefined) {
      try {
        parsePositiveDecimalToRatio(data.grossWeight, 12);
      } catch {
        ctx.addIssue({
          code: "custom",
          path: ["grossWeight"],
          message: "Gross weight must be a strictly positive decimal number",
        });
      }
    }
    if (data.purityPerMille !== undefined) {
      try {
        const p = parsePositiveDecimalToRatio(data.purityPerMille, 6);
        assertPurityPerMille(p);
      } catch {
        ctx.addIssue({
          code: "custom",
          path: ["purityPerMille"],
          message: "Purity per mille must be strictly > 0 and <= 1000",
        });
      }
    }
    if (data.cost && BigInt(data.cost.minor) < 0n) {
      ctx.addIssue({
        code: "custom",
        path: ["cost", "minor"],
        message: "Cost minor amount must be non-negative",
      });
    }
    if (data.name !== undefined && detectCardSecretInText(data.name) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type UpdateMetalLotBodyDto = z.infer<typeof UpdateMetalLotBodySchema>;

export const MetalLotResponseSchema = z.strictObject({
  lot: MetalLotDtoSchema,
});
export type MetalLotResponseDto = z.infer<typeof MetalLotResponseSchema>;

// =============================================================================
// M3-10 · Real Estate, Vehicles, Periodic Appraisals, Loans & Debt Payoff
// =============================================================================

export const NonNegativeRatioDtoSchema = z.strictObject({
  n: z
    .string()
    .regex(/^(0|[1-9]\d{0,77})$/, "Expected non-negative ratio numerator"),
  d: PositiveNumeric78StringSchema,
});
export type NonNegativeRatioDto = z.infer<typeof NonNegativeRatioDtoSchema>;

export const PropertyAssetKindSchema = z.enum(PROPERTY_ASSET_KINDS);
export type PropertyAssetKindDto = z.infer<typeof PropertyAssetKindSchema>;

export const AppraisalMethodSchema = z.enum(APPRAISAL_METHODS);
export type AppraisalMethodDto = z.infer<typeof AppraisalMethodSchema>;

export const LoanKindSchema = z.enum(LOAN_KINDS);
export type LoanKindDto = z.infer<typeof LoanKindSchema>;

export const LoanScheduleModeSchema = z.enum(LOAN_SCHEDULE_MODES);
export type LoanScheduleModeDto = z.infer<typeof LoanScheduleModeSchema>;

export const PayoffStrategySchema = z.enum(PAYOFF_STRATEGIES);
export type PayoffStrategyDto = z.infer<typeof PayoffStrategySchema>;

export const PropertyIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type PropertyIdParamsDto = z.infer<typeof PropertyIdParamsSchema>;

export const LoanIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type LoanIdParamsDto = z.infer<typeof LoanIdParamsSchema>;

export const GetAssetsOverviewQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
  extraMonthlyMinor: NonNegativeMinorAmountInputSchema.optional(),
});
export type GetAssetsOverviewQueryDto = z.infer<
  typeof GetAssetsOverviewQuerySchema
>;

export const AppraisalDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  propertyId: UuidSchema,
  valuedOn: DaySchema,
  value: MoneyDtoSchema,
  method: AppraisalMethodSchema,
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type AppraisalDto = z.infer<typeof AppraisalDtoSchema>;

export const PropertyDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  assetKind: PropertyAssetKindSchema,
  name: z.string().min(1).max(120),
  currency: CurrencySchema,
  acquiredOn: DaySchema,
  acquisitionCost: MoneyDtoSchema,
  disposedOn: DaySchema.nullable(),
  disposalProceeds: MoneyDtoSchema.nullable(),
  notes: z.string().max(500).nullable(),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  latestAppraisal: AppraisalDtoSchema.nullable(),
  appraisals: z.array(AppraisalDtoSchema),
  currentValue: MoneyDtoSchema,
  currentValueInBase: MoneyDtoSchema.nullable(),
  gainLoss: MoneyDtoSchema,
  linkedLoansCount: z.number().int().nonnegative(),
  linkedDebtInBase: MoneyDtoSchema.nullable(),
  equityInBase: MoneyDtoSchema.nullable(),
  fxMissing: z.boolean(),
});
export type PropertyDto = z.infer<typeof PropertyDtoSchema>;

export const LoanActualInstallmentDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  loanId: UuidSchema,
  paidOn: DaySchema,
  openingBalance: MoneyDtoSchema,
  principal: MoneyDtoSchema,
  interest: MoneyDtoSchema,
  extra: MoneyDtoSchema,
  total: MoneyDtoSchema,
  outstanding: MoneyDtoSchema,
  annualRateBps: z.number().int().min(0).max(100_000),
  linkedTransactionId: UuidSchema.nullable(),
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type LoanActualInstallmentDto = z.infer<
  typeof LoanActualInstallmentDtoSchema
>;

export const LoanForecastInstallmentDtoSchema = z.strictObject({
  month: z.number().int().min(1),
  openingBalance: MoneyDtoSchema,
  interest: MoneyDtoSchema,
  principal: MoneyDtoSchema,
  extra: MoneyDtoSchema,
  payment: MoneyDtoSchema,
  outstanding: MoneyDtoSchema,
  rate: NonNegativeRatioDtoSchema,
});
export type LoanForecastInstallmentDto = z.infer<
  typeof LoanForecastInstallmentDtoSchema
>;

export const LoanActualTotalsDtoSchema = z.strictObject({
  count: z.number().int().nonnegative(),
  principalPaid: MoneyDtoSchema,
  interestPaid: MoneyDtoSchema,
  extraPaid: MoneyDtoSchema,
  totalPaid: MoneyDtoSchema,
});
export type LoanActualTotalsDto = z.infer<typeof LoanActualTotalsDtoSchema>;

export const LoanDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  propertyId: UuidSchema.nullable(),
  name: z.string().min(1).max(120),
  lender: z.string().max(120).nullable(),
  loanKind: LoanKindSchema,
  currency: CurrencySchema,
  principal: MoneyDtoSchema,
  currentBalance: MoneyDtoSchema,
  currentBalanceInBase: MoneyDtoSchema.nullable(),
  fxMissing: z.boolean(),
  annualRateBps: z.number().int().min(0).max(100_000),
  monthlyRate: NonNegativeRatioDtoSchema,
  termMonths: z.number().int().min(1).max(MAX_LOAN_TERM_MONTHS),
  remainingMonths: z.number().int().min(0).max(MAX_LOAN_TERM_MONTHS),
  prepaymentMode: LoanScheduleModeSchema,
  scheduledPayment: MoneyDtoSchema,
  startedOn: DaySchema,
  notes: z.string().max(500).nullable(),
  closedAt: InstantSchema.nullable(),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  actualTotals: LoanActualTotalsDtoSchema,
  actualInstallments: z.array(LoanActualInstallmentDtoSchema),
  forecastSchedule: z.array(LoanForecastInstallmentDtoSchema),
  forecastTotalInterest: MoneyDtoSchema,
  forecastTotalPayment: MoneyDtoSchema,
  forecastMonths: z.number().int().nonnegative(),
});
export type LoanDto = z.infer<typeof LoanDtoSchema>;

export const DebtPayoffDebtTimelineDtoSchema = z.strictObject({
  loanId: UuidSchema,
  name: z.string().min(1).max(120),
  currency: CurrencySchema,
  initialBalance: MoneyDtoSchema,
  annualRateBps: z.number().int().min(0).max(100_000),
  minPayment: MoneyDtoSchema,
  payoffMonth: z.number().int().nonnegative(),
  debtFreeDate: DaySchema.nullable(),
  totalInterest: MoneyDtoSchema,
  totalPrincipal: MoneyDtoSchema,
  totalExtra: MoneyDtoSchema,
  totalPaid: MoneyDtoSchema,
});
export type DebtPayoffDebtTimelineDto = z.infer<
  typeof DebtPayoffDebtTimelineDtoSchema
>;

export const DebtPayoffStrategyPlanDtoSchema = z.strictObject({
  strategy: PayoffStrategySchema,
  months: z.number().int().nonnegative(),
  monthsSaved: z.number().int(),
  debtFreeDate: DaySchema.nullable(),
  totalInterest: MoneyDtoSchema,
  interestSaved: MoneyDtoSchema,
  totalPrincipal: MoneyDtoSchema,
  totalPaid: MoneyDtoSchema,
  timeline: z.array(DebtPayoffDebtTimelineDtoSchema),
});
export type DebtPayoffStrategyPlanDto = z.infer<
  typeof DebtPayoffStrategyPlanDtoSchema
>;

export const DebtPayoffComparisonDtoSchema = z.strictObject({
  baseCurrency: CurrencySchema,
  asOf: DaySchema,
  extraMonthly: MoneyDtoSchema,
  activeDebtCount: z.number().int().nonnegative(),
  excludedLoanIds: z.array(UuidSchema),
  baselineMonths: z.number().int().nonnegative(),
  baselineDebtFreeDate: DaySchema.nullable(),
  baselineTotalInterest: MoneyDtoSchema,
  recommendedStrategy: PayoffStrategySchema,
  interestDelta: MoneyDtoSchema,
  monthsDelta: z.number().int(),
  avalanche: DebtPayoffStrategyPlanDtoSchema,
  snowball: DebtPayoffStrategyPlanDtoSchema,
});
export type DebtPayoffComparisonDto = z.infer<
  typeof DebtPayoffComparisonDtoSchema
>;

export const AssetsOverviewSummaryDtoSchema = z.strictObject({
  baseCurrency: CurrencySchema,
  totalPropertyValueInBase: MoneyDtoSchema,
  totalDebtInBase: MoneyDtoSchema,
  netPropertyEquityInBase: MoneyDtoSchema,
  activePropertiesCount: z.number().int().nonnegative(),
  disposedPropertiesCount: z.number().int().nonnegative(),
  activeLoansCount: z.number().int().nonnegative(),
  closedLoansCount: z.number().int().nonnegative(),
  fxMissingCount: z.number().int().nonnegative(),
});
export type AssetsOverviewSummaryDto = z.infer<
  typeof AssetsOverviewSummaryDtoSchema
>;

export const AssetsOverviewResponseSchema = z.strictObject({
  summary: AssetsOverviewSummaryDtoSchema,
  properties: z.array(PropertyDtoSchema),
  loans: z.array(LoanDtoSchema),
  debtPayoff: DebtPayoffComparisonDtoSchema,
});
export type AssetsOverviewResponseDto = z.infer<
  typeof AssetsOverviewResponseSchema
>;

function addCardSecretIssuesIfAny(
  ctx: z.RefinementCtx,
  fields: ReadonlyArray<readonly [string, string | null | undefined]>,
): void {
  for (const [pathKey, rawValue] of fields) {
    if (
      typeof rawValue === "string" &&
      rawValue.length > 0 &&
      detectCardSecretInText(rawValue) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: [pathKey],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  }
}

export const CreatePropertyBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    assetKind: PropertyAssetKindSchema,
    name: z.string().trim().min(1).max(120),
    currency: AccountCurrencyInputSchema,
    acquiredOn: DaySchema,
    acquisitionCostMinor: NonNegativeMinorAmountInputSchema,
    disposedOn: DaySchema.nullable().optional(),
    disposalProceedsMinor: NonNegativeMinorAmountInputSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.disposedOn && data.disposedOn < data.acquiredOn) {
      ctx.addIssue({
        code: "custom",
        path: ["disposedOn"],
        message: "Disposal date cannot precede acquisition date",
      });
    }
    if (
      data.disposalProceedsMinor !== undefined &&
      data.disposalProceedsMinor !== null &&
      !data.disposedOn
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["disposalProceedsMinor"],
        message: "Disposal proceeds require a disposal date",
      });
    }
    addCardSecretIssuesIfAny(ctx, [
      ["name", data.name],
      ["notes", data.notes],
    ]);
  });
export type CreatePropertyBodyDto = z.infer<typeof CreatePropertyBodySchema>;

export const UpdatePropertyBodySchema = z
  .strictObject({
    assetKind: PropertyAssetKindSchema.optional(),
    name: z.string().trim().min(1).max(120).optional(),
    acquiredOn: DaySchema.optional(),
    acquisitionCostMinor: NonNegativeMinorAmountInputSchema.optional(),
    disposedOn: DaySchema.nullable().optional(),
    disposalProceedsMinor: NonNegativeMinorAmountInputSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.acquiredOn && data.disposedOn && data.disposedOn < data.acquiredOn) {
      ctx.addIssue({
        code: "custom",
        path: ["disposedOn"],
        message: "Disposal date cannot precede acquisition date",
      });
    }
    if (
      data.disposalProceedsMinor !== undefined &&
      data.disposalProceedsMinor !== null &&
      data.disposedOn === null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["disposalProceedsMinor"],
        message: "Disposal proceeds cannot be set when clearing disposal date",
      });
    }
    addCardSecretIssuesIfAny(ctx, [
      ["name", data.name],
      ["notes", data.notes],
    ]);
  });
export type UpdatePropertyBodyDto = z.infer<typeof UpdatePropertyBodySchema>;

export const PropertyResponseSchema = z.strictObject({
  property: PropertyDtoSchema,
});
export type PropertyResponseDto = z.infer<typeof PropertyResponseSchema>;

export const RecordAppraisalBodySchema = z
  .strictObject({
    valuedOn: DaySchema,
    valueMinor: NonNegativeMinorAmountInputSchema,
    method: AppraisalMethodSchema.optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssuesIfAny(ctx, [["notes", data.notes]]);
  });
export type RecordAppraisalBodyDto = z.infer<typeof RecordAppraisalBodySchema>;

export const RecordAppraisalResponseSchema = z.strictObject({
  appraisal: AppraisalDtoSchema,
  property: PropertyDtoSchema,
});
export type RecordAppraisalResponseDto = z.infer<
  typeof RecordAppraisalResponseSchema
>;

export const CreateLoanBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    propertyId: UuidSchema.nullable().optional(),
    name: z.string().trim().min(1).max(120),
    lender: z.string().trim().min(1).max(120).nullable().optional(),
    loanKind: LoanKindSchema.optional(),
    currency: AccountCurrencyInputSchema,
    principalMinor: PositiveMinorAmountInputSchema,
    currentBalanceMinor: NonNegativeMinorAmountInputSchema.optional(),
    annualRateBps: z.number().int().min(0).max(100_000),
    termMonths: z.number().int().min(1).max(MAX_LOAN_TERM_MONTHS),
    remainingMonths: z.number().int().min(0).max(MAX_LOAN_TERM_MONTHS).optional(),
    prepaymentMode: LoanScheduleModeSchema.optional(),
    scheduledPaymentMinor: PositiveMinorAmountInputSchema.optional(),
    startedOn: DaySchema,
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.remainingMonths !== undefined &&
      data.remainingMonths > data.termMonths
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["remainingMonths"],
        message: "Remaining months cannot exceed term months",
      });
    }
    if (data.currentBalanceMinor !== undefined) {
      const bal = BigInt(data.currentBalanceMinor);
      if (bal > 0n && data.remainingMonths === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["remainingMonths"],
          message: "Active loan with positive balance requires remainingMonths >= 1",
        });
      }
    }
    addCardSecretIssuesIfAny(ctx, [
      ["name", data.name],
      ["lender", data.lender],
      ["notes", data.notes],
    ]);
  });
export type CreateLoanBodyDto = z.infer<typeof CreateLoanBodySchema>;

export const UpdateLoanBodySchema = z
  .strictObject({
    propertyId: UuidSchema.nullable().optional(),
    name: z.string().trim().min(1).max(120).optional(),
    lender: z.string().trim().min(1).max(120).nullable().optional(),
    loanKind: LoanKindSchema.optional(),
    annualRateBps: z.number().int().min(0).max(100_000).optional(),
    remainingMonths: z.number().int().min(0).max(MAX_LOAN_TERM_MONTHS).optional(),
    prepaymentMode: LoanScheduleModeSchema.optional(),
    scheduledPaymentMinor: PositiveMinorAmountInputSchema.optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    addCardSecretIssuesIfAny(ctx, [
      ["name", data.name],
      ["lender", data.lender],
      ["notes", data.notes],
    ]);
  });
export type UpdateLoanBodyDto = z.infer<typeof UpdateLoanBodySchema>;

export const LoanResponseSchema = z.strictObject({
  loan: LoanDtoSchema,
});
export type LoanResponseDto = z.infer<typeof LoanResponseSchema>;

export const RecordLoanInstallmentBodySchema = z
  .strictObject({
    paidOn: DaySchema,
    extraMinor: NonNegativeMinorAmountInputSchema.optional(),
    paymentMinor: PositiveMinorAmountInputSchema.optional(),
    extraOnly: z.boolean().optional(),
    linkedTransactionId: UuidSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.extraOnly) {
      if (data.paymentMinor !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["paymentMinor"],
          message: "paymentMinor cannot be combined with extraOnly",
        });
      }
      if (!data.extraMinor || BigInt(data.extraMinor) <= 0n) {
        ctx.addIssue({
          code: "custom",
          path: ["extraMinor"],
          message: "extraOnly requires strictly positive extraMinor",
        });
      }
    }
    addCardSecretIssuesIfAny(ctx, [["notes", data.notes]]);
  });
export type RecordLoanInstallmentBodyDto = z.infer<
  typeof RecordLoanInstallmentBodySchema
>;

export const RecordLoanInstallmentResponseSchema = z.strictObject({
  installment: LoanActualInstallmentDtoSchema,
  loan: LoanDtoSchema,
});
export type RecordLoanInstallmentResponseDto = z.infer<
  typeof RecordLoanInstallmentResponseSchema
>;

export const SimulateDebtPayoffBodySchema = z.strictObject({
  view: ViewSchema.optional(),
  extraMonthlyMinor: NonNegativeMinorAmountInputSchema,
  loanIds: z.array(UuidSchema).min(1).max(100).optional(),
});
export type SimulateDebtPayoffBodyDto = z.infer<
  typeof SimulateDebtPayoffBodySchema
>;

export const SimulateDebtPayoffResponseSchema = z.strictObject({
  comparison: DebtPayoffComparisonDtoSchema,
});
export type SimulateDebtPayoffResponseDto = z.infer<
  typeof SimulateDebtPayoffResponseSchema
>;

export const ValuationRunStateSchema = z.enum([
  "pending",
  "running",
  "ready",
  "published",
  "superseded",
  "failed",
  "aborted",
]);
export type ValuationRunStateDto = z.infer<typeof ValuationRunStateSchema>;

export const WealthGapKindSchema = z.enum([
  "fx",
  "broker_quote",
  "crypto_quote",
  "metal_quote",
  "bond",
  "opening_balance",
]);
export type WealthGapKindDto = z.infer<typeof WealthGapKindSchema>;

export const WealthGapDtoSchema = z.strictObject({
  kind: WealthGapKindSchema,
  day: DaySchema,
  instrument: z.string().min(1).max(160),
  currency: CurrencySchema,
  reason: z.string().min(1).max(512),
  lastKnownDay: DaySchema.nullable(),
});
export type WealthGapDto = z.infer<typeof WealthGapDtoSchema>;

export const WealthDayDtoSchema = z.strictObject({
  day: DaySchema,
  baseCurrency: CurrencySchema,
  cashMinor: DecimalBigIntStringSchema,
  brokerMinor: DecimalBigIntStringSchema,
  walletMinor: DecimalBigIntStringSchema.nullable(),
  manualCryptoMinor: DecimalBigIntStringSchema,
  metalsMinor: DecimalBigIntStringSchema,
  propertyMinor: DecimalBigIntStringSchema,
  bondsMinor: DecimalBigIntStringSchema,
  receivablesMinor: DecimalBigIntStringSchema,
  loansMinor: DecimalBigIntStringSchema,
  payablesMinor: DecimalBigIntStringSchema,
  assetsMinor: DecimalBigIntStringSchema,
  liabilitiesMinor: DecimalBigIntStringSchema,
  totalMinor: DecimalBigIntStringSchema,
  isComplete: z.boolean(),
  missing: z.array(WealthGapDtoSchema),
  pricedAsOf: z.record(z.string(), DaySchema),
});
export type WealthDayDto = z.infer<typeof WealthDayDtoSchema>;

export const ValuationRunDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  generation: DecimalBigIntStringSchema,
  state: ValuationRunStateSchema,
  baseCurrency: CurrencySchema,
  fromDay: DaySchema,
  toDay: DaySchema,
  earliestDirtyDay: DaySchema.nullable(),
  sourceRevision: z.string().min(1).max(256),
  membershipEpoch: DecimalBigIntStringSchema,
  missingCount: z.number().int().min(0),
  missingSummary: z.array(WealthGapDtoSchema),
  isActive: z.boolean(),
  publishedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: z.number().int().min(1),
});
export type ValuationRunDto = z.infer<typeof ValuationRunDtoSchema>;

export const GetNetWorthHistoryQuerySchema = z
  .strictObject({
    view: ViewSchema.optional(),
    from: DaySchema.optional(),
    to: DaySchema.optional(),
    baseCurrency: CurrencyInputSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from > data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "from must be <= to",
      });
    }
  });
export type GetNetWorthHistoryQueryDto = z.infer<
  typeof GetNetWorthHistoryQuerySchema
>;

export const NetWorthHistoryResponseSchema = z.strictObject({
  view: ViewSchema,
  baseCurrency: CurrencySchema,
  from: DaySchema.nullable(),
  to: DaySchema.nullable(),
  days: z.array(WealthDayDtoSchema),
  runs: z.array(ValuationRunDtoSchema),
  missingCount: z.number().int().min(0),
});
export type NetWorthHistoryResponseDto = z.infer<
  typeof NetWorthHistoryResponseSchema
>;

export const BackfillNetWorthBodySchema = z
  .strictObject({
    view: ViewSchema.optional(),
    from: DaySchema.optional(),
    to: DaySchema.optional(),
    baseCurrency: CurrencyInputSchema.optional(),
    earliestDirtyDay: DaySchema.optional(),
    publish: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from > data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "from must be <= to",
      });
    }
    if (data.earliestDirtyDay) {
      if (data.from && data.earliestDirtyDay < data.from) {
        ctx.addIssue({
          code: "custom",
          path: ["earliestDirtyDay"],
          message: "earliestDirtyDay must be >= from",
        });
      }
      if (data.to && data.earliestDirtyDay > data.to) {
        ctx.addIssue({
          code: "custom",
          path: ["earliestDirtyDay"],
          message: "earliestDirtyDay must be <= to",
        });
      }
    }
  });
export type BackfillNetWorthBodyDto = z.infer<
  typeof BackfillNetWorthBodySchema
>;

export const BackfillNetWorthScopeRunDtoSchema = z.strictObject({
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  run: ValuationRunDtoSchema,
});
export type BackfillNetWorthScopeRunDto = z.infer<
  typeof BackfillNetWorthScopeRunDtoSchema
>;

export const BackfillNetWorthResponseSchema = z.strictObject({
  runs: z.array(BackfillNetWorthScopeRunDtoSchema),
  published: z.boolean(),
});
export type BackfillNetWorthResponseDto = z.infer<
  typeof BackfillNetWorthResponseSchema
>;

export const ListNetWorthRunsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListNetWorthRunsQueryDto = z.infer<
  typeof ListNetWorthRunsQuerySchema
>;

export const ListNetWorthRunsResponseSchema = z.strictObject({
  runs: z.array(ValuationRunDtoSchema),
});
export type ListNetWorthRunsResponseDto = z.infer<
  typeof ListNetWorthRunsResponseSchema
>;

export const NetWorthRunIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type NetWorthRunIdParamsDto = z.infer<typeof NetWorthRunIdParamsSchema>;

export const NetWorthRunResponseSchema = z.strictObject({
  run: ValuationRunDtoSchema,
});
export type NetWorthRunResponseDto = z.infer<typeof NetWorthRunResponseSchema>;

export const PerformanceWarningCodeSchema = z.enum([
  "EMPTY_PERIODS",
  "MISSING_BOUNDARY_VALUATION",
  "NON_POSITIVE_START",
  "INSUFFICIENT_FLOWS",
  "NO_SIGN_CHANGE",
  "MULTIPLE_SIGN_CHANGES",
  "UNRESOLVED_BRACKET",
  "UNRESOLVED_CONVERGENCE",
]);
export type PerformanceWarningCodeDto = z.infer<
  typeof PerformanceWarningCodeSchema
>;

export const SignedRatioDtoSchema = z.strictObject({
  n: DecimalBigIntStringSchema,
  d: z.string().regex(/^[1-9]\d*$/, "Expected strictly positive integer string"),
});
export type SignedRatioDto = z.infer<typeof SignedRatioDtoSchema>;

export const GetNetWorthPerformanceQuerySchema = GetNetWorthHistoryQuerySchema;
export type GetNetWorthPerformanceQueryDto = GetNetWorthHistoryQueryDto;

export const TwrPerformanceDtoSchema = z.strictObject({
  ratio: SignedRatioDtoSchema.nullable(),
  bps: DecimalBigIntStringSchema.nullable(),
  warning: PerformanceWarningCodeSchema.nullable(),
  periodsCount: z.number().int().min(0),
});
export type TwrPerformanceDto = z.infer<typeof TwrPerformanceDtoSchema>;

export const XirrPerformanceDtoSchema = z.strictObject({
  ratio: SignedRatioDtoSchema.nullable(),
  bps: DecimalBigIntStringSchema.nullable(),
  warning: PerformanceWarningCodeSchema.nullable(),
  iterations: z.number().int().min(0),
  signChanges: z.number().int().min(0),
  mergedFlowCount: z.number().int().min(0),
});
export type XirrPerformanceDto = z.infer<typeof XirrPerformanceDtoSchema>;

export const NetWorthPerformanceResponseSchema = z.strictObject({
  view: ViewSchema,
  baseCurrency: CurrencySchema,
  from: DaySchema.nullable(),
  to: DaySchema.nullable(),
  twr: TwrPerformanceDtoSchema,
  xirr: XirrPerformanceDtoSchema,
  externalFlowsCount: z.number().int().min(0),
  excludedTransfersCount: z.number().int().min(0),
  incompleteDaysCount: z.number().int().min(0),
});
export type NetWorthPerformanceResponseDto = z.infer<
  typeof NetWorthPerformanceResponseSchema
>;

export const RetirementWrapperKindSchema = z.enum(RETIREMENT_WRAPPER_KINDS);
export type RetirementWrapperKindDto = z.infer<
  typeof RetirementWrapperKindSchema
>;

export const EmploymentProfileSchema = z.enum(EMPLOYMENT_PROFILES);
export type EmploymentProfileDto = z.infer<typeof EmploymentProfileSchema>;

export const ContributionPartySchema = z.enum(CONTRIBUTION_PARTIES);
export type ContributionPartyDto = z.infer<typeof ContributionPartySchema>;

export const LimitStatusSchema = z.enum([
  "ok",
  "missing_payroll",
  "missing_limit",
]);
export type LimitStatusDto = z.infer<typeof LimitStatusSchema>;

export const LimitErrorCodeSchema = z.enum([
  "MISSING_PAYROLL",
  "MISSING_LIMIT",
]);
export type LimitErrorCodeDto = z.infer<typeof LimitErrorCodeSchema>;

export const LimitRuleKindSchema = z.enum([
  "fixed_amount",
  "payroll_percent",
]);
export type LimitRuleKindDto = z.infer<typeof LimitRuleKindSchema>;

export const LimitBasisSchema = z.enum(["projected_avg_wage", "gross_payroll"]);
export type LimitBasisDto = z.infer<typeof LimitBasisSchema>;

export const LimitSourceMetadataDtoSchema = z.strictObject({
  citation: z.string().min(1),
  url: z.string(),
  effectiveFrom: DaySchema,
  version: z.string().min(1),
  ruleKind: LimitRuleKindSchema,
  basis: LimitBasisSchema,
  year: z.number().int().min(1999).max(2100),
  kind: RetirementWrapperKindSchema,
  employment: z.enum(["employee", "self_employed", "all"]),
});
export type LimitSourceMetadataDto = z.infer<
  typeof LimitSourceMetadataDtoSchema
>;

export const PeriodLimitDetailDtoSchema = z.strictObject({
  period: z.string().min(1),
  payrollMinor: DecimalBigIntStringSchema.nullable(),
  employeeAllowedMinor: DecimalBigIntStringSchema.nullable(),
  employerAllowedMinor: DecimalBigIntStringSchema.nullable(),
  totalAllowedMinor: DecimalBigIntStringSchema.nullable(),
  employeePaidMinor: DecimalBigIntStringSchema,
  employerPaidMinor: DecimalBigIntStringSchema,
  totalPaidMinor: DecimalBigIntStringSchema,
  missingPayroll: z.boolean(),
});
export type PeriodLimitDetailDto = z.infer<typeof PeriodLimitDetailDtoSchema>;

export const WrapperLimitSummaryDtoSchema = z.strictObject({
  kind: RetirementWrapperKindSchema,
  employment: EmploymentProfileSchema,
  status: LimitStatusSchema,
  code: LimitErrorCodeSchema.nullable(),
  currency: CurrencySchema,
  allowedMinor: DecimalBigIntStringSchema.nullable(),
  paidMinor: DecimalBigIntStringSchema,
  remainingMinor: DecimalBigIntStringSchema.nullable(),
  excessMinor: DecimalBigIntStringSchema.nullable(),
  employeeAllowedMinor: DecimalBigIntStringSchema.nullable(),
  employerAllowedMinor: DecimalBigIntStringSchema.nullable(),
  employeePaidMinor: DecimalBigIntStringSchema,
  employerPaidMinor: DecimalBigIntStringSchema,
  employeeRemainingMinor: DecimalBigIntStringSchema.nullable(),
  employerRemainingMinor: DecimalBigIntStringSchema.nullable(),
  employeeExcessMinor: DecimalBigIntStringSchema.nullable(),
  employerExcessMinor: DecimalBigIntStringSchema.nullable(),
  periodLimitsSumMinor: DecimalBigIntStringSchema.nullable(),
  missingPayrollPeriods: z.array(z.string()),
  periods: z.array(PeriodLimitDetailDtoSchema),
  incompleteCoverage: z.boolean(),
  source: LimitSourceMetadataDtoSchema.nullable(),
});
export type WrapperLimitSummaryDto = z.infer<
  typeof WrapperLimitSummaryDtoSchema
>;

export const PersonRetirementSummaryDtoSchema = z.strictObject({
  personId: UuidSchema,
  isSelf: z.boolean(),
  employmentProfile: EmploymentProfileSchema,
  wrappers: z.array(WrapperLimitSummaryDtoSchema),
  incompleteCoverage: z.boolean(),
  incompleteCoverageReasons: z.array(z.string()),
});
export type PersonRetirementSummaryDto = z.infer<
  typeof PersonRetirementSummaryDtoSchema
>;

export const RetirementPortfolioSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string(),
  taxWrapper: z.string(),
  currency: CurrencySchema,
  visibility: AccountVisibilitySchema,
  scopeId: UuidSchema,
});
export type RetirementPortfolioSummaryDto = z.infer<
  typeof RetirementPortfolioSummaryDtoSchema
>;

export const ContributionDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  portfolioId: UuidSchema.nullable(),
  portfolioName: z.string().nullable(),
  year: z.number().int().min(1999).max(2100),
  kind: RetirementWrapperKindSchema,
  employmentProfile: z.string(),
  party: ContributionPartySchema,
  paid: MoneyDtoSchema,
  payroll: MoneyDtoSchema.nullable(),
  occurredOn: DaySchema,
  source: z.string(),
  version: z.number().int().min(1),
  notes: z.string().nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ContributionDto = z.infer<typeof ContributionDtoSchema>;

export const GetRetirementLimitsQuerySchema = z.strictObject({
  year: z.coerce.number().int().min(1999).max(2100).optional(),
  view: ViewSchema.optional(),
  employmentProfile: EmploymentProfileSchema.optional(),
});
export type GetRetirementLimitsQueryDto = z.infer<
  typeof GetRetirementLimitsQuerySchema
>;

export const GetRetirementLimitsResponseSchema = z.strictObject({
  country: z.string(),
  year: z.number().int().min(1999).max(2100),
  availableYears: z.array(z.number().int().min(1999).max(2100)),
  view: ViewSchema,
  employmentProfile: EmploymentProfileSchema,
  canWrite: z.boolean(),
  incompleteCoverage: z.boolean(),
  incompleteCoverageReasons: z.array(z.string()),
  excludedTransfersCount: z.number().int().nonnegative(),
  excludedTransfersMinor: DecimalBigIntStringSchema,
  persons: z.array(PersonRetirementSummaryDtoSchema),
  contributions: z.array(ContributionDtoSchema),
  portfolios: z.array(RetirementPortfolioSummaryDtoSchema),
});
export type GetRetirementLimitsResponseDto = z.infer<
  typeof GetRetirementLimitsResponseSchema
>;

export const CreateContributionBodySchema = z
  .strictObject({
    kind: RetirementWrapperKindSchema,
    year: z.number().int().min(1999).max(2100).optional(),
    employmentProfile: EmploymentProfileSchema.default("employee"),
    party: ContributionPartySchema.default("self"),
    paidMinor: DecimalBigIntStringSchema,
    payrollMinor: DecimalBigIntStringSchema.nullable().optional(),
    currency: CurrencySchema.default("PLN"),
    occurredOn: DaySchema,
    portfolioId: UuidSchema.nullable().optional(),
    visibility: AccountVisibilitySchema.default("private"),
    source: z.string().trim().min(1).max(128).default("manual"),
    notes: z.string().trim().max(500).nullable().optional(),
    linkedTransactionId: UuidSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.notes && detectCardSecretInText(data.notes) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "Field 'notes' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    const paid = BigInt(data.paidMinor);
    if (paid <= 0n || paid > PG_BIGINT_MAX) {
      ctx.addIssue({
        code: "custom",
        path: ["paidMinor"],
        message: "paidMinor must be a positive 64-bit integer",
      });
    }
    if (data.payrollMinor !== undefined && data.payrollMinor !== null) {
      const payroll = BigInt(data.payrollMinor);
      if (payroll < 0n || payroll > PG_BIGINT_MAX) {
        ctx.addIssue({
          code: "custom",
          path: ["payrollMinor"],
          message: "payrollMinor must be a non-negative 64-bit integer",
        });
      }
    }
    if (data.year !== undefined) {
      const occurredYear = Number.parseInt(data.occurredOn.slice(0, 4), 10);
      if (occurredYear !== data.year) {
        ctx.addIssue({
          code: "custom",
          path: ["occurredOn"],
          message: "occurredOn calendar year must match year",
        });
      }
    }
  });
export type CreateContributionBodyDto = z.infer<
  typeof CreateContributionBodySchema
>;

export const ContributionIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type ContributionIdParamsDto = z.infer<
  typeof ContributionIdParamsSchema
>;

export const ContributionResponseSchema = z.strictObject({
  contribution: ContributionDtoSchema,
});
export type ContributionResponseDto = z.infer<
  typeof ContributionResponseSchema
>;

export const BondFamilySchema = z.enum([
  "OTS",
  "ROR",
  "DOR",
  "TOS",
  "COI",
  "EDO",
  "ROS",
  "ROD",
]);
export type BondFamilyDto = z.infer<typeof BondFamilySchema>;

export const BondEarlyRedemptionTermsDtoSchema = z.strictObject({
  allowed: z.boolean(),
  forfeitInterest: z.boolean(),
  feeMinorPerUnit: DecimalBigIntStringSchema,
  minHoldDays: z.number().int().min(0),
  cutoffDaysBeforeMaturity: z.number().int().min(0),
  settlementBusinessDays: z.number().int().min(0),
  capFeeAtAccrued: z.boolean(),
});
export type BondEarlyRedemptionTermsDto = z.infer<
  typeof BondEarlyRedemptionTermsDtoSchema
>;

export const BondIssueSeriesDtoSchema = z.strictObject({
  series: z.string(),
  family: BondFamilySchema,
  nominalMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  termMonths: z.number().int().min(1),
  periodMonths: z.number().int().min(1),
  firstPeriodRateBps: z.number().int().min(0),
  indexKind: z.string(),
  marginBps: z.number().int(),
  minRateBps: z.number().int(),
  payoutMode: z.string(),
  earlyRedemption: BondEarlyRedemptionTermsDtoSchema,
  saleStartOn: DaySchema,
  saleEndOn: DaySchema,
  sourceUrl: z.string(),
  letterRef: z.string(),
  version: z.string(),
});
export type BondIssueSeriesDto = z.infer<typeof BondIssueSeriesDtoSchema>;

export const BondListSeriesResponseSchema = z.strictObject({
  series: z.array(BondIssueSeriesDtoSchema),
});
export type BondListSeriesResponseDto = z.infer<
  typeof BondListSeriesResponseSchema
>;

export const BondPeriodValuationDtoSchema = z.strictObject({
  index: z.number().int().min(1),
  startOn: DaySchema,
  endOn: DaySchema,
  rateBps: z.number().int(),
  baseMinorPerUnit: DecimalBigIntStringSchema,
  accruedMinorPerUnit: DecimalBigIntStringSchema,
  payoutMinorPerUnit: DecimalBigIntStringSchema,
  capitalizedMinorPerUnit: DecimalBigIntStringSchema,
  accruedDays: z.number().int().min(0),
  periodDays: z.number().int().min(1),
  rateFixDay: DaySchema.nullable(),
  macroPeriod: z.string().nullable(),
  macroPublishedAt: DaySchema.nullable(),
  status: z.enum(["completed", "current", "upcoming"]),
});
export type BondPeriodValuationDto = z.infer<
  typeof BondPeriodValuationDtoSchema
>;

export const BondSourceProvenanceDtoSchema = z.strictObject({
  series: z.string(),
  letterRef: z.string(),
  sourceUrl: z.string(),
  version: z.string(),
  macroSources: z.array(z.string()),
});
export type BondSourceProvenanceDto = z.infer<
  typeof BondSourceProvenanceDtoSchema
>;

export const BondValuationDtoSchema = z.strictObject({
  series: z.string(),
  family: BondFamilySchema,
  units: z.number().int().min(1),
  principalMinor: DecimalBigIntStringSchema,
  accruedMinor: DecimalBigIntStringSchema,
  paidMinor: DecimalBigIntStringSchema,
  capitalizedMinor: DecimalBigIntStringSchema,
  feeMinor: DecimalBigIntStringSchema,
  redemptionMinor: DecimalBigIntStringSchema,
  netValueMinor: DecimalBigIntStringSchema,
  currentRateBps: z.number().int(),
  maturityOn: DaySchema,
  settlementOn: DaySchema.nullable(),
  periods: z.array(BondPeriodValuationDtoSchema),
  sources: BondSourceProvenanceDtoSchema,
});
export type BondValuationDto = z.infer<typeof BondValuationDtoSchema>;

export const BondPositionDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  portfolioId: UuidSchema.nullable(),
  series: z.string(),
  units: z.number().int().min(1),
  boughtOn: DaySchema,
  redeemedOn: DaySchema.nullable(),
  earlyRedeemed: z.boolean(),
  notes: z.string().nullable(),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type BondPositionDto = z.infer<typeof BondPositionDtoSchema>;

export const BondValuationErrorDtoSchema = z.strictObject({
  code: z.string(),
  message: z.string(),
});

export const BondPositionWithValuationDtoSchema = z.strictObject({
  position: BondPositionDtoSchema,
  valuation: BondValuationDtoSchema.nullable(),
  valuationError: BondValuationErrorDtoSchema.nullable(),
});
export type BondPositionWithValuationDto = z.infer<
  typeof BondPositionWithValuationDtoSchema
>;

export const BondListPositionsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
  redeemOn: DaySchema.optional(),
  includeArchived: z.coerce.boolean().optional(),
});
export type BondListPositionsQueryDto = z.infer<
  typeof BondListPositionsQuerySchema
>;

export const BondListPositionsResponseSchema = z.strictObject({
  asOf: DaySchema,
  positions: z.array(BondPositionWithValuationDtoSchema),
});
export type BondListPositionsResponseDto = z.infer<
  typeof BondListPositionsResponseSchema
>;

export const BondCreatePositionBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.default("private"),
    portfolioId: UuidSchema.nullable().optional(),
    series: z
      .string()
      .trim()
      .min(3)
      .max(32)
      .regex(/^[A-Za-z0-9_-]{3,32}$/),
    units: z.number().int().min(1).max(10_000_000),
    boughtOn: DaySchema,
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.notes && detectCardSecretInText(data.notes) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "Field 'notes' must not contain a full card number (PAN), CVV/CVC, or PIN",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type BondCreatePositionBodyDto = z.infer<
  typeof BondCreatePositionBodySchema
>;

export const BondCreatePositionResponseSchema = z.strictObject({
  position: BondPositionDtoSchema,
  valuation: BondValuationDtoSchema,
});
export type BondCreatePositionResponseDto = z.infer<
  typeof BondCreatePositionResponseSchema
>;

export const BondPositionIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type BondPositionIdParamsDto = z.infer<
  typeof BondPositionIdParamsSchema
>;

export const BondRedeemPositionBodySchema = z
  .strictObject({
    redeemOn: DaySchema.optional(),
    requestOn: DaySchema.optional(),
    earlyRedeemed: z.boolean().default(true),
  })
  .superRefine((data, ctx) => {
    if (!data.redeemOn && !data.requestOn) {
      ctx.addIssue({
        code: "custom",
        path: ["redeemOn"],
        message: "Either 'redeemOn' or 'requestOn' is required",
      });
    }
    if (data.redeemOn && data.requestOn) {
      ctx.addIssue({
        code: "custom",
        path: ["requestOn"],
        message: "Cannot specify both 'redeemOn' and 'requestOn'",
      });
    }
  });
export type BondRedeemPositionBodyDto = z.infer<
  typeof BondRedeemPositionBodySchema
>;

export const BondRedeemPositionResponseSchema = z.strictObject({
  position: BondPositionDtoSchema,
  valuation: BondValuationDtoSchema,
});
export type BondRedeemPositionResponseDto = z.infer<
  typeof BondRedeemPositionResponseSchema
>;

export const BondSimulateBodySchema = z
  .strictObject({
    series: z
      .string()
      .trim()
      .min(3)
      .max(32)
      .regex(/^[A-Za-z0-9_-]{3,32}$/),
    units: z.number().int().min(1).max(10_000_000).default(1),
    boughtOn: DaySchema,
    asOf: DaySchema.optional(),
    redeemOn: DaySchema.nullable().optional(),
    requestOn: DaySchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.redeemOn && data.requestOn) {
      ctx.addIssue({
        code: "custom",
        path: ["requestOn"],
        message: "Cannot specify both 'redeemOn' and 'requestOn'",
      });
    }
  });
export type BondSimulateBodyDto = z.infer<typeof BondSimulateBodySchema>;

export const BondSimulateResponseSchema = z.strictObject({
  valuation: BondValuationDtoSchema,
});
export type BondSimulateResponseDto = z.infer<
  typeof BondSimulateResponseSchema
>;

// =============================================================================
// M3-15 · PIT-38 Tax Working Paper Report & Export Contracts
// =============================================================================

export const GetPit38ReportQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  year: z.coerce.number().int().min(1999).max(2100).optional(),
  documentedDividendIds: z.string().max(16384).optional(),
  assignedSharedPortfolioIds: z.string().max(4096).optional(),
});
export type GetPit38ReportQueryDto = z.infer<typeof GetPit38ReportQuerySchema>;

export const ExportPit38WorkingPaperQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  year: z.coerce.number().int().min(1999).max(2100).optional(),
  documentedDividendIds: z.string().max(16384).optional(),
  assignedSharedPortfolioIds: z.string().max(4096).optional(),
  format: z.enum(["json", "csv"]).default("json"),
});
export type ExportPit38WorkingPaperQueryDto = z.infer<
  typeof ExportPit38WorkingPaperQuerySchema
>;

export const TaxSourceReferenceDtoSchema = z.strictObject({
  title: z.string(),
  url: z.string(),
});
export type TaxSourceReferenceDto = z.infer<typeof TaxSourceReferenceDtoSchema>;

export const Pit38MatchDtoSchema = z.strictObject({
  accountId: UuidSchema,
  accountName: z.string().nullable(),
  sellTradeId: UuidSchema,
  buyTradeId: UuidSchema,
  lotId: z.string(),
  instrumentId: UuidSchema,
  instrumentSymbol: z.string(),
  instrumentIsin: z.string().nullable(),
  kind: LotMatchKindSchema,
  matchedQty: QtyDtoSchema,
  fractionalQty: FractionalQtyDtoSchema.nullable(),
  acquiredDay: DaySchema,
  sellDay: DaySchema,
  proceedsPlnMinor: DecimalBigIntStringSchema.nullable(),
  costBasisPlnMinor: DecimalBigIntStringSchema.nullable(),
  sellFeePlnMinor: DecimalBigIntStringSchema.nullable(),
  totalCostPlnMinor: DecimalBigIntStringSchema.nullable(),
  gainPlnMinor: DecimalBigIntStringSchema.nullable(),
  fxPending: z.boolean(),
  sellFxTableNumber: z.string().nullable(),
  sellFxEffectiveDay: DaySchema.nullable(),
  sellFxRate: PositiveRatioDtoSchema.nullable(),
  buyFxTableNumber: z.string().nullable(),
  buyFxEffectiveDay: DaySchema.nullable(),
  buyFxRate: PositiveRatioDtoSchema.nullable(),
});
export type Pit38MatchDto = z.infer<typeof Pit38MatchDtoSchema>;

export const Pit38ForeignDividendDtoSchema = z.strictObject({
  dividendId: UuidSchema,
  accountId: UuidSchema,
  accountName: z.string().nullable(),
  instrumentId: UuidSchema.nullable(),
  instrumentSymbol: z.string().nullable(),
  country: z.string(),
  payDay: DaySchema,
  grossPlnMinor: DecimalBigIntStringSchema.nullable(),
  withheldPlnMinor: DecimalBigIntStringSchema.nullable(),
  domesticTaxPlnMinor: DecimalBigIntStringSchema.nullable(),
  treatyDocumented: z.boolean(),
  treatyCapBps: z.number().int().min(0).max(10000).nullable(),
  treatyLimitPlnMinor: DecimalBigIntStringSchema.nullable(),
  creditedTaxPlnMinor: DecimalBigIntStringSchema.nullable(),
  taxDuePlnMinor: DecimalBigIntStringSchema.nullable(),
  fxPending: z.boolean(),
});
export type Pit38ForeignDividendDto = z.infer<
  typeof Pit38ForeignDividendDtoSchema
>;

export const Pit38ForeignSummaryDtoSchema = z.strictObject({
  complete: z.boolean(),
  items: z.array(Pit38ForeignDividendDtoSchema),
  grossPlnMinor: DecimalBigIntStringSchema.nullable(),
  withheldPlnMinor: DecimalBigIntStringSchema.nullable(),
  domesticTaxPlnMinor: DecimalBigIntStringSchema.nullable(),
  creditedTaxPlnMinor: DecimalBigIntStringSchema.nullable(),
  taxDuePlnMinor: DecimalBigIntStringSchema.nullable(),
});
export type Pit38ForeignSummaryDto = z.infer<
  typeof Pit38ForeignSummaryDtoSchema
>;

export const Pit38ExclusionDtoSchema = z.strictObject({
  accountId: UuidSchema.nullable(),
  itemId: UuidSchema.nullable(),
  name: z.string().nullable(),
  ownerUserId: UuidSchema.nullable(),
  visibility: AccountVisibilitySchema.nullable(),
  taxWrapper: PortfolioTaxWrapperSchema.nullable(),
  assetClass: z.string().nullable(),
  reason: z.string(),
  isolatedProceedsPlnMinor: DecimalBigIntStringSchema.nullable(),
  isolatedGainPlnMinor: DecimalBigIntStringSchema.nullable(),
  isolatedDividendsCount: z.number().int().nonnegative(),
  isolatedForeignWithheldPlnMinor: DecimalBigIntStringSchema.nullable(),
  note: z.string(),
});
export type Pit38ExclusionDto = z.infer<typeof Pit38ExclusionDtoSchema>;

export const Pit38WarningDtoSchema = z.strictObject({
  code: z.string(),
  message: z.string(),
  itemIds: z.array(z.string()),
});
export type Pit38WarningDto = z.infer<typeof Pit38WarningDtoSchema>;

export const Pit38ReportDtoSchema = z.strictObject({
  year: z.number().int().min(1999).max(2100),
  ownerId: UuidSchema,
  view: ViewSchema,
  country: z.string(),
  currency: CurrencySchema,
  complete: z.boolean(),
  draftOnly: z.literal(true),
  filingSupported: z.literal(false),
  regulationsVersion: z.string(),
  sources: z.array(TaxSourceReferenceDtoSchema),
  proceedsMinor: DecimalBigIntStringSchema.nullable(),
  costsMinor: DecimalBigIntStringSchema.nullable(),
  costBasisMinor: DecimalBigIntStringSchema.nullable(),
  sellFeesMinor: DecimalBigIntStringSchema.nullable(),
  gainMinor: DecimalBigIntStringSchema.nullable(),
  taxableBaseMinor: DecimalBigIntStringSchema.nullable(),
  estimateMinor: DecimalBigIntStringSchema.nullable(),
  totalEstimateMinor: DecimalBigIntStringSchema.nullable(),
  matches: z.array(Pit38MatchDtoSchema),
  foreign: Pit38ForeignSummaryDtoSchema,
  exclusions: z.array(Pit38ExclusionDtoSchema),
  warnings: z.array(Pit38WarningDtoSchema),
  missingFxItemIds: z.array(z.string()),
});
export type Pit38ReportDto = z.infer<typeof Pit38ReportDtoSchema>;

export const Pit38ReportResponseSchema = z.strictObject({
  report: Pit38ReportDtoSchema,
});
export type Pit38ReportResponseDto = z.infer<typeof Pit38ReportResponseSchema>;

export const Pit38WorkingPaperMatchDtoSchema = z.strictObject({
  accountId: UuidSchema,
  accountName: z.string().nullable(),
  sellTradeId: UuidSchema,
  buyTradeId: UuidSchema,
  lotId: z.string(),
  instrumentSymbol: z.string(),
  instrumentIsin: z.string().nullable(),
  kind: LotMatchKindSchema,
  acquiredDay: DaySchema,
  sellDay: DaySchema,
  qtyAtoms: DecimalBigIntStringSchema,
  qtyScale: z.number().int().min(0).max(18),
  proceedsPlnMinor: DecimalBigIntStringSchema.nullable(),
  costBasisPlnMinor: DecimalBigIntStringSchema.nullable(),
  sellFeePlnMinor: DecimalBigIntStringSchema.nullable(),
  totalCostPlnMinor: DecimalBigIntStringSchema.nullable(),
  gainPlnMinor: DecimalBigIntStringSchema.nullable(),
  fxPending: z.boolean(),
  sellFxTableNumber: z.string().nullable(),
  sellFxEffectiveDay: DaySchema.nullable(),
  buyFxTableNumber: z.string().nullable(),
  buyFxEffectiveDay: DaySchema.nullable(),
});

export const Pit38WorkingPaperForeignItemDtoSchema = z.strictObject({
  dividendId: UuidSchema,
  accountId: UuidSchema,
  instrumentSymbol: z.string().nullable(),
  country: z.string(),
  payDay: DaySchema,
  grossPlnMinor: DecimalBigIntStringSchema.nullable(),
  withheldPlnMinor: DecimalBigIntStringSchema.nullable(),
  domesticTaxPlnMinor: DecimalBigIntStringSchema.nullable(),
  treatyDocumented: z.boolean(),
  treatyCapBps: z.number().int().min(0).max(10000).nullable(),
  treatyLimitPlnMinor: DecimalBigIntStringSchema.nullable(),
  creditedTaxPlnMinor: DecimalBigIntStringSchema.nullable(),
  taxDuePlnMinor: DecimalBigIntStringSchema.nullable(),
  fxPending: z.boolean(),
});

export const Pit38WorkingPaperExclusionDtoSchema = z.strictObject({
  accountId: UuidSchema.nullable(),
  itemId: UuidSchema.nullable(),
  name: z.string().nullable(),
  reason: z.string(),
  taxWrapper: z.string().nullable(),
  assetClass: z.string().nullable(),
  isolatedProceedsPlnMinor: DecimalBigIntStringSchema.nullable(),
  isolatedGainPlnMinor: DecimalBigIntStringSchema.nullable(),
  isolatedDividendsCount: z.number().int().nonnegative(),
  isolatedForeignWithheldPlnMinor: DecimalBigIntStringSchema.nullable(),
  note: z.string(),
});

export const Pit38WorkingPaperJsonDtoSchema = z.strictObject({
  status: z.literal("DRAFT_WORKING_PAPER_NOT_FOR_FILING"),
  draftOnly: z.literal(true),
  filingSupported: z.literal(false),
  year: z.number().int().min(1999).max(2100),
  ownerId: UuidSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  regulationsVersion: z.string(),
  sources: z.array(TaxSourceReferenceDtoSchema),
  sectionC: z.strictObject({
    description: z.string(),
    proceedsMinor: DecimalBigIntStringSchema.nullable(),
    costsMinor: DecimalBigIntStringSchema.nullable(),
    costBasisMinor: DecimalBigIntStringSchema.nullable(),
    sellFeesMinor: DecimalBigIntStringSchema.nullable(),
    gainMinor: DecimalBigIntStringSchema.nullable(),
    taxableBaseMinor: DecimalBigIntStringSchema.nullable(),
    estimatedTaxMinor: DecimalBigIntStringSchema.nullable(),
    matches: z.array(Pit38WorkingPaperMatchDtoSchema),
  }),
  sectionG: z.strictObject({
    description: z.string(),
    complete: z.boolean(),
    grossPlnMinor: DecimalBigIntStringSchema.nullable(),
    withheldPlnMinor: DecimalBigIntStringSchema.nullable(),
    domesticTaxPlnMinor: DecimalBigIntStringSchema.nullable(),
    creditedTaxPlnMinor: DecimalBigIntStringSchema.nullable(),
    taxDuePlnMinor: DecimalBigIntStringSchema.nullable(),
    items: z.array(Pit38WorkingPaperForeignItemDtoSchema),
  }),
  totalEstimatedTaxMinor: DecimalBigIntStringSchema.nullable(),
  exclusions: z.array(Pit38WorkingPaperExclusionDtoSchema),
  warnings: z.array(Pit38WarningDtoSchema),
  missingFxItemIds: z.array(z.string()),
});

export const Pit38WorkingPaperExportResponseSchema = z.strictObject({
  format: z.enum(["json", "csv"]),
  filename: z.string(),
  mimeType: z.enum(["application/json", "text/csv"]),
  generatedAt: InstantSchema,
  workingPaper: Pit38WorkingPaperJsonDtoSchema,
  csv: z.string(),
});
export type Pit38WorkingPaperExportResponseDto = z.infer<
  typeof Pit38WorkingPaperExportResponseSchema
>;

export const DataHealthReportKeySchema = z.enum(DATA_HEALTH_REPORT_KEYS);
export type DataHealthReportKeyDto = z.infer<typeof DataHealthReportKeySchema>;

export const DataHealthIssueCodeSchema = z.enum(DATA_HEALTH_ISSUE_CODES);
export type DataHealthIssueCodeDto = z.infer<typeof DataHealthIssueCodeSchema>;

export const DataHealthIssueCategorySchema = z.enum(
  DATA_HEALTH_ISSUE_CATEGORIES,
);
export type DataHealthIssueCategoryDto = z.infer<
  typeof DataHealthIssueCategorySchema
>;

export const DataHealthSeveritySchema = z.enum(["info", "warning", "error"]);
export type DataHealthSeverityDto = z.infer<typeof DataHealthSeveritySchema>;

export const StatementCoverageStatusSchema = z.enum([
  "complete",
  "gapped",
  "unknown",
]);
export type StatementCoverageStatusDto = z.infer<
  typeof StatementCoverageStatusSchema
>;

export const PeriodDtoSchema = z.strictObject({
  from: DaySchema,
  to: DaySchema,
});
export type PeriodDto = z.infer<typeof PeriodDtoSchema>;

export const CalculationReportSourceDtoSchema = z.strictObject({
  id: z.string().min(1).max(128),
  day: DaySchema,
  version: z.string().min(1).max(64),
});
export type CalculationReportSourceDto = z.infer<
  typeof CalculationReportSourceDtoSchema
>;

export const HealthIssueDtoSchema = z.strictObject({
  code: DataHealthIssueCodeSchema,
  category: DataHealthIssueCategorySchema,
  severity: DataHealthSeveritySchema,
  resourceId: UuidSchema,
  period: PeriodDtoSchema,
  reports: z.array(DataHealthReportKeySchema),
  fixPath: z.string().min(1).max(512),
  sourceModule: ModuleKeySchema.nullable(),
  params: z.record(
    z.string(),
    z.union([z.string().max(128), z.number(), z.boolean(), z.null()]),
  ),
});
export type HealthIssueDto = z.infer<typeof HealthIssueDtoSchema>;

export const AccountCoverageSummaryDtoSchema = z.strictObject({
  accountId: UuidSchema,
  status: StatementCoverageStatusSchema,
  openingState: OpeningStateSchema,
  coveredRanges: z.array(PeriodDtoSchema),
  gaps: z.array(PeriodDtoSchema),
  completeSince: DaySchema.nullable(),
  coveredThrough: DaySchema.nullable(),
});
export type AccountCoverageSummaryDto = z.infer<
  typeof AccountCoverageSummaryDtoSchema
>;

export const GetDataHealthQuerySchema = z
  .strictObject({
    view: ViewSchema.optional(),
    from: DaySchema.optional(),
    to: DaySchema.optional(),
    accountId: UuidSchema.optional(),
    report: DataHealthReportKeySchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.from !== undefined && val.to !== undefined && val.from >= val.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Half-open period requires from < to",
      });
    }
  });
export type GetDataHealthQueryDto = z.infer<typeof GetDataHealthQuerySchema>;

export const DataHealthResponseSchema = z.strictObject({
  view: ViewSchema,
  value: z.array(HealthIssueDtoSchema),
  period: PeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string().min(1).max(128)),
  sources: z.array(CalculationReportSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string().min(1).max(256)),
  coverageStatus: StatementCoverageStatusSchema,
  completeSince: DaySchema.nullable(),
  statementCompleteSince: DaySchema.nullable(),
  affectedReports: z.array(DataHealthReportKeySchema),
  accountCoverage: z.array(AccountCoverageSummaryDtoSchema),
});
export type DataHealthResponseDto = z.infer<typeof DataHealthResponseSchema>;

export const DataHealthSummaryQuerySchema = z
  .strictObject({
    view: ViewSchema.optional(),
    from: DaySchema.optional(),
    to: DaySchema.optional(),
    accountId: UuidSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.from !== undefined && val.to !== undefined && val.from >= val.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Half-open period requires from < to",
      });
    }
  });
export type DataHealthSummaryQueryDto = z.infer<
  typeof DataHealthSummaryQuerySchema
>;

export const DataHealthSummaryResponseSchema = z.strictObject({
  view: ViewSchema,
  period: PeriodDtoSchema,
  totalIssues: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  infoCount: z.number().int().nonnegative(),
  topIssueCodes: z.array(DataHealthIssueCodeSchema),
  coverageStatus: StatementCoverageStatusSchema,
});
export type DataHealthSummaryResponseDto = z.infer<
  typeof DataHealthSummaryResponseSchema
>;

export const DashboardSummaryQuerySchema = z
  .strictObject({
    view: ViewSchema.optional(),
    from: DaySchema,
    to: DaySchema,
    year: z
      .string()
      .regex(/^\d{4}$/, "Year must be YYYY")
      .optional(),
    balanceAsOf: DaySchema.optional(),
    baseCurrency: CurrencySchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.from >= val.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Half-open period requires from < to",
      });
    }
  });
export type DashboardSummaryQueryDto = z.infer<
  typeof DashboardSummaryQuerySchema
>;

export const DashboardSparklinePointDtoSchema = z.strictObject({
  day: DaySchema,
  totalMinor: DecimalBigIntStringSchema,
});

export const DashboardNetWorthSummaryDtoSchema = z.strictObject({
  latestDay: DaySchema.nullable(),
  latestMinor: DecimalBigIntStringSchema.nullable(),
  assetsMinor: DecimalBigIntStringSchema.nullable(),
  liabilitiesMinor: DecimalBigIntStringSchema.nullable(),
  cashMinor: DecimalBigIntStringSchema.nullable(),
  investmentsMinor: DecimalBigIntStringSchema.nullable(),
  missingCount: z.number().int().nonnegative(),
  sparkline: z.array(DashboardSparklinePointDtoSchema),
  performance: NetWorthPerformanceResponseSchema.nullable(),
});
export type DashboardNetWorthSummaryDto = z.infer<
  typeof DashboardNetWorthSummaryDtoSchema
>;

export const DashboardUpcomingItemDtoSchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: z.enum(["subscription", "contract"]),
  title: z.string().min(1).max(240),
  dueOn: DaySchema,
  amountMinor: DecimalBigIntStringSchema.nullable(),
  currency: CurrencySchema.nullable(),
});
export type DashboardUpcomingItemDto = z.infer<
  typeof DashboardUpcomingItemDtoSchema
>;

export const DashboardBudgetTileDtoSchema = z.strictObject({
  budgetId: UuidSchema,
  name: z.string().min(1).max(160),
  limitMinor: DecimalBigIntStringSchema,
  spentMinor: DecimalBigIntStringSchema,
  percentUsed: z.number().int().nonnegative(),
  exceeded: z.boolean(),
  currency: CurrencySchema,
});
export type DashboardBudgetTileDto = z.infer<
  typeof DashboardBudgetTileDtoSchema
>;

export const DashboardGoalTileDtoSchema = z.strictObject({
  goalId: UuidSchema,
  name: z.string().min(1).max(160),
  targetMinor: DecimalBigIntStringSchema,
  savedMinor: DecimalBigIntStringSchema,
  percentComplete: z.number().int().nonnegative(),
  currency: CurrencySchema,
});
export type DashboardGoalTileDto = z.infer<typeof DashboardGoalTileDtoSchema>;

export const DashboardSummaryResponseSchema = z.strictObject({
  view: ViewSchema,
  baseCurrency: CurrencySchema,
  report: CashflowReportDtoSchema,
  trend: TrendReportDtoSchema,
  netWorth: DashboardNetWorthSummaryDtoSchema.nullable(),
  upcoming7d: z.array(DashboardUpcomingItemDtoSchema),
  topBudgets: z.array(DashboardBudgetTileDtoSchema),
  topGoals: z.array(DashboardGoalTileDtoSchema),
  attention: z.strictObject({
    dataHealthCount: z.number().int().nonnegative(),
    pendingInboxCount: z.number().int().nonnegative(),
    expiringContractsCount: z.number().int().nonnegative(),
  }),
  partialErrors: z.array(z.string().min(1).max(128)),
});
export type DashboardSummaryResponseDto = z.infer<
  typeof DashboardSummaryResponseSchema
>;

export class ResponseValidationError extends DomainError {
  constructor(
    message = "Response payload failed output schema validation",
    options: { details?: unknown; cause?: unknown } = {},
  ) {
    super(message, {
      statusCode: 500,
      code: "RESPONSE_VALIDATION_ERROR",
      details: options.details,
      cause: options.cause,
    });
  }
}

export const OkiAccountIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type OkiAccountIdParamsDto = z.infer<typeof OkiAccountIdParamsSchema>;

export const OkiWorkspaceMemberOptionDtoSchema = z.strictObject({
  userId: UuidSchema,
  role: RoleSchema,
  isSelf: z.boolean(),
});
export type OkiWorkspaceMemberOptionDto = z.infer<
  typeof OkiWorkspaceMemberOptionDtoSchema
>;

export const OkiClassificationTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("instrument"),
    instrumentId: UuidSchema,
  }),
  z.strictObject({
    kind: z.literal("bond_position"),
    bondPositionId: UuidSchema,
  }),
  z.strictObject({
    kind: z.literal("cash"),
    cashKind: OkiCashKindSchema,
  }),
]);
export type OkiClassificationTargetDto = z.infer<
  typeof OkiClassificationTargetSchema
>;

export const OkiClassificationValuationSpecDtoSchema = z.discriminatedUnion(
  "basis",
  [
    z.strictObject({
      basis: z.literal("issue_price"),
      issuePriceMinor: DecimalBigIntStringSchema,
      issueOn: DaySchema,
    }),
    z.strictObject({
      basis: z.literal("linear_discount"),
      issuePriceMinor: DecimalBigIntStringSchema,
      nominalMinor: DecimalBigIntStringSchema,
      issueOn: DaySchema,
      maturityOn: DaySchema,
    }),
  ],
);
export type OkiClassificationValuationSpecDto = z.infer<
  typeof OkiClassificationValuationSpecDtoSchema
>;

export const OkiInstrumentValuationSpecInputSchema = z.discriminatedUnion(
  "basis",
  [
    z.strictObject({
      basis: z.literal("issue_price"),
      issuePriceMinor: PositiveMinorAmountInputSchema,
      issueOn: DaySchema,
    }),
    z.strictObject({
      basis: z.literal("linear_discount"),
      issuePriceMinor: PositiveMinorAmountInputSchema,
      nominalMinor: PositiveMinorAmountInputSchema,
      issueOn: DaySchema,
      maturityOn: DaySchema,
    }),
  ],
);
export type OkiInstrumentValuationSpecInputDto = z.infer<
  typeof OkiInstrumentValuationSpecInputSchema
>;

export const OkiClassificationDtoSchema = z.strictObject({
  id: UuidSchema,
  okiAccountId: UuidSchema,
  instrumentId: UuidSchema.nullable(),
  instrumentSymbol: z.string().nullable(),
  bondPositionId: UuidSchema.nullable(),
  bondSeries: z.string().nullable(),
  cashKind: OkiCashKindSchema.nullable(),
  validFrom: DaySchema,
  validTo: DaySchema.nullable(),
  okiGroup: OkiGroupSchema,
  article: z.string().nullable(),
  source: z.string(),
  confirmed: z.boolean(),
  valuationSpec: OkiClassificationValuationSpecDtoSchema.nullable(),
  notes: z.string().nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type OkiClassificationDto = z.infer<typeof OkiClassificationDtoSchema>;

export const OkiEffectiveTargetClassificationDtoSchema = z.strictObject({
  targetKey: z.string().min(1),
  targetKind: z.enum(["instrument", "bond_position", "cash"]),
  instrumentId: UuidSchema.nullable(),
  instrumentSymbol: z.string().nullable(),
  instrumentKind: InstrumentKindSchema.nullable(),
  bondPositionId: UuidSchema.nullable(),
  bondSeries: z.string().nullable(),
  cashKind: OkiCashKindSchema.nullable(),
  effectiveGroup: OkiGroupSchema,
  conflict: z.boolean(),
  evidenceCount: z.number().int().nonnegative(),
});
export type OkiEffectiveTargetClassificationDto = z.infer<
  typeof OkiEffectiveTargetClassificationDtoSchema
>;

export const OkiAccountDetailDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  portfolioId: UuidSchema,
  portfolioName: z.string().min(1).max(120),
  portfolioCurrency: CurrencySchema,
  portfolioArchivedAt: InstantSchema.nullable(),
  taxpayerId: UuidSchema,
  taxpayerConfirmed: z.boolean(),
  institutionName: z.string().min(1).max(160),
  accountForm: OkiAccountFormSchema,
  openedOn: DaySchema,
  closedOn: DaySchema.nullable(),
  fundException: z.boolean(),
  fundExceptionBasis: z.string().min(1).max(200).nullable(),
  fundExceptionSource: z.string().min(1).max(200).nullable(),
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  classifications: z.array(OkiClassificationDtoSchema),
  effectiveTargets: z.array(OkiEffectiveTargetClassificationDtoSchema),
});
export type OkiAccountDetailDto = z.infer<typeof OkiAccountDetailDtoSchema>;

export const ListOkiAccountsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
});
export type ListOkiAccountsQueryDto = z.infer<typeof ListOkiAccountsQuerySchema>;

export const ListOkiAccountsResponseSchema = z.strictObject({
  view: ViewSchema,
  asOf: DaySchema,
  country: z.string(),
  canWrite: z.boolean(),
  workspaceMembers: z.array(OkiWorkspaceMemberOptionDtoSchema),
  accounts: z.array(OkiAccountDetailDtoSchema),
});
export type ListOkiAccountsResponseDto = z.infer<
  typeof ListOkiAccountsResponseSchema
>;

export const GetOkiAccountQuerySchema = z.strictObject({
  asOf: DaySchema.optional(),
});
export type GetOkiAccountQueryDto = z.infer<typeof GetOkiAccountQuerySchema>;

export const GetOkiAccountResponseSchema = z.strictObject({
  account: OkiAccountDetailDtoSchema,
  asOf: DaySchema,
  canWrite: z.boolean(),
});
export type GetOkiAccountResponseDto = z.infer<
  typeof GetOkiAccountResponseSchema
>;

export const UpdateOkiAccountBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    institutionName: z.string().trim().min(1).max(160).optional(),
    accountForm: OkiAccountFormSchema.optional(),
    closedOn: DaySchema.nullable().optional(),
    fundException: z.boolean().optional(),
    fundExceptionBasis: z.string().trim().min(1).max(200).nullable().optional(),
    fundExceptionSource: z.string().trim().min(1).max(200).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const hasUpdate =
      data.institutionName !== undefined ||
      data.accountForm !== undefined ||
      data.closedOn !== undefined ||
      data.fundException !== undefined ||
      data.fundExceptionBasis !== undefined ||
      data.fundExceptionSource !== undefined ||
      data.notes !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: "custom",
        message: "At least one OKI account field must be provided",
      });
    }
    if (
      typeof data.institutionName === "string" &&
      detectCardSecretInText(data.institutionName) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["institutionName"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.fundExceptionBasis === "string" &&
      detectCardSecretInText(data.fundExceptionBasis) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["fundExceptionBasis"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.fundExceptionSource === "string" &&
      detectCardSecretInText(data.fundExceptionSource) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["fundExceptionSource"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type UpdateOkiAccountBodyDto = z.infer<typeof UpdateOkiAccountBodySchema>;

export const UpdateOkiAccountResponseSchema = z.strictObject({
  account: OkiAccountSummaryDtoSchema,
});
export type UpdateOkiAccountResponseDto = z.infer<
  typeof UpdateOkiAccountResponseSchema
>;

export const PutOkiClassificationBodySchema = z
  .strictObject({
    classificationId: UuidSchema.optional(),
    revision: PositiveRevisionInputSchema.optional(),
    target: OkiClassificationTargetSchema,
    group: OkiGroupSchema,
    article: z.string().trim().max(160).nullable().optional(),
    source: z
      .string()
      .trim()
      .min(1, "Classification evidence source is required")
      .max(200),
    validFrom: DaySchema,
    validTo: DaySchema.nullable().optional(),
    confirmed: z.boolean().optional().default(false),
    replaceExisting: z.boolean().optional().default(false),
    asOf: DaySchema.optional(),
    valuationSpec: OkiInstrumentValuationSpecInputSchema.nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.validTo && data.validTo < data.validFrom) {
      ctx.addIssue({
        code: "custom",
        path: ["validTo"],
        message: "validTo cannot precede validFrom",
      });
    }
    if (data.valuationSpec !== undefined && data.valuationSpec !== null) {
      if (data.target.kind !== "instrument") {
        ctx.addIssue({
          code: "custom",
          path: ["valuationSpec"],
          message:
            "valuationSpec is only allowed for instrument OKI classifications",
        });
      }
      if (
        data.valuationSpec.basis === "linear_discount" &&
        data.valuationSpec.maturityOn <= data.valuationSpec.issueOn
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["valuationSpec", "maturityOn"],
          message: "maturityOn must strictly follow issueOn",
        });
      }
    }
    if (
      typeof data.article === "string" &&
      detectCardSecretInText(data.article) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["article"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (detectCardSecretInText(data.source) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type PutOkiClassificationBodyDto = z.infer<
  typeof PutOkiClassificationBodySchema
>;

export const PutOkiClassificationResponseSchema = z.strictObject({
  classification: OkiClassificationDtoSchema,
  effectiveGroup: OkiGroupSchema,
  conflict: z.boolean(),
  evidenceCount: z.number().int().nonnegative(),
  asOf: DaySchema,
});
export type PutOkiClassificationResponseDto = z.infer<
  typeof PutOkiClassificationResponseSchema
>;

export const OkiCashEventKindSchema = z.enum(OKI_CASH_EVENT_KINDS);
export type OkiCashEventKindDto = z.infer<typeof OkiCashEventKindSchema>;

export const OkiValuationBasisSchema = z.enum(OKI_VALUATION_BASES);
export type OkiValuationBasisDto = z.infer<typeof OkiValuationBasisSchema>;

export const OkiCashEventDtoSchema = z.strictObject({
  id: UuidSchema,
  okiAccountId: UuidSchema,
  portfolioId: UuidSchema,
  transactionId: UuidSchema.nullable(),
  eventKind: OkiCashEventKindSchema,
  eventDay: DaySchema,
  lastValuationDay: DaySchema.nullable(),
  settledOn: DaySchema.nullable(),
  cashKind: OkiCashKindSchema,
  currency: CurrencySchema,
  amountMinor: DecimalBigIntStringSchema,
  plnMinor: DecimalBigIntStringSchema.nullable(),
  fxRateDay: DaySchema.nullable(),
  confirmed: z.boolean(),
  source: z.string().min(1).max(200),
  externalRef: z.string().min(1).max(200).nullable(),
  notes: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type OkiCashEventDto = z.infer<typeof OkiCashEventDtoSchema>;

export const CreateOkiCashEventBodySchema = z
  .strictObject({
    eventKind: OkiCashEventKindSchema,
    eventDay: DaySchema,
    lastValuationDay: DaySchema.nullable().optional(),
    settledOn: DaySchema.nullable().optional(),
    cashKind: OkiCashKindSchema.optional(),
    currency: AccountCurrencyInputSchema,
    amountMinor: PositiveMinorAmountInputSchema,
    transactionId: UuidSchema.nullable().optional(),
    confirmed: z.literal(true).optional().default(true),
    source: z
      .string()
      .trim()
      .min(1, "Event source is required")
      .max(200),
    externalRef: z.string().trim().min(1).max(200).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    const isTransfer =
      data.eventKind === "transfer_in" || data.eventKind === "transfer_out";
    if (
      data.lastValuationDay !== undefined &&
      data.lastValuationDay !== null &&
      !isTransfer
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["lastValuationDay"],
        message:
          "lastValuationDay is only allowed for transfer_in or transfer_out events",
      });
    }
    if (isTransfer && !data.lastValuationDay) {
      ctx.addIssue({
        code: "custom",
        path: ["lastValuationDay"],
        message:
          "lastValuationDay is required for transfer_in and transfer_out events",
      });
    }
    if (data.cashKind !== undefined) {
      const normalizedCcy = data.currency.trim().toUpperCase();
      if (
        data.eventKind === "receivable" &&
        data.cashKind !== "settlement_receivable"
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["cashKind"],
          message:
            "receivable events must use cashKind 'settlement_receivable'",
        });
      }
      if (
        data.eventKind !== "receivable" &&
        data.cashKind === "settlement_receivable"
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["cashKind"],
          message:
            "cashKind 'settlement_receivable' is only allowed for receivable events",
        });
      }
      if (
        normalizedCcy === "PLN" &&
        (data.cashKind === "foreign_cash" ||
          data.cashKind === "foreign_deposit")
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["cashKind"],
          message:
            "PLN events cannot use foreign_cash or foreign_deposit cashKind",
        });
      }
      if (
        normalizedCcy !== "PLN" &&
        (data.cashKind === "pln_cash" || data.cashKind === "pln_deposit")
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["cashKind"],
          message:
            "Foreign-currency events cannot use pln_cash or pln_deposit cashKind",
        });
      }
    }
    if (
      data.settledOn !== undefined &&
      data.settledOn !== null &&
      data.settledOn < data.eventDay
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["settledOn"],
        message: "settledOn cannot precede eventDay",
      });
    }
    if (detectCardSecretInText(data.source) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.externalRef === "string" &&
      detectCardSecretInText(data.externalRef) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["externalRef"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.notes === "string" &&
      data.notes.length > 0 &&
      detectCardSecretInText(data.notes) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["notes"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreateOkiCashEventBodyDto = z.infer<
  typeof CreateOkiCashEventBodySchema
>;

export const CreateOkiCashEventResponseSchema = z.strictObject({
  event: OkiCashEventDtoSchema,
});
export type CreateOkiCashEventResponseDto = z.infer<
  typeof CreateOkiCashEventResponseSchema
>;

export const GetOkiSettlementTransactionsQuerySchema = z.strictObject({
  from: DaySchema.optional(),
  to: DaySchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type GetOkiSettlementTransactionsQueryDto = z.infer<
  typeof GetOkiSettlementTransactionsQuerySchema
>;

export const OkiSettlementTransactionCandidateDtoSchema = z.strictObject({
  id: UuidSchema,
  accountId: UuidSchema,
  bookedOn: DaySchema,
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  payee: z.string(),
  title: z.string(),
});
export type OkiSettlementTransactionCandidateDto = z.infer<
  typeof OkiSettlementTransactionCandidateDtoSchema
>;

export const GetOkiSettlementTransactionsResponseSchema = z.strictObject({
  okiAccountId: UuidSchema,
  portfolioId: UuidSchema,
  settlementAccountId: UuidSchema.nullable(),
  settlementAccountName: z.string().nullable(),
  settlementAccountCurrency: CurrencySchema.nullable(),
  transactions: z.array(OkiSettlementTransactionCandidateDtoSchema),
});
export type GetOkiSettlementTransactionsResponseDto = z.infer<
  typeof GetOkiSettlementTransactionsResponseSchema
>;

export const OkiDayDtoSchema = z.strictObject({
  portfolioId: UuidSchema,
  day: DaySchema,
  group: OkiGroupSchema,
  minor: DecimalBigIntStringSchema.nullable(),
  sourceDay: DaySchema.nullable(),
  missing: z.array(z.string().min(1).max(256)),
});
export type OkiDayDto = z.infer<typeof OkiDayDtoSchema>;

export const OkiDayComponentDtoSchema = z.strictObject({
  okiAccountId: UuidSchema,
  portfolioId: UuidSchema,
  day: DaySchema,
  componentKey: z.string().min(1).max(160),
  instrumentId: UuidSchema.nullable(),
  bondPositionId: UuidSchema.nullable(),
  accountId: UuidSchema.nullable(),
  cashEventId: UuidSchema.nullable(),
  quantityAtoms: DecimalBigIntStringSchema.nullable(),
  quantityScale: z.number().int().min(0).max(18).nullable(),
  minor: DecimalBigIntStringSchema.nullable(),
  valuationBasis: OkiValuationBasisSchema,
  sourceDay: DaySchema.nullable(),
  group: OkiGroupSchema,
  fxRateDay: DaySchema.nullable(),
  missing: z.array(z.string().min(1).max(256)),
});
export type OkiDayComponentDto = z.infer<typeof OkiDayComponentDtoSchema>;

export const GetOkiDaysQuerySchema = z.strictObject({
  year: z.coerce.number().int().min(1999).max(2100).optional(),
  includeComponents: z.enum(["true", "false"]).optional(),
});
export type GetOkiDaysQueryDto = z.infer<typeof GetOkiDaysQuerySchema>;

export const GetOkiDaysResponseSchema = z.strictObject({
  okiAccountId: UuidSchema,
  portfolioId: UuidSchema,
  year: z.number().int().min(1999).max(2100),
  runId: UuidSchema.nullable(),
  generation: z.number().int().positive().nullable(),
  complete: z.boolean(),
  valuedCount: z.number().int().nonnegative(),
  carriedCount: z.number().int().nonnegative(),
  outageCount: z.number().int().nonnegative(),
  days: z.array(OkiDayDtoSchema),
  components: z.array(OkiDayComponentDtoSchema),
  events: z.array(OkiCashEventDtoSchema),
});
export type GetOkiDaysResponseDto = z.infer<typeof GetOkiDaysResponseSchema>;

export const OkiStatementKindSchema = z.enum(OKI_STATEMENT_KINDS);
export type OkiStatementKindDto = z.infer<typeof OkiStatementKindSchema>;

export const OkiYearParamsSchema = z.strictObject({
  year: z.coerce.number().int().min(2000).max(2100),
});
export type OkiYearParamsDto = z.infer<typeof OkiYearParamsSchema>;

export const OkiStatementIdParamsSchema = z.strictObject({
  year: z.coerce.number().int().min(2000).max(2100),
  id: UuidSchema,
});
export type OkiStatementIdParamsDto = z.infer<typeof OkiStatementIdParamsSchema>;

export const GetOkiYearSummaryQuerySchema = z.strictObject({
  asOf: DaySchema.optional(),
});
export type GetOkiYearSummaryQueryDto = z.infer<
  typeof GetOkiYearSummaryQuerySchema
>;

export const OkiResultDtoSchema = z.strictObject({
  usedSavingsMinor: DecimalBigIntStringSchema,
  usedInvestmentMinor: DecimalBigIntStringSchema,
  baseMinor: DecimalBigIntStringSchema,
  taxMinor: DecimalBigIntStringSchema,
});
export type OkiResultDto = z.infer<typeof OkiResultDtoSchema>;

export const OkiSummaryValueDtoSchema = z.strictObject({
  annual: OkiResultDtoSchema,
  held: OkiResultDtoSchema,
  forecast: OkiResultDtoSchema.nullable(),
  foreignWithheldMinor: DecimalBigIntStringSchema,
  differencesMinor: z.array(DecimalBigIntStringSchema),
  warning: z.boolean(),
});
export type OkiSummaryValueDto = z.infer<typeof OkiSummaryValueDtoSchema>;

export const OkiCalculationSourceDtoSchema = z.strictObject({
  id: z.string().min(1),
  day: DaySchema,
  version: z.string().min(1),
});

export const OkiSummaryReportDtoSchema = z.strictObject({
  value: OkiSummaryValueDtoSchema.nullable(),
  period: z.strictObject({
    from: DaySchema,
    to: DaySchema,
  }),
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string()),
  sources: z.array(OkiCalculationSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1),
  assumptions: z.array(z.string()),
});
export type OkiSummaryReportDto = z.infer<typeof OkiSummaryReportDtoSchema>;

export const OkiRulesSummaryDtoSchema = z.strictObject({
  year: z.number().int().min(2000).max(2100),
  savingsMinor: DecimalBigIntStringSchema,
  totalMinor: DecimalBigIntStringSchema,
  rateBps: DecimalBigIntStringSchema,
  version: z.string().min(1),
  source: z.string().min(1),
  simulatedWith2027Rules: z.boolean(),
});
export type OkiRulesSummaryDto = z.infer<typeof OkiRulesSummaryDtoSchema>;

export const OkiGroupAmountsDtoSchema = z.strictObject({
  savingsMinor: DecimalBigIntStringSchema,
  investmentMinor: DecimalBigIntStringSchema,
  nonExemptMinor: DecimalBigIntStringSchema,
});
export type OkiGroupAmountsDto = z.infer<typeof OkiGroupAmountsDtoSchema>;

export const OkiTodayGroupsDtoSchema = z.strictObject({
  savingsMinor: DecimalBigIntStringSchema,
  investmentMinor: DecimalBigIntStringSchema,
  nonExemptMinor: DecimalBigIntStringSchema,
  unclassifiedMinor: DecimalBigIntStringSchema,
});
export type OkiTodayGroupsDto = z.infer<typeof OkiTodayGroupsDtoSchema>;

export const OkiYearAccountBreakdownDtoSchema = z.strictObject({
  sourceKind: z.enum(["workspace", "external_statement"]),
  okiAccountId: UuidSchema.nullable(),
  portfolioId: UuidSchema.nullable(),
  portfolioName: z.string().nullable(),
  visibility: AccountVisibilitySchema,
  institutionName: z.string().min(1).max(160),
  accountRef: z.string().min(1).max(160),
  accountForm: OkiAccountFormSchema.nullable(),
  openedOn: DaySchema.nullable(),
  closedOn: DaySchema.nullable(),
  todayValueMinor: DecimalBigIntStringSchema.nullable(),
  todayValueDay: DaySchema.nullable(),
  todayGroups: OkiTodayGroupsDtoSchema.nullable(),
  annualMeansMinor: OkiGroupAmountsDtoSchema.nullable(),
  heldMeansMinor: OkiGroupAmountsDtoSchema.nullable(),
  projectionMeansMinor: OkiGroupAmountsDtoSchema.nullable(),
  reconciledByStatementId: UuidSchema.nullable(),
  reconciledStatementVersion: z.number().int().positive().nullable(),
  warning: z.boolean(),
  complete: z.boolean(),
  missing: z.array(z.string()),
});
export type OkiYearAccountBreakdownDto = z.infer<
  typeof OkiYearAccountBreakdownDtoSchema
>;

export const OkiStatementDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: z.literal("private"),
  institutionRef: z.string().min(1).max(160),
  accountRef: z.string().min(1).max(160),
  year: z.number().int().min(2000).max(2100),
  version: z.number().int().min(1),
  supersedesId: UuidSchema.nullable(),
  statementKind: OkiStatementKindSchema,
  meanSMinor: DecimalBigIntStringSchema,
  meanIMinor: DecimalBigIntStringSchema,
  meanNMinor: DecimalBigIntStringSchema,
  source: z.string().min(1).max(200),
  confirmedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  isActive: z.boolean(),
  matchedOkiAccountId: UuidSchema.nullable(),
  versionTaxDiffMinor: DecimalBigIntStringSchema.nullable(),
  projectionTaxDiffMinor: DecimalBigIntStringSchema.nullable(),
});
export type OkiStatementDto = z.infer<typeof OkiStatementDtoSchema>;

export const OkiForeignDividendEventDtoSchema = z.strictObject({
  dividendId: UuidSchema,
  portfolioId: UuidSchema,
  institutionName: z.string().min(1).max(160),
  instrumentSymbol: z.string().nullable(),
  country: z.string().min(2).max(8),
  payDay: DaySchema,
  grossPlnMinor: DecimalBigIntStringSchema.nullable(),
  withheldPlnMinor: DecimalBigIntStringSchema.nullable(),
  fxPending: z.boolean(),
});
export type OkiForeignDividendEventDto = z.infer<
  typeof OkiForeignDividendEventDtoSchema
>;

export const OkiSummaryStatusSchema = z.enum([
  "simulation",
  "incomplete",
  "provisional",
  "estimated",
  "final",
]);
export type OkiSummaryStatusDto = z.infer<typeof OkiSummaryStatusSchema>;

export const GetOkiYearSummaryResponseSchema = z.strictObject({
  year: z.number().int().min(2000).max(2100),
  taxpayerId: UuidSchema,
  country: z.string(),
  status: OkiSummaryStatusSchema,
  isSimulation: z.boolean(),
  isFinal: z.boolean(),
  paymentDeadline: DaySchema,
  canWrite: z.boolean(),
  rules: OkiRulesSummaryDtoSchema.nullable(),
  forecastCarryFromDay: DaySchema.nullable(),
  report: OkiSummaryReportDtoSchema,
  accounts: z.array(OkiYearAccountBreakdownDtoSchema),
  statements: z.array(OkiStatementDtoSchema),
  foreignDividends: z.array(OkiForeignDividendEventDtoSchema),
  scheduledPayment: FlowOccurrenceRecordDtoSchema.nullable(),
});
export type GetOkiYearSummaryResponseDto = z.infer<
  typeof GetOkiYearSummaryResponseSchema
>;

export const CreateOkiStatementBodySchema = z
  .strictObject({
    institutionRef: z
      .string()
      .trim()
      .min(1, "Institution reference is required")
      .max(160),
    accountRef: z
      .string()
      .trim()
      .min(1, "Account reference is required")
      .max(160),
    statementKind: OkiStatementKindSchema.optional().default("oki_in"),
    version: z.number().int().min(1).max(10000).optional(),
    supersedesId: UuidSchema.nullable().optional(),
    meanSMinor: NonNegativeMinorAmountInputSchema,
    meanIMinor: NonNegativeMinorAmountInputSchema,
    meanNMinor: NonNegativeMinorAmountInputSchema,
    source: z
      .string()
      .trim()
      .min(1, "Statement source is required")
      .max(200),
    confirmed: z.boolean().optional().default(true),
    confirmedAt: InstantSchema.nullable().optional(),
    asOf: DaySchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.institutionRef) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["institutionRef"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (detectCardSecretInText(data.accountRef) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["accountRef"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (detectCardSecretInText(data.source) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreateOkiStatementBodyDto = z.infer<
  typeof CreateOkiStatementBodySchema
>;

export const CreateOkiStatementResponseSchema = z.strictObject({
  statement: OkiStatementDtoSchema,
  previousStatementId: UuidSchema.nullable(),
  taxDifferenceMinor: DecimalBigIntStringSchema.nullable(),
  summary: GetOkiYearSummaryResponseSchema,
});
export type CreateOkiStatementResponseDto = z.infer<
  typeof CreateOkiStatementResponseSchema
>;

export const GetOkiStatementResponseSchema = z.strictObject({
  statement: OkiStatementDtoSchema,
});
export type GetOkiStatementResponseDto = z.infer<
  typeof GetOkiStatementResponseSchema
>;

export const AcceptOkiForecastBodySchema = z.strictObject({
  confirm: z.boolean().optional(),
  accept: z.boolean().optional(),
  statementId: UuidSchema.nullable().optional(),
  asOf: DaySchema.optional(),
});
export type AcceptOkiForecastBodyDto = z.infer<
  typeof AcceptOkiForecastBodySchema
>;

export const AcceptOkiForecastResponseSchema = z.strictObject({
  action: z.enum(["created", "updated", "cancelled"]),
  year: z.number().int().min(2027).max(2100),
  paymentDeadline: DaySchema,
  taxMinor: DecimalBigIntStringSchema,
  occurrence: FlowOccurrenceRecordDtoSchema,
});
export type AcceptOkiForecastResponseDto = z.infer<
  typeof AcceptOkiForecastResponseSchema
>;

export function validateInput<T>(
  schema: z.ZodType<T>,
  data: unknown,
  options: { code?: string; message?: string } = {},
): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const hasCryptoSecretViolation = parsed.error.issues.some(
      (issue) =>
        issue.code === "custom" &&
        typeof issue.params === "object" &&
        issue.params !== null &&
        (issue.params as Record<string, unknown>).errorCode ===
          "CRYPTO_SECRET_FORBIDDEN",
    );
    const hasDisclosureViolation = parsed.error.issues.some(
      (issue) =>
        issue.code === "custom" &&
        typeof issue.params === "object" &&
        issue.params !== null &&
        (issue.params as Record<string, unknown>).errorCode ===
          "PROVIDER_DISCLOSURE_REQUIRED",
    );
    const hasCardSecretViolation = parsed.error.issues.some(
      (issue) =>
        issue.code === "custom" &&
        typeof issue.params === "object" &&
        issue.params !== null &&
        (issue.params as Record<string, unknown>).errorCode ===
          "CARD_SECRET_FORBIDDEN",
    );
    const hasCredentialSecretViolation = parsed.error.issues.some(
      (issue) =>
        issue.code === "custom" &&
        typeof issue.params === "object" &&
        issue.params !== null &&
        (issue.params as Record<string, unknown>).errorCode ===
          "CREDENTIAL_SECRET_FORBIDDEN",
    );
    const hasAiUrlForbiddenViolation = parsed.error.issues.some(
      (issue) =>
        issue.code === "custom" &&
        typeof issue.params === "object" &&
        issue.params !== null &&
        (issue.params as Record<string, unknown>).errorCode ===
          "AI_URL_FORBIDDEN",
    );
    const resolvedCode =
      options.code ??
      (hasCryptoSecretViolation
        ? "CRYPTO_SECRET_FORBIDDEN"
        : hasDisclosureViolation
          ? "PROVIDER_DISCLOSURE_REQUIRED"
          : hasCardSecretViolation
            ? "CARD_SECRET_FORBIDDEN"
            : hasCredentialSecretViolation
              ? "CREDENTIAL_SECRET_FORBIDDEN"
              : hasAiUrlForbiddenViolation
                ? "AI_URL_FORBIDDEN"
                : "VALIDATION_ERROR");
    const resolvedMessage =
      options.message ??
      (hasCryptoSecretViolation
        ? "Private keys, seed phrases, and keystores must never be stored or submitted"
        : hasDisclosureViolation
          ? "Provider address disclosure acknowledgment is required"
          : hasCardSecretViolation
            ? "Card numbers (PAN), CVV/CVC, and PIN values must never be stored or submitted"
            : hasCredentialSecretViolation
              ? "Access tokens, API keys, private keys, and credentials must never be stored or submitted"
              : hasAiUrlForbiddenViolation
                ? "Custom cloudBaseUrl is forbidden for pinned native AI providers"
              : "Request validation failed");
    throw new ValidationError(resolvedMessage, {
      code: resolvedCode,
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        code: issue.code,
        message:
          issue.code === "unrecognized_keys"
            ? "Unrecognized field(s) in request"
            : issue.message,
      })),
      cause: parsed.error,
    });
  }
  return parsed.data;
}

export const INBOX_PAT_SCOPE = "write:inbox" as const;

export const INBOX_TOKEN_SOURCE_PRESETS = [
  "android_notification",
  "android_macrodroid",
  "android_tasker",
  "ios_shortcuts",
  "telegram_bot",
  "custom_automation",
] as const;
export type InboxTokenSourcePreset =
  (typeof INBOX_TOKEN_SOURCE_PRESETS)[number];

export const INBOX_SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isValidInboxSource(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 64 &&
    INBOX_SOURCE_PATTERN.test(value)
  );
}

export const InboxTokenSourcePresetSchema = z.enum(INBOX_TOKEN_SOURCE_PRESETS);

export const InboxSourceSchema = z
  .string()
  .trim()
  .min(1, "Inbox source must not be empty")
  .max(64, "Inbox source must be at most 64 characters")
  .regex(
    INBOX_SOURCE_PATTERN,
    "Inbox source must use lowercase letters, digits, '.', '_' or '-' and start with an alphanumeric character",
  );
export type InboxSourceDto = z.infer<typeof InboxSourceSchema>;

export const INBOX_EVENT_STATES = [
  "pending",
  "accepted",
  "matched",
  "review_required",
  "rejected",
  "expired",
] as const;
export type InboxEventStateDto = (typeof INBOX_EVENT_STATES)[number];
export const InboxEventStateSchema = z.enum(INBOX_EVENT_STATES);

export const INBOX_ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const INBOX_EXTERNAL_EVENT_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

const INBOX_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const INBOX_ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u00AD]/g;
const INBOX_UNICODE_DIGIT_RE = /\p{Nd}/gu;
const INBOX_SINGLE_UNICODE_DIGIT_RE = /^\p{Nd}$/u;

function normalizeInboxTextForForbiddenScan(value: string): string {
  const nfkc = value.normalize("NFKC").replace(INBOX_ZERO_WIDTH_RE, "");
  return nfkc.replace(INBOX_UNICODE_DIGIT_RE, (ch) => {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x30 && cp <= 0x39) return ch;
    let start = cp;
    while (
      start > 0 &&
      INBOX_SINGLE_UNICODE_DIGIT_RE.test(String.fromCodePoint(start - 1))
    ) {
      start -= 1;
    }
    return String((cp - start) % 10);
  });
}

const INBOX_URL_SCHEME_RE =
  /(?:https?|ftps?|file|wss?|content|intent|blob|ssh|sftp):\/\//i;
const INBOX_URI_SCHEME_RE =
  /(?:^|[\s([{"'])(?:data|javascript|vbscript|mailto|tel):/i;
const INBOX_WWW_URL_RE =
  /(?:^|[\s([{"'])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+/i;
const INBOX_BARE_DOMAIN_PATH_RE =
  /(?:^|[\s([{"'])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|pl|eu|de|uk|gov|edu|app|dev|xyz|info|biz|co|me|test|local|bank)\/\S*/i;
const INBOX_DATA_URI_ATTACHMENT_RE =
  /(?:^|[\s([{"'])data:[a-z0-9.+-]+\/[a-z0-9.+-]+/i;
const INBOX_BASE64_MAGIC_RE =
  /(?:JVBERi0|iVBORw0KGgo|\/9j\/4|UklGR|R0lGODlh|R0lGODdh|UEsDB)/;
const INBOX_BASE64_PADDED_BLOB_RE =
  /(?:^|[\s:;,=])[A-Za-z0-9+/]{40,}={1,2}(?:$|[\s:;,])/;
// Anchored structured recipe externalEventId pattern allowing a single 13-digit
// Unix epoch-ms timestamp (2001..2039, prefix 10..21) ONLY when preceded by an
// alphabetic recipe prefix ending with a letter (e.g. `tasker-`, `md-`, `ios-`,
// `tg-`, `evt-`) so numeric BIN-6/8 PAN prefixes like `411111-1797359620002` or
// `evt-411111-1797359620002` NEVER bypass card-secret detection.
const INBOX_EPOCH_MS_RECIPE_ID_RE =
  /^([A-Za-z](?:[A-Za-z0-9._-]{0,30}[A-Za-z])?[-_:])((?:1\d|2[01])\d{11})((?:[-_:][A-Za-z0-9._:@-]{1,64})?)$/;

const INBOX_OTP_FORWARD_RE =
  /(?:^|[^\p{L}\p{N}])(?:(?:otp|one[\s._-]?time[\s._-]?(?:pass(?:word|code)|code)|kod(?:[\s._-]+(?:sms|jednorazowy|autoryzacyjny|weryfikacyjny|bezpiecze[ńn]stwa|blik|3d[\s._-]?secure|potwierdzaj[aą]cy|dost[eę]pu|logowania))?|blik(?:[\s._-]+(?:kod|code))?|3d[\s._-]?secure|(?:auth(?:orization|entication)?|verification|security|login|sign[\s._-]?in|confirm(?:ation)?|access|2fa|mfa|sms)[\s._-]*code|(?:your|the|my|this)[\s._-]+(?:[\p{L}\p{N}-]+[\s._-]+){0,2}code|code[\s._-]+is|passcode|has[łl]o[\s._-]+(?:sms|jednorazowe)|m?token|tan)(?![\p{L}\p{N}])|code(?:\s*[:=]|_))[^0-9]{0,24}(?<!\d)(?:\d(?:[\s._:/=\u2010-\u2015\u2212-]*\d){3,7}|\d{3})(?!\d)/iu;
const INBOX_OTP_REVERSE_RE =
  /(?<!\d)(?:\d(?:[\s._:/=\u2010-\u2015\u2212-]*\d){3,7}|\d{3})(?!\d)(?:[^0-9\p{L}]{1,20}(?:otp|one[\s._-]?time[\s._-]?(?:pass(?:word|code)|code)|kod(?:[\s._-]+(?:sms|jednorazowy|autoryzacyjny|weryfikacyjny|blik))?|blik|3d[\s._-]?secure|(?:auth(?:orization|entication)?|verification|security|login|sign[\s._-]?in|confirm(?:ation)?|2fa|mfa|sms)[\s._-]*code|passcode|has[łl]o[\s._-]+(?:sms|jednorazowe))|[\s_,:.-]+(?:is(?:[\s._-]+(?:your|the|my|a))?|to(?:[\s._-]+(?:tw[oó]j|wasz))?|jest(?:[\s._-]+twoim)?)[\s_,:.-]+(?:(?:[\p{L}\p{N}-]+[\s._-]+){0,2}(?:otp|one[\s._-]?time[\s._-]?(?:pass(?:word|code)|code)|kod(?:em)?|blik|3d[\s._-]?secure|code|passcode|has[łl]o)))(?![\p{L}\p{N}])/iu;
const INBOX_OTP_PHRASE_RE =
  /(?:^|[^\p{L}\p{N}])(?:one[\s_-]?time[\s_-]?(?:password|passcode)|kod[\s_-]+(?:sms|jednorazowy|autoryzacyjny|weryfikacyjny)|has[łl]o[\s_-]+(?:sms|jednorazowe)|verification[\s_-]+code|authorization[\s_-]+code|authentication[\s_-]+code)(?:$|[^\p{L}\p{N}])/iu;
const INBOX_CREDENTIAL_RE =
  /(?:^|[^\p{L}\p{N}])(?:bearer\s+\S+|trs_pat_[a-z0-9_-]*|trs_rt_[a-z0-9_-]*|(?:password|passwd|has[łl]o|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*\S+)/iu;

export type InboxForbiddenContentKind =
  | "card_secret"
  | "otp_or_auth_code"
  | "url"
  | "attachment"
  | "control_char";

export interface DetectInboxForbiddenContentOptions {
  /** Only true for `externalEventId`: permits anchored non-PAN structured epoch-ms recipe IDs (`tasker-<ms>-<seq>`, `md-<ms>-<seq>`, `ios-<ms>`). */
  readonly allowEpochMsRecipeId?: boolean;
}

export function detectInboxForbiddenContent(
  value: string,
  options?: DetectInboxForbiddenContentOptions,
): InboxForbiddenContentKind | null {
  if (INBOX_CONTROL_CHAR_RE.test(value)) {
    return "control_char";
  }
  const nfkc = value.normalize("NFKC");
  if (INBOX_CONTROL_CHAR_RE.test(nfkc)) {
    return "control_char";
  }
  let cardSecretScanInput = nfkc;
  if (options?.allowEpochMsRecipeId === true) {
    const recipeMatch = INBOX_EPOCH_MS_RECIPE_ID_RE.exec(nfkc);
    if (recipeMatch !== null) {
      cardSecretScanInput = `${recipeMatch[1]}ts${recipeMatch[3] ?? ""}`;
    }
  }
  if (detectCardSecretInText(cardSecretScanInput) !== null) {
    return "card_secret";
  }
  const normalized = normalizeInboxTextForForbiddenScan(value);
  if (
    INBOX_DATA_URI_ATTACHMENT_RE.test(normalized) ||
    INBOX_BASE64_MAGIC_RE.test(normalized) ||
    INBOX_BASE64_PADDED_BLOB_RE.test(normalized)
  ) {
    return "attachment";
  }
  if (
    INBOX_URL_SCHEME_RE.test(normalized) ||
    INBOX_URI_SCHEME_RE.test(normalized) ||
    INBOX_WWW_URL_RE.test(normalized) ||
    INBOX_BARE_DOMAIN_PATH_RE.test(normalized)
  ) {
    return "url";
  }
  if (
    INBOX_OTP_FORWARD_RE.test(normalized) ||
    INBOX_OTP_REVERSE_RE.test(normalized) ||
    INBOX_OTP_PHRASE_RE.test(normalized) ||
    INBOX_CREDENTIAL_RE.test(normalized)
  ) {
    return "otp_or_auth_code";
  }
  return null;
}

export function isValidInboxAlias(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 64 &&
    INBOX_ALIAS_PATTERN.test(value) &&
    detectCardSecretInText(value) === null
  );
}

export const InboxAliasSchema = z
  .string()
  .min(1, "Account alias is required")
  .max(64, "Account alias must be at most 64 characters")
  .regex(
    INBOX_ALIAS_PATTERN,
    "Account alias must use lowercase letters, digits, '.', '_' or '-' and start with an alphanumeric character",
  )
  .superRefine((value, ctx) => {
    if (detectCardSecretInText(value) !== null) {
      ctx.addIssue({
        code: "custom",
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type InboxAliasValueDto = z.infer<typeof InboxAliasSchema>;

export const InboxCanonicalNonZeroMinorSchema = z
  .string()
  .regex(
    /^-?[1-9]\d{0,18}$/,
    "amountMinor must be a canonical non-zero base-10 integer string",
  )
  .refine(
    (value) => isPgBigIntDecimalString(value) && BigInt(value) !== 0n,
    "amountMinor must be a non-zero signed 64-bit integer",
  );

export const InboxCanonicalCurrencySchema = z
  .string()
  .regex(
    /^[A-Z]{3}$/,
    "currency must be a canonical 3-letter uppercase ISO-4217 code",
  )
  .refine(
    isControlledCurrency,
    "currency must be a supported controlled ISO-4217 currency code",
  );

export const InboxUtcInstantSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/,
    "occurredAt must be a strict UTC ISO-8601 timestamp ending with 'Z'",
  )
  .refine((value) => {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return false;
    return new Date(ms).toISOString().slice(0, 10) === value.slice(0, 10);
  }, "occurredAt must be a valid UTC calendar timestamp");

export const InboxCanonicalSourceSchema = z
  .string()
  .min(1, "source is required")
  .max(64, "source must be at most 64 characters")
  .regex(
    INBOX_SOURCE_PATTERN,
    "source must use lowercase letters, digits, '.', '_' or '-' and start with an alphanumeric character",
  );

export const InboxExternalEventIdSchema = z
  .string()
  .min(1, "externalEventId is required")
  .max(128, "externalEventId must be at most 128 characters")
  .regex(
    INBOX_EXTERNAL_EVENT_ID_PATTERN,
    "externalEventId must be a controlled short identifier without spaces, slashes, or control characters",
  );

export const InboxMerchantSchema = z
  .string()
  .min(1, "merchant is required")
  .max(160, "merchant must be at most 160 characters")
  .refine(
    (value) => value === value.trim() && value.length > 0,
    "merchant must not have leading or trailing whitespace",
  );

export const InboxEventInputSchema = z
  .strictObject({
    amountMinor: InboxCanonicalNonZeroMinorSchema,
    currency: InboxCanonicalCurrencySchema,
    occurredAt: InboxUtcInstantSchema,
    merchant: InboxMerchantSchema,
    accountAlias: InboxAliasSchema,
    source: InboxCanonicalSourceSchema,
    externalEventId: InboxExternalEventIdSchema,
  })
  .superRefine((data, ctx) => {
    const fields: Array<readonly [keyof typeof data, string]> = [
      ["merchant", data.merchant],
      ["externalEventId", data.externalEventId],
      ["accountAlias", data.accountAlias],
      ["source", data.source],
    ];
    for (const [field, value] of fields) {
      const hit = detectInboxForbiddenContent(value, {
        allowEpochMsRecipeId: field === "externalEventId",
      });
      if (hit === null) continue;
      if (hit === "card_secret") {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "Card secrets are forbidden",
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      } else if (hit === "otp_or_auth_code") {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "OTP, authorization codes, and credentials are forbidden",
        });
      } else if (hit === "url") {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "URLs and links are forbidden",
        });
      } else if (hit === "attachment") {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "Attachments and base64 payloads are forbidden",
        });
      } else {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "Control characters and multiline text are forbidden",
        });
      }
    }
  });
export type InboxEventInputDto = z.infer<typeof InboxEventInputSchema>;

export const InboxEventAcceptedResponseSchema = z.strictObject({
  accepted: z.literal(true),
});
export type InboxEventAcceptedResponseDto = z.infer<
  typeof InboxEventAcceptedResponseSchema
>;

export const InboxAliasParamsSchema = z.strictObject({
  alias: InboxAliasSchema,
});
export type InboxAliasParamsDto = z.infer<typeof InboxAliasParamsSchema>;

export const PutInboxAliasBodySchema = z.strictObject({
  accountId: UuidSchema,
  expectedRevision: DecimalBigIntStringSchema.optional(),
});
export type PutInboxAliasBodyDto = z.infer<typeof PutInboxAliasBodySchema>;

export const DeleteInboxAliasQuerySchema = z.strictObject({
  expectedRevision: DecimalBigIntStringSchema.optional(),
});
export type DeleteInboxAliasQueryDto = z.infer<
  typeof DeleteInboxAliasQuerySchema
>;

export const InboxAliasDtoSchema = z.strictObject({
  id: UuidSchema,
  alias: InboxAliasSchema,
  accountId: UuidSchema,
  accountName: z.string().min(1).max(120),
  accountCurrency: CurrencySchema,
  accountKind: AccountKindSchema,
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type InboxAliasDto = z.infer<typeof InboxAliasDtoSchema>;

export const InboxAliasResponseSchema = z.strictObject({
  alias: InboxAliasDtoSchema,
});
export type InboxAliasResponseDto = z.infer<typeof InboxAliasResponseSchema>;

export const ListInboxAliasesResponseSchema = z.strictObject({
  aliases: z.array(InboxAliasDtoSchema),
});
export type ListInboxAliasesResponseDto = z.infer<
  typeof ListInboxAliasesResponseSchema
>;

export const InboxEventIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type InboxEventIdParamsDto = z.infer<typeof InboxEventIdParamsSchema>;

export const LIST_INBOX_STATE_FILTERS = [
  "all",
  ...INBOX_EVENT_STATES,
] as const;
export type ListInboxStateFilterDto =
  (typeof LIST_INBOX_STATE_FILTERS)[number];

export const ListInboxQuerySchema = z.strictObject({
  state: z.enum(LIST_INBOX_STATE_FILTERS).optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/, "limit must be an integer between 1 and 100")
    .refine((v) => {
      const n = Number.parseInt(v, 10);
      return n >= 1 && n <= 100;
    }, "limit must be between 1 and 100")
    .optional(),
});
export type ListInboxQueryDto = z.infer<typeof ListInboxQuerySchema>;

export const InboxBookingSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  transactionId: UuidSchema,
  accountId: UuidSchema,
  visibility: AccountVisibilitySchema,
  reconciliationState: InboxBookingReconciliationStateSchema,
  settledOn: DaySchema.nullable(),
  sharedSettlementId: UuidSchema.nullable(),
});
export type InboxBookingSummaryDto = z.infer<
  typeof InboxBookingSummaryDtoSchema
>;

export const InboxExistingMatchDtoSchema = z.strictObject({
  transactionId: UuidSchema,
  accountId: UuidSchema,
  bookedOn: DaySchema,
  occurredOn: DaySchema.nullable(),
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  payee: z.string().max(240),
  title: z.string().max(512),
  source: z.string().min(1).max(64),
  sourceId: z.string().min(1).max(256).nullable(),
});
export type InboxExistingMatchDto = z.infer<typeof InboxExistingMatchDtoSchema>;

export const InboxEventItemDtoSchema = z.strictObject({
  id: UuidSchema,
  aliasId: UuidSchema,
  accountAlias: InboxAliasSchema,
  defaultAccountId: UuidSchema,
  defaultAccountName: z.string().min(1).max(120),
  defaultAccountCurrency: CurrencySchema,
  source: InboxCanonicalSourceSchema,
  externalEventId: InboxExternalEventIdSchema,
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  occurredAt: InstantSchema,
  bookedOn: DaySchema,
  merchant: z.string().min(1).max(160),
  state: InboxEventStateSchema,
  expiresAt: InstantSchema,
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
  suggestedCategoryId: UuidSchema.nullable(),
  suggestedCategoryName: z.string().min(1).max(120).nullable(),
  suggestedRuleId: UuidSchema.nullable(),
  booking: InboxBookingSummaryDtoSchema.nullable(),
  existingMatches: z.array(InboxExistingMatchDtoSchema),
});
export type InboxEventItemDto = z.infer<typeof InboxEventItemDtoSchema>;

export const InboxBankReviewCandidateDtoSchema = z.strictObject({
  bookingId: UuidSchema,
  transactionId: UuidSchema,
  accountId: UuidSchema,
  visibility: AccountVisibilitySchema,
  bookedOn: DaySchema,
  occurredOn: DaySchema.nullable(),
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  payee: z.string().max(240),
  reconciliationState: InboxBookingReconciliationStateSchema,
});
export type InboxBankReviewCandidateDto = z.infer<
  typeof InboxBankReviewCandidateDtoSchema
>;

export const InboxBankReviewItemDtoSchema = z.strictObject({
  confirmationId: UuidSchema,
  accountId: UuidSchema,
  accountName: z.string().min(1).max(120),
  visibility: AccountVisibilitySchema,
  source: z.string().min(1).max(64),
  sourceRef: z.string().min(1).max(256),
  rowRef: z.string().min(1).max(256),
  bookedOn: DaySchema,
  occurredOn: DaySchema.nullable(),
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  payee: z.string().max(240),
  title: z.string().max(512),
  confirmedAt: InstantSchema,
  candidateBookings: z.array(InboxBankReviewCandidateDtoSchema),
});
export type InboxBankReviewItemDto = z.infer<
  typeof InboxBankReviewItemDtoSchema
>;

export const ListInboxResponseSchema = z.strictObject({
  events: z.array(InboxEventItemDtoSchema),
  pendingCount: z.number().int().nonnegative(),
  reviewRequiredCount: z.number().int().nonnegative(),
  pendingReviews: z.array(InboxBankReviewItemDtoSchema),
});
export type ListInboxResponseDto = z.infer<typeof ListInboxResponseSchema>;

export const PatchInboxEventBodySchema = z
  .strictObject({
    revision: DecimalBigIntStringSchema,
    merchant: InboxMerchantSchema.optional(),
    amountMinor: InboxCanonicalNonZeroMinorSchema.optional(),
    currency: InboxCanonicalCurrencySchema.optional(),
    occurredAt: InboxUtcInstantSchema.optional(),
    aliasId: UuidSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.merchant === undefined &&
      data.amountMinor === undefined &&
      data.currency === undefined &&
      data.occurredAt === undefined &&
      data.aliasId === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        message: "At least one editable field must be provided",
      });
    }
    if (data.merchant !== undefined) {
      const hit = detectInboxForbiddenContent(data.merchant);
      if (hit === "card_secret") {
        ctx.addIssue({
          code: "custom",
          path: ["merchant"],
          message: "Card secrets are forbidden",
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      } else if (hit !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["merchant"],
          message: "Merchant contains forbidden content",
        });
      }
    }
  });
export type PatchInboxEventBodyDto = z.infer<typeof PatchInboxEventBodySchema>;

export const InboxEventResponseSchema = z.strictObject({
  event: InboxEventItemDtoSchema,
});
export type InboxEventResponseDto = z.infer<typeof InboxEventResponseSchema>;

export const AcceptInboxEventBodySchema = z
  .strictObject({
    revision: DecimalBigIntStringSchema,
    accountId: UuidSchema,
    bookedOn: DaySchema.optional(),
    occurredOn: DaySchema.nullable().optional(),
    amountMinor: InboxCanonicalNonZeroMinorSchema.optional(),
    merchant: InboxMerchantSchema.optional(),
    title: z.string().trim().max(512).optional(),
    categoryId: UuidSchema.nullable().optional(),
    paymentMethodId: UuidSchema.nullable().optional(),
    taxDeductiblePctBps: z.number().int().min(0).max(10000).nullable().optional(),
    costCenter: z.string().trim().max(120).nullable().optional(),
    shareToHousehold: z.boolean().optional(),
    shareLabel: z.string().trim().min(1).max(240).optional(),
    shareIncludeReceipt: z.boolean().optional(),
    shareSourceDocumentId: UuidSchema.optional(),
    linkExistingTransactionId: UuidSchema.optional(),
    forcePostNew: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.merchant !== undefined) {
      const hit = detectInboxForbiddenContent(data.merchant);
      if (hit === "card_secret") {
        ctx.addIssue({
          code: "custom",
          path: ["merchant"],
          message: "Card secrets are forbidden",
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      } else if (hit !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["merchant"],
          message: "Merchant contains forbidden content",
        });
      }
    }
    if (data.title !== undefined && detectCardSecretInText(data.title) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["title"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      data.costCenter !== undefined &&
      data.costCenter !== null &&
      detectCardSecretInText(data.costCenter) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["costCenter"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      data.shareLabel !== undefined &&
      detectCardSecretInText(data.shareLabel) !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["shareLabel"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.linkExistingTransactionId !== undefined && data.forcePostNew === true) {
      ctx.addIssue({
        code: "custom",
        path: ["forcePostNew"],
        message: "Cannot specify both linkExistingTransactionId and forcePostNew",
      });
    }
    if (data.shareIncludeReceipt === true && data.shareSourceDocumentId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["shareSourceDocumentId"],
        message: "shareSourceDocumentId is required when shareIncludeReceipt is true",
      });
    }
  });
export type AcceptInboxEventBodyDto = z.infer<typeof AcceptInboxEventBodySchema>;

export const AcceptInboxEventResponseSchema = z.strictObject({
  state: InboxEventStateSchema,
  transactionId: UuidSchema.nullable(),
  bookingId: UuidSchema.nullable(),
  reconciliationState: InboxBookingReconciliationStateSchema.nullable(),
  sharedSettlementId: UuidSchema.nullable(),
  alreadyAccepted: z.boolean(),
  ambiguousMatches: z.array(InboxExistingMatchDtoSchema),
  event: InboxEventItemDtoSchema,
});
export type AcceptInboxEventResponseDto = z.infer<
  typeof AcceptInboxEventResponseSchema
>;

export const RejectInboxEventBodySchema = z.strictObject({
  revision: DecimalBigIntStringSchema,
});
export type RejectInboxEventBodyDto = z.infer<typeof RejectInboxEventBodySchema>;

export const RejectInboxEventResponseSchema = z.strictObject({
  state: z.literal("rejected"),
  event: InboxEventItemDtoSchema,
});
export type RejectInboxEventResponseDto = z.infer<
  typeof RejectInboxEventResponseSchema
>;

export const MatchInboxEventBodySchema = z.strictObject({
  revision: DecimalBigIntStringSchema,
  transactionId: UuidSchema,
});
export type MatchInboxEventBodyDto = z.infer<typeof MatchInboxEventBodySchema>;

export const MatchInboxEventResponseSchema = z.strictObject({
  state: z.literal("matched"),
  transactionId: UuidSchema,
  bookingId: UuidSchema,
  reconciliationState: z.literal("matched"),
  event: InboxEventItemDtoSchema,
});
export type MatchInboxEventResponseDto = z.infer<
  typeof MatchInboxEventResponseSchema
>;

export const InboxReviewIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type InboxReviewIdParamsDto = z.infer<typeof InboxReviewIdParamsSchema>;

export const ResolveInboxReviewBodySchema = z
  .strictObject({
    action: z.enum(["link_booking", "post_new", "dismiss"]),
    bookingId: UuidSchema.optional(),
    transactionId: UuidSchema.optional(),
    categoryId: UuidSchema.nullable().optional(),
    reason: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.action === "link_booking" &&
      data.bookingId === undefined &&
      data.transactionId === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["bookingId"],
        message: "bookingId or transactionId is required for link_booking",
      });
    }
  });
export type ResolveInboxReviewBodyDto = z.infer<
  typeof ResolveInboxReviewBodySchema
>;

export const ResolveInboxReviewResponseSchema = z.strictObject({
  confirmationId: UuidSchema,
  resolutionConfirmationId: UuidSchema,
  action: z.enum(["link_booking", "post_new", "dismiss"]),
  state: z.enum(["confirmed", "dismissed"]),
  transactionId: UuidSchema.nullable(),
  bookingId: UuidSchema.nullable(),
});
export type ResolveInboxReviewResponseDto = z.infer<
  typeof ResolveInboxReviewResponseSchema
>;

// =============================================================================
// M3v2-22: Multi-Currency Project & Trip Budgets (`projects`)
// =============================================================================

export const ProjectLifecycleStatusSchema = z.enum(PROJECT_STATUSES);
export type ProjectLifecycleStatusDto = z.infer<
  typeof ProjectLifecycleStatusSchema
>;

export const ProjectPartKindSchema = z.enum(PROJECT_PART_KINDS);
export type ProjectPartKindDto = z.infer<typeof ProjectPartKindSchema>;

export const ProjectFxInputSchema = z.strictObject({
  rateN: PositiveNumeric78StringSchema,
  rateD: PositiveNumeric78StringSchema,
  source: z.string().trim().min(1).max(120),
  asOf: DaySchema.optional(),
});
export type ProjectFxInputDto = z.infer<typeof ProjectFxInputSchema>;

export const ProjectScenarioFxInputSchema = z.strictObject({
  rateN: PositiveNumeric78StringSchema,
  rateD: PositiveNumeric78StringSchema,
  source: z.string().trim().min(1).max(120),
});
export type ProjectScenarioFxInputDto = z.infer<
  typeof ProjectScenarioFxInputSchema
>;

export const ProjectLimitInputSchema = z.strictObject({
  categoryId: UuidSchema,
  limitMinor: NonNegativeMinorAmountInputSchema,
});
export type ProjectLimitInputDto = z.infer<typeof ProjectLimitInputSchema>;

export const ProjectLimitDtoSchema = z.strictObject({
  id: UuidSchema,
  projectId: UuidSchema,
  categoryId: UuidSchema,
  categoryName: z.string().min(1).max(120),
  limitMinor: DecimalBigIntStringSchema,
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ProjectLimitDto = z.infer<typeof ProjectLimitDtoSchema>;

export const ProjectDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(120),
  icon: z.string().min(1).max(48).nullable(),
  color: z.string().min(1).max(32).nullable(),
  startsOn: DaySchema.nullable(),
  endsOn: DaySchema.nullable(),
  currency: CurrencySchema,
  budgetMinor: DecimalBigIntStringSchema,
  status: ProjectLifecycleStatusSchema,
  assetId: UuidSchema.nullable(),
  excludeTypical: z.boolean(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ProjectDto = z.infer<typeof ProjectDtoSchema>;

export const ProjectPartDtoSchema = z.strictObject({
  id: UuidSchema,
  projectId: UuidSchema,
  partKind: ProjectPartKindSchema,
  transactionId: UuidSchema.nullable(),
  splitId: UuidSchema.nullable(),
  categoryId: UuidSchema.nullable(),
  categoryName: z.string().min(1).max(120).nullable(),
  label: z.string().min(1).max(200).nullable(),
  occurredOn: DaySchema,
  originalMinor: DecimalBigIntStringSchema,
  originalCurrency: CurrencySchema,
  projectMinor: DecimalBigIntStringSchema.nullable(),
  baseMinor: DecimalBigIntStringSchema.nullable(),
  baseCurrency: CurrencySchema.nullable(),
  projectFxN: DecimalBigIntStringSchema.nullable(),
  projectFxD: DecimalBigIntStringSchema.nullable(),
  projectFxSource: z.string().min(1).max(120).nullable(),
  projectFxAsOf: DaySchema.nullable(),
  baseFxN: DecimalBigIntStringSchema.nullable(),
  baseFxD: DecimalBigIntStringSchema.nullable(),
  baseFxSource: z.string().min(1).max(120).nullable(),
  baseFxAsOf: DaySchema.nullable(),
  scenarioFxN: DecimalBigIntStringSchema.nullable(),
  scenarioFxD: DecimalBigIntStringSchema.nullable(),
  scenarioFxSource: z.string().min(1).max(120).nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ProjectPartDto = z.infer<typeof ProjectPartDtoSchema>;

export const ProjectDocumentDtoSchema = z.strictObject({
  id: UuidSchema,
  projectId: UuidSchema,
  documentId: UuidSchema,
  originalFilename: z.string().max(255).nullable(),
  docType: z.string().min(1).max(32),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ProjectDocumentDto = z.infer<typeof ProjectDocumentDtoSchema>;

export const ProjectStatusDtoSchema = z.strictObject({
  spent: DecimalBigIntStringSchema,
  planned: DecimalBigIntStringSchema,
  received: DecimalBigIntStringSchema,
  expected: DecimalBigIntStringSchema,
  remaining: DecimalBigIntStringSchema,
  estimate: DecimalBigIntStringSchema,
  baseSpent: DecimalBigIntStringSchema,
});
export type ProjectStatusDto = z.infer<typeof ProjectStatusDtoSchema>;

export const ProjectReportPeriodDtoSchema = z.strictObject({
  from: DaySchema,
  to: DaySchema,
});
export type ProjectReportPeriodDto = z.infer<
  typeof ProjectReportPeriodDtoSchema
>;

export const ProjectCalculationSourceDtoSchema = z.strictObject({
  id: z.string().min(1).max(256),
  day: DaySchema,
  version: z.string().min(1).max(64),
});
export type ProjectCalculationSourceDto = z.infer<
  typeof ProjectCalculationSourceDtoSchema
>;

export const ProjectStatusReportDtoSchema = z.strictObject({
  value: ProjectStatusDtoSchema.nullable(),
  period: ProjectReportPeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string().min(1).max(256)),
  sources: z.array(ProjectCalculationSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string().min(1).max(512)),
});
export type ProjectStatusReportDto = z.infer<
  typeof ProjectStatusReportDtoSchema
>;

export const ProjectActualSummaryDtoSchema = z.strictObject({
  spentMinor: DecimalBigIntStringSchema,
  receivedMinor: DecimalBigIntStringSchema,
  remainingMinor: DecimalBigIntStringSchema,
  baseSpentMinor: DecimalBigIntStringSchema,
  baseReceivedMinor: DecimalBigIntStringSchema,
  baseCurrency: CurrencySchema,
});
export type ProjectActualSummaryDto = z.infer<
  typeof ProjectActualSummaryDtoSchema
>;

export const ProjectCategoryOverrunDtoSchema = z.strictObject({
  categoryId: UuidSchema,
  categoryName: z.string().min(1).max(120),
  limitMinor: DecimalBigIntStringSchema,
  spentMinor: DecimalBigIntStringSchema,
  receivedMinor: DecimalBigIntStringSchema,
  netSpentMinor: DecimalBigIntStringSchema,
  plannedMinor: DecimalBigIntStringSchema.nullable(),
  expectedMinor: DecimalBigIntStringSchema.nullable(),
  overrunMinor: DecimalBigIntStringSchema,
  isOverrun: z.boolean(),
  projectedNetMinor: DecimalBigIntStringSchema.nullable(),
  projectedOverrunMinor: DecimalBigIntStringSchema.nullable(),
});
export type ProjectCategoryOverrunDto = z.infer<
  typeof ProjectCategoryOverrunDtoSchema
>;

export const ProjectTopExpenseDtoSchema = z.strictObject({
  partId: UuidSchema,
  transactionId: UuidSchema.nullable(),
  splitId: UuidSchema.nullable(),
  label: z.string().min(1).max(200),
  categoryId: UuidSchema.nullable(),
  categoryName: z.string().min(1).max(120).nullable(),
  occurredOn: DaySchema,
  originalMinor: DecimalBigIntStringSchema,
  originalCurrency: CurrencySchema,
  projectMinor: DecimalBigIntStringSchema,
  projectCurrency: CurrencySchema,
  baseMinor: DecimalBigIntStringSchema,
  baseCurrency: CurrencySchema,
  projectFxSource: z.string().min(1).max(120).nullable(),
  baseFxSource: z.string().min(1).max(120).nullable(),
});
export type ProjectTopExpenseDto = z.infer<typeof ProjectTopExpenseDtoSchema>;

export const ProjectIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type ProjectIdParamsDto = z.infer<typeof ProjectIdParamsSchema>;

export const ProjectPartIdParamsSchema = z.strictObject({
  id: UuidSchema,
  partId: UuidSchema,
});
export type ProjectPartIdParamsDto = z.infer<typeof ProjectPartIdParamsSchema>;

export const ProjectDocumentIdParamsSchema = z.strictObject({
  id: UuidSchema,
  documentId: UuidSchema,
});
export type ProjectDocumentIdParamsDto = z.infer<
  typeof ProjectDocumentIdParamsSchema
>;

export const ListProjectsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  status: ProjectLifecycleStatusSchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
});
export type ListProjectsQueryDto = z.infer<typeof ListProjectsQuerySchema>;

export const ListProjectsResponseSchema = z.strictObject({
  view: ViewSchema,
  baseCurrency: CurrencySchema,
  projects: z.array(ProjectDtoSchema),
});
export type ListProjectsResponseDto = z.infer<
  typeof ListProjectsResponseSchema
>;

export const CreateProjectBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    name: z.string().trim().min(1).max(120),
    icon: z.string().trim().min(1).max(48).nullable().optional(),
    color: z.string().trim().min(1).max(32).nullable().optional(),
    startsOn: DaySchema.nullable().optional(),
    endsOn: DaySchema.nullable().optional(),
    currency: CurrencySchema.refine(
      (c) => isControlledCurrency(c),
      "Unsupported ISO-4217 currency",
    ),
    budgetMinor: NonNegativeMinorAmountInputSchema,
    status: ProjectLifecycleStatusSchema.optional(),
    assetId: UuidSchema.nullable().optional(),
    excludeTypical: z.boolean().optional(),
    limits: z.array(ProjectLimitInputSchema).max(100).optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.name)) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.startsOn && data.endsOn && data.endsOn < data.startsOn) {
      ctx.addIssue({
        code: "custom",
        path: ["endsOn"],
        message: "endsOn must be on or after startsOn",
      });
    }
    if (data.limits) {
      const seen = new Set<string>();
      for (let i = 0; i < data.limits.length; i += 1) {
        const key = data.limits[i]!.categoryId.toLowerCase();
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: ["limits", i, "categoryId"],
            message: "Duplicate categoryId in project limits",
          });
        }
        seen.add(key);
      }
    }
  });
export type CreateProjectBodyDto = z.infer<typeof CreateProjectBodySchema>;

export const UpdateProjectBodySchema = z
  .strictObject({
    revision: DecimalBigIntStringSchema,
    name: z.string().trim().min(1).max(120).optional(),
    icon: z.string().trim().min(1).max(48).nullable().optional(),
    color: z.string().trim().min(1).max(32).nullable().optional(),
    startsOn: DaySchema.nullable().optional(),
    endsOn: DaySchema.nullable().optional(),
    budgetMinor: NonNegativeMinorAmountInputSchema.optional(),
    status: ProjectLifecycleStatusSchema.optional(),
    assetId: UuidSchema.nullable().optional(),
    excludeTypical: z.boolean().optional(),
    limits: z.array(ProjectLimitInputSchema).max(100).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.name !== undefined && detectCardSecretInText(data.name)) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.startsOn && data.endsOn && data.endsOn < data.startsOn) {
      ctx.addIssue({
        code: "custom",
        path: ["endsOn"],
        message: "endsOn must be on or after startsOn",
      });
    }
    if (data.limits) {
      const seen = new Set<string>();
      for (let i = 0; i < data.limits.length; i += 1) {
        const key = data.limits[i]!.categoryId.toLowerCase();
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: ["limits", i, "categoryId"],
            message: "Duplicate categoryId in project limits",
          });
        }
        seen.add(key);
      }
    }
  });
export type UpdateProjectBodyDto = z.infer<typeof UpdateProjectBodySchema>;

export const ProjectResponseSchema = z.strictObject({
  project: ProjectDtoSchema,
});
export type ProjectResponseDto = z.infer<typeof ProjectResponseSchema>;

export const CreateProjectPartBodySchema = z
  .strictObject({
    partKind: ProjectPartKindSchema,
    transactionId: UuidSchema.optional(),
    splitId: UuidSchema.nullable().optional(),
    categoryId: UuidSchema.nullable().optional(),
    label: z.string().trim().min(1).max(200).nullable().optional(),
    occurredOn: DaySchema.optional(),
    minor: PositiveMinorAmountInputSchema,
    currency: CurrencySchema.refine(
      (c) => isControlledCurrency(c),
      "Unsupported ISO-4217 currency",
    ).optional(),
    projectFx: ProjectFxInputSchema.optional(),
    baseFx: ProjectFxInputSchema.optional(),
    scenarioFx: ProjectScenarioFxInputSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.label && detectCardSecretInText(data.label)) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    const isActual =
      data.partKind === "expense" || data.partKind === "refund";
    if (isActual) {
      if (!data.transactionId) {
        ctx.addIssue({
          code: "custom",
          path: ["transactionId"],
          message: "transactionId is required for actual expense/refund parts",
        });
      }
      if (data.scenarioFx !== undefined && data.scenarioFx !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["scenarioFx"],
          message: "scenarioFx is only allowed on planned/expected parts",
        });
      }
    } else {
      if (data.transactionId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["transactionId"],
          message: "transactionId is forbidden on planned/expected parts",
        });
      }
      if (data.splitId !== undefined && data.splitId !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["splitId"],
          message: "splitId is forbidden on planned/expected parts",
        });
      }
      if (!data.label || data.label.trim().length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["label"],
          message: "label is required for planned/expected parts",
        });
      }
      if (!data.occurredOn) {
        ctx.addIssue({
          code: "custom",
          path: ["occurredOn"],
          message: "occurredOn is required for planned/expected parts",
        });
      }
      if (!data.currency) {
        ctx.addIssue({
          code: "custom",
          path: ["currency"],
          message: "currency is required for planned/expected parts",
        });
      }
      if (data.projectFx !== undefined || data.baseFx !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["scenarioFx"],
          message: "Use scenarioFx rather than historical projectFx/baseFx for planned parts",
        });
      }
    }
  });
export type CreateProjectPartBodyDto = z.infer<
  typeof CreateProjectPartBodySchema
>;

export const UpdateProjectPartBodySchema = z
  .strictObject({
    revision: DecimalBigIntStringSchema,
    label: z.string().trim().min(1).max(200).optional(),
    occurredOn: DaySchema.optional(),
    minor: PositiveMinorAmountInputSchema.optional(),
    currency: CurrencySchema.refine(
      (c) => isControlledCurrency(c),
      "Unsupported ISO-4217 currency",
    ).optional(),
    categoryId: UuidSchema.nullable().optional(),
    scenarioFx: ProjectScenarioFxInputSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.label !== undefined && detectCardSecretInText(data.label)) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type UpdateProjectPartBodyDto = z.infer<
  typeof UpdateProjectPartBodySchema
>;

export const ProjectPartResponseSchema = z.strictObject({
  part: ProjectPartDtoSchema,
});
export type ProjectPartResponseDto = z.infer<typeof ProjectPartResponseSchema>;

export const AttachProjectDocumentBodySchema = z.strictObject({
  documentId: UuidSchema,
});
export type AttachProjectDocumentBodyDto = z.infer<
  typeof AttachProjectDocumentBodySchema
>;

export const ProjectDocumentResponseSchema = z.strictObject({
  document: ProjectDocumentDtoSchema,
});
export type ProjectDocumentResponseDto = z.infer<
  typeof ProjectDocumentResponseSchema
>;

export const ProjectStatusQuerySchema = z.strictObject({
  asOf: DaySchema.optional(),
});
export type ProjectStatusQueryDto = z.infer<typeof ProjectStatusQuerySchema>;

export const ProjectStatusResponseSchema = z.strictObject({
  project: ProjectDtoSchema,
  report: ProjectStatusReportDtoSchema,
  actualSummary: ProjectActualSummaryDtoSchema,
  linkedPersonalReceivablesMinor: DecimalBigIntStringSchema,
  categoryOverruns: z.array(ProjectCategoryOverrunDtoSchema),
  topExpenses: z.array(ProjectTopExpenseDtoSchema),
  limits: z.array(ProjectLimitDtoSchema),
  parts: z.array(ProjectPartDtoSchema),
  documents: z.array(ProjectDocumentDtoSchema),
});
export type ProjectStatusResponseDto = z.infer<
  typeof ProjectStatusResponseSchema
>;

export const TypicalSpendQuerySchema = z
  .strictObject({
    view: ViewSchema.optional(),
    from: DaySchema,
    to: DaySchema,
  })
  .superRefine((data, ctx) => {
    if (data.from >= data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "to must be strictly after from",
      });
    }
  });
export type TypicalSpendQueryDto = z.infer<typeof TypicalSpendQuerySchema>;

export const TypicalSpendReportDtoSchema = z.strictObject({
  value: DecimalBigIntStringSchema.nullable(),
  period: ProjectReportPeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string().min(1).max(256)),
  sources: z.array(ProjectCalculationSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string().min(1).max(512)),
});
export type TypicalSpendReportDto = z.infer<typeof TypicalSpendReportDtoSchema>;

export const TypicalSpendResponseSchema = z.strictObject({
  view: ViewSchema,
  period: ProjectReportPeriodDtoSchema,
  baseCurrency: CurrencySchema,
  withoutExcludedProjects: TypicalSpendReportDtoSchema,
  withProjects: TypicalSpendReportDtoSchema,
  excludedProjectsDeltaMinor: DecimalBigIntStringSchema.nullable(),
});
export type TypicalSpendResponseDto = z.infer<
  typeof TypicalSpendResponseSchema
>;

// =============================================================================
// M3v2-23: Personal Loans, Shared Expenses & Local Pseudonyms (`personal_loans`)
// =============================================================================

export const PersonalLoanKindSchema = z.enum(PERSONAL_LOAN_KINDS);
export type PersonalLoanKindDto = z.infer<typeof PersonalLoanKindSchema>;

export const PersonalLoanSplitModeSchema = z.enum(PERSONAL_LOAN_SPLIT_MODES);
export type PersonalLoanSplitModeDto = z.infer<
  typeof PersonalLoanSplitModeSchema
>;

export const PersonalSettlementKindSchema = z.enum(PERSONAL_SETTLEMENT_KINDS);
export type PersonalSettlementKindDto = z.infer<
  typeof PersonalSettlementKindSchema
>;

export const PersonalSettlementSurplusActionSchema = z.enum(
  PERSONAL_SETTLEMENT_SURPLUS_ACTIONS,
);
export type PersonalSettlementSurplusActionDto = z.infer<
  typeof PersonalSettlementSurplusActionSchema
>;

export const PersonalSettlementDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  claimId: UuidSchema,
  counterClaimId: UuidSchema.nullable(),
  kind: PersonalSettlementKindSchema,
  settledOn: DaySchema,
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  settledClaimMinor: DecimalBigIntStringSchema,
  baseMinor: DecimalBigIntStringSchema.nullable(),
  fxSnapshotId: UuidSchema.nullable(),
  fxN: DecimalBigIntStringSchema.nullable(),
  fxD: DecimalBigIntStringSchema.nullable(),
  fxSource: z.string().min(1).max(64).nullable(),
  fxAsOf: DaySchema.nullable(),
  transactionId: UuidSchema.nullable(),
  categoryId: UuidSchema.nullable(),
  surplusAction: PersonalSettlementSurplusActionSchema.nullable(),
  note: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type PersonalSettlementDto = z.infer<typeof PersonalSettlementDtoSchema>;

export const ClaimValuationDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  claimId: UuidSchema,
  asOf: DaySchema,
  recoverableMinor: DecimalBigIntStringSchema,
  note: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ClaimValuationDto = z.infer<typeof ClaimValuationDtoSchema>;

export const LocalPartyDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  alias: z.string().min(1).max(120),
  note: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type LocalPartyDto = z.infer<typeof LocalPartyDtoSchema>;

export const ListLocalPartiesQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
});
export type ListLocalPartiesQueryDto = z.infer<
  typeof ListLocalPartiesQuerySchema
>;

export const ListLocalPartiesResponseSchema = z.strictObject({
  view: ViewSchema,
  parties: z.array(LocalPartyDtoSchema),
});
export type ListLocalPartiesResponseDto = z.infer<
  typeof ListLocalPartiesResponseSchema
>;

export const CreateLocalPartyBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    alias: z.string().trim().min(1).max(120),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.alias)) {
      ctx.addIssue({
        code: "custom",
        path: ["alias"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.note === "string" &&
      data.note.length > 0 &&
      detectCardSecretInText(data.note)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["note"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type CreateLocalPartyBodyDto = z.infer<
  typeof CreateLocalPartyBodySchema
>;

export const LocalPartyResponseSchema = z.strictObject({
  party: LocalPartyDtoSchema,
});
export type LocalPartyResponseDto = z.infer<typeof LocalPartyResponseSchema>;

export const PersonalLoanIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type PersonalLoanIdParamsDto = z.infer<
  typeof PersonalLoanIdParamsSchema
>;

export const PersonalLoanDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  partyId: UuidSchema,
  partyAlias: z.string().min(1).max(120),
  kind: PersonalLoanKindSchema,
  principalMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  dueOn: DaySchema.nullable(),
  transactionId: UuidSchema.nullable(),
  splitId: UuidSchema.nullable(),
  ownMinor: DecimalBigIntStringSchema,
  occurredOn: DaySchema,
  note: z.string().max(500).nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type PersonalLoanDto = z.infer<typeof PersonalLoanDtoSchema>;

export const ClaimBalanceDtoSchema = z.strictObject({
  id: UuidSchema,
  open: MoneyDtoSchema,
  recoverable: MoneyDtoSchema,
});
export type ClaimBalanceDto = z.infer<typeof ClaimBalanceDtoSchema>;

export const PersonalSettlementsReportDtoSchema = z.strictObject({
  value: z.array(ClaimBalanceDtoSchema).nullable(),
  period: ProjectReportPeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string().min(1).max(256)),
  sources: z.array(ProjectCalculationSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string().min(1).max(512)),
});
export type PersonalSettlementsReportDto = z.infer<
  typeof PersonalSettlementsReportDtoSchema
>;

export const PersonalLoanTransactionPerspectiveDtoSchema = z.strictObject({
  transactionId: UuidSchema,
  splitId: UuidSchema.nullable(),
  currency: CurrencySchema,
  bookedOn: DaySchema,
  payee: z.string().max(240),
  cashflowMinor: DecimalBigIntStringSchema,
  ownMinor: DecimalBigIntStringSchema,
  ownStandardMinor: DecimalBigIntStringSchema,
  ownCautiousMinor: DecimalBigIntStringSchema,
  receivableMinor: DecimalBigIntStringSchema,
  payableMinor: DecimalBigIntStringSchema,
  incomeMinor: DecimalBigIntStringSchema,
  claimIds: z.array(UuidSchema),
});
export type PersonalLoanTransactionPerspectiveDto = z.infer<
  typeof PersonalLoanTransactionPerspectiveDtoSchema
>;

export const PersonalLoanCurrencyTotalDtoSchema = z.strictObject({
  currency: CurrencySchema,
  receivableMinor: DecimalBigIntStringSchema,
  payableMinor: DecimalBigIntStringSchema,
  expenseReceivableMinor: DecimalBigIntStringSchema,
  lentMinor: DecimalBigIntStringSchema,
  borrowedMinor: DecimalBigIntStringSchema,
  ownStandardMinor: DecimalBigIntStringSchema,
  ownCautiousMinor: DecimalBigIntStringSchema,
  ownMinor: DecimalBigIntStringSchema,
  openCount: z.number().int().nonnegative(),
});
export type PersonalLoanCurrencyTotalDto = z.infer<
  typeof PersonalLoanCurrencyTotalDtoSchema
>;

export const ListPersonalLoansQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
  cautious: z.enum(["true", "false"]).optional(),
  kind: PersonalLoanKindSchema.optional(),
  partyId: UuidSchema.optional(),
});
export type ListPersonalLoansQueryDto = z.infer<
  typeof ListPersonalLoansQuerySchema
>;

export const ListPersonalLoansResponseSchema = z.strictObject({
  view: ViewSchema,
  asOf: DaySchema,
  cautious: z.boolean(),
  baseCurrency: CurrencySchema,
  parties: z.array(LocalPartyDtoSchema),
  claims: z.array(PersonalLoanDtoSchema),
  settlements: z.array(PersonalSettlementDtoSchema),
  valuations: z.array(ClaimValuationDtoSchema),
  report: PersonalSettlementsReportDtoSchema,
  perspectives: z.array(PersonalLoanTransactionPerspectiveDtoSchema),
  totalsByCurrency: z.array(PersonalLoanCurrencyTotalDtoSchema),
});
export type ListPersonalLoansResponseDto = z.infer<
  typeof ListPersonalLoansResponseSchema
>;

export const PersonalLoanParticipantInputSchema = z
  .strictObject({
    partyId: UuidSchema.optional(),
    partyAlias: z.string().trim().min(1).max(120).optional(),
    weight: PositiveMinorAmountInputSchema.optional(),
    exactMinor: PositiveMinorAmountInputSchema.optional(),
    dueOn: DaySchema.nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.partyId && !data.partyAlias) {
      ctx.addIssue({
        code: "custom",
        path: ["partyAlias"],
        message: "Each participant requires either partyId or partyAlias",
      });
    }
    if (data.partyAlias && detectCardSecretInText(data.partyAlias)) {
      ctx.addIssue({
        code: "custom",
        path: ["partyAlias"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.note === "string" &&
      data.note.length > 0 &&
      detectCardSecretInText(data.note)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["note"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type PersonalLoanParticipantInputDto = z.infer<
  typeof PersonalLoanParticipantInputSchema
>;

export const CreatePersonalLoanBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    kind: PersonalLoanKindSchema,
    partyId: UuidSchema.optional(),
    partyAlias: z.string().trim().min(1).max(120).optional(),
    principalMinor: PositiveMinorAmountInputSchema.optional(),
    ownMinor: NonNegativeMinorAmountInputSchema.optional(),
    currency: CurrencySchema.refine(
      (c) => isControlledCurrency(c),
      "Unsupported ISO-4217 currency",
    ).optional(),
    dueOn: DaySchema.nullable().optional(),
    occurredOn: DaySchema.optional(),
    transactionId: UuidSchema.nullable().optional(),
    splitId: UuidSchema.nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
    splitMode: PersonalLoanSplitModeSchema.optional(),
    totalMinor: PositiveMinorAmountInputSchema.optional(),
    includeOwnShare: z.boolean().optional(),
    ownWeight: NonNegativeMinorAmountInputSchema.optional(),
    ownExactMinor: NonNegativeMinorAmountInputSchema.optional(),
    participants: z
      .array(PersonalLoanParticipantInputSchema)
      .min(1)
      .max(50)
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.partyAlias && detectCardSecretInText(data.partyAlias)) {
      ctx.addIssue({
        code: "custom",
        path: ["partyAlias"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (
      typeof data.note === "string" &&
      data.note.length > 0 &&
      detectCardSecretInText(data.note)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["note"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.splitId && !data.transactionId) {
      ctx.addIssue({
        code: "custom",
        path: ["transactionId"],
        message: "splitId requires transactionId",
      });
    }
    if (data.kind !== "expense") {
      if (data.ownMinor !== undefined && data.ownMinor !== "0") {
        ctx.addIssue({
          code: "custom",
          path: ["ownMinor"],
          message: "ownMinor must be 0 for lent and borrowed claims",
        });
      }
      if (data.includeOwnShare === true) {
        ctx.addIssue({
          code: "custom",
          path: ["includeOwnShare"],
          message: "includeOwnShare is only valid for shared expense claims",
        });
      }
      if (data.ownExactMinor !== undefined && data.ownExactMinor !== "0") {
        ctx.addIssue({
          code: "custom",
          path: ["ownExactMinor"],
          message: "ownExactMinor is only valid for shared expense claims",
        });
      }
    }

    const isBatch = data.participants !== undefined;
    if (!isBatch) {
      if (!data.partyId && !data.partyAlias) {
        ctx.addIssue({
          code: "custom",
          path: ["partyAlias"],
          message: "Either partyId or partyAlias is required",
        });
      }
      if (!data.principalMinor) {
        ctx.addIssue({
          code: "custom",
          path: ["principalMinor"],
          message: "principalMinor is required for single-claim creation",
        });
      }
    } else {
      if (data.partyId || data.partyAlias || data.principalMinor) {
        ctx.addIssue({
          code: "custom",
          path: ["participants"],
          message:
            "Do not mix top-level partyId/partyAlias/principalMinor with participants array",
        });
      }
      const mode = data.splitMode ?? "equal";
      if (mode === "percentage" || mode === "weight") {
        if (data.includeOwnShare && data.ownWeight === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["ownWeight"],
            message: "ownWeight is required when includeOwnShare is true in percentage/weight mode",
          });
        }
        for (let i = 0; i < data.participants!.length; i += 1) {
          if (data.participants![i]!.weight === undefined) {
            ctx.addIssue({
              code: "custom",
              path: ["participants", i, "weight"],
              message: "weight is required in percentage/weight split mode",
            });
          }
        }
      } else if (mode === "exact") {
        for (let i = 0; i < data.participants!.length; i += 1) {
          if (data.participants![i]!.exactMinor === undefined) {
            ctx.addIssue({
              code: "custom",
              path: ["participants", i, "exactMinor"],
              message: "exactMinor is required in exact split mode",
            });
          }
        }
      }
    }

    if (!data.transactionId) {
      if (!data.currency) {
        ctx.addIssue({
          code: "custom",
          path: ["currency"],
          message: "currency is required when not linked to a transaction",
        });
      }
      if (!data.occurredOn) {
        ctx.addIssue({
          code: "custom",
          path: ["occurredOn"],
          message: "occurredOn is required when not linked to a transaction",
        });
      }
      if (isBatch && !data.totalMinor && (data.splitMode ?? "equal") !== "exact") {
        ctx.addIssue({
          code: "custom",
          path: ["totalMinor"],
          message: "totalMinor is required for unlinked batch splits",
        });
      }
    }
  });
export type CreatePersonalLoanBodyDto = z.infer<
  typeof CreatePersonalLoanBodySchema
>;

export const CreatePersonalLoanResponseSchema = z.strictObject({
  claims: z.array(PersonalLoanDtoSchema).min(1),
  parties: z.array(LocalPartyDtoSchema),
  perspective: PersonalLoanTransactionPerspectiveDtoSchema.nullable(),
});
export type CreatePersonalLoanResponseDto = z.infer<
  typeof CreatePersonalLoanResponseSchema
>;

// =============================================================================
// M3v2-24: Personal Debt Settlements, Offsets, Write-offs, Valuations & M2 Share
// =============================================================================

export const PersonalSettlementQuoteInputSchema = z.strictObject({
  instrument: z.string().trim().min(3).max(32),
  currency: CurrencySchema,
  n: z
    .string()
    .regex(/^[1-9]\d{0,77}$/, "Expected strictly positive integer string"),
  d: z
    .string()
    .regex(/^[1-9]\d{0,77}$/, "Expected strictly positive integer string"),
  at: InstantSchema,
  source: z.string().trim().min(1).max(64),
  basis: QuoteBasisSchema,
});
export type PersonalSettlementQuoteInputDto = z.infer<
  typeof PersonalSettlementQuoteInputSchema
>;

export const PersonalSettlementSurplusDecisionSchema = z.strictObject({
  action: PersonalSettlementSurplusActionSchema,
});
export type PersonalSettlementSurplusDecisionDto = z.infer<
  typeof PersonalSettlementSurplusDecisionSchema
>;

export const PersonalSettlementEntryInputSchema = z
  .strictObject({
    day: DaySchema,
    kind: PersonalSettlementKindSchema,
    claimId: UuidSchema,
    amountMinor: PositiveMinorAmountInputSchema,
    currency: CurrencySchema,
    transactionId: UuidSchema.nullable().optional(),
    counterClaimId: UuidSchema.nullable().optional(),
    cashAccountId: UuidSchema.nullable().optional(),
    categoryId: UuidSchema.nullable().optional(),
    fx: PersonalSettlementQuoteInputSchema.nullable().optional(),
    surplusDecision: PersonalSettlementSurplusDecisionSchema.nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (
      typeof data.note === "string" &&
      data.note.length > 0 &&
      detectCardSecretInText(data.note)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["note"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.kind === "bank") {
      if (!data.transactionId) {
        ctx.addIssue({
          code: "custom",
          path: ["transactionId"],
          message: "transactionId is required for bank settlements",
        });
      }
      if (data.counterClaimId) {
        ctx.addIssue({
          code: "custom",
          path: ["counterClaimId"],
          message: "counterClaimId is forbidden for bank settlements",
        });
      }
      if (data.categoryId) {
        ctx.addIssue({
          code: "custom",
          path: ["categoryId"],
          message: "categoryId is only allowed for write_off settlements",
        });
      }
    } else if (data.kind === "cash") {
      if (data.counterClaimId) {
        ctx.addIssue({
          code: "custom",
          path: ["counterClaimId"],
          message: "counterClaimId is forbidden for cash settlements",
        });
      }
      if (data.categoryId) {
        ctx.addIssue({
          code: "custom",
          path: ["categoryId"],
          message: "categoryId is only allowed for write_off settlements",
        });
      }
    } else if (data.kind === "offset") {
      if (!data.counterClaimId) {
        ctx.addIssue({
          code: "custom",
          path: ["counterClaimId"],
          message: "counterClaimId is required for offset settlements",
        });
      } else if (
        data.counterClaimId.toLowerCase() === data.claimId.toLowerCase()
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["counterClaimId"],
          message: "counterClaimId must differ from claimId",
        });
      }
      if (data.transactionId) {
        ctx.addIssue({
          code: "custom",
          path: ["transactionId"],
          message: "transactionId is forbidden for offset settlements",
        });
      }
      if (data.categoryId) {
        ctx.addIssue({
          code: "custom",
          path: ["categoryId"],
          message: "categoryId is only allowed for write_off settlements",
        });
      }
      if (data.surplusDecision) {
        ctx.addIssue({
          code: "custom",
          path: ["surplusDecision"],
          message:
            "surplusDecision is only allowed for bank and cash settlements",
        });
      }
    } else if (data.kind === "write_off") {
      if (data.transactionId) {
        ctx.addIssue({
          code: "custom",
          path: ["transactionId"],
          message: "transactionId is forbidden for write_off settlements",
        });
      }
      if (data.counterClaimId) {
        ctx.addIssue({
          code: "custom",
          path: ["counterClaimId"],
          message: "counterClaimId is forbidden for write_off settlements",
        });
      }
      if (data.fx) {
        ctx.addIssue({
          code: "custom",
          path: ["fx"],
          message: "fx is forbidden for write_off settlements",
        });
      }
      if (data.surplusDecision) {
        ctx.addIssue({
          code: "custom",
          path: ["surplusDecision"],
          message:
            "surplusDecision is only allowed for bank and cash settlements",
        });
      }
    }
  });
export type PersonalSettlementEntryInputDto = z.infer<
  typeof PersonalSettlementEntryInputSchema
>;

export const CreatePersonalLoanSettlementsBodySchema = z.strictObject({
  entries: z.array(PersonalSettlementEntryInputSchema).min(1).max(100),
});
export type CreatePersonalLoanSettlementsBodyDto = z.infer<
  typeof CreatePersonalLoanSettlementsBodySchema
>;

export const CreatePersonalLoanSettlementsResponseSchema = z.strictObject({
  settlements: z.array(PersonalSettlementDtoSchema).min(1),
  balances: z.array(ClaimBalanceDtoSchema).min(1),
  createdCashTransactionId: UuidSchema.nullable(),
  createdSurplusClaimIds: z.array(UuidSchema),
});
export type CreatePersonalLoanSettlementsResponseDto = z.infer<
  typeof CreatePersonalLoanSettlementsResponseSchema
>;

export const UpsertClaimValuationBodySchema = z
  .strictObject({
    asOf: DaySchema,
    recoverableMinor: NonNegativeMinorAmountInputSchema,
    note: z.string().trim().max(500).nullable().optional(),
    expectedRevision: PositiveRevisionInputSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (
      typeof data.note === "string" &&
      data.note.length > 0 &&
      detectCardSecretInText(data.note)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["note"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type UpsertClaimValuationBodyDto = z.infer<
  typeof UpsertClaimValuationBodySchema
>;

export const UpsertClaimValuationResponseSchema = z.strictObject({
  valuation: ClaimValuationDtoSchema,
  balance: ClaimBalanceDtoSchema,
});
export type UpsertClaimValuationResponseDto = z.infer<
  typeof UpsertClaimValuationResponseSchema
>;

export const SharePersonalLoanBodySchema = z
  .strictObject({
    label: z.string().trim().min(1).max(240).optional(),
    amountMinor: PositiveMinorAmountInputSchema,
    includeReceipt: z.boolean().optional(),
    sourceDocumentId: UuidSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.label && detectCardSecretInText(data.label)) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.includeReceipt === true && !data.sourceDocumentId) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceDocumentId"],
        message: "sourceDocumentId is required when includeReceipt is true",
      });
    }
    if (data.includeReceipt !== true && data.sourceDocumentId !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["sourceDocumentId"],
        message: "sourceDocumentId requires includeReceipt: true",
      });
    }
  });
export type SharePersonalLoanBodyDto = z.infer<
  typeof SharePersonalLoanBodySchema
>;

export const SharePersonalLoanResponseSchema = z.strictObject({
  shareId: UuidSchema,
  settlement: SharedSettlementItemSchema,
  link: SharedSettlementLinkSchema,
});
export type SharePersonalLoanResponseDto = z.infer<
  typeof SharePersonalLoanResponseSchema
>;

// =============================================================================
// M3v2-25: Contracts, Policies, Notice Windows, Links & Payments
// =============================================================================

export const ContractKindSchema = z.enum(CONTRACT_KINDS);
export type ContractKindDto = z.infer<typeof ContractKindSchema>;

export const ContractNoticeUnitSchema = z.enum(CONTRACT_NOTICE_UNITS);
export type ContractNoticeUnitDto = z.infer<typeof ContractNoticeUnitSchema>;

export const ContractDecisionSchema = z.enum(CONTRACT_DECISIONS);
export type ContractDecisionDto = z.infer<typeof ContractDecisionSchema>;

export const ContractSuggestionSourceSchema = z.enum(
  CONTRACT_SUGGESTION_SOURCES,
);
export type ContractSuggestionSourceDto = z.infer<
  typeof ContractSuggestionSourceSchema
>;

export const ContractPaymentCadenceSchema = z.enum(CONTRACT_PAYMENT_CADENCES);
export type ContractPaymentCadenceDto = z.infer<
  typeof ContractPaymentCadenceSchema
>;

export const ContractReminderKindSchema = z.enum(CONTRACT_REMINDER_KINDS);
export type ContractReminderKindDto = z.infer<
  typeof ContractReminderKindSchema
>;

export const ContractReminderStatusSchema = z.enum(CONTRACT_REMINDER_STATUSES);
export type ContractReminderStatusDto = z.infer<
  typeof ContractReminderStatusSchema
>;

export const ContractCalculationMethodSchema = z.enum(
  CONTRACT_CALCULATION_METHODS,
);
export type ContractCalculationMethodDto = z.infer<
  typeof ContractCalculationMethodSchema
>;

export const ContractIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type ContractIdParamsDto = z.infer<typeof ContractIdParamsSchema>;

export const ContractPaymentIdParamsSchema = z.strictObject({
  id: UuidSchema,
  paymentId: UuidSchema,
});
export type ContractPaymentIdParamsDto = z.infer<
  typeof ContractPaymentIdParamsSchema
>;

export const ContractReminderIdParamsSchema = z.strictObject({
  id: UuidSchema,
  reminderId: UuidSchema,
});
export type ContractReminderIdParamsDto = z.infer<
  typeof ContractReminderIdParamsSchema
>;

export const ContractLinkedDocumentDtoSchema = z.strictObject({
  id: UuidSchema,
  docType: DocumentTypeSchema,
  vendorName: z.string().max(200).nullable(),
  originalFilename: z.string().max(255).nullable(),
});
export type ContractLinkedDocumentDto = z.infer<
  typeof ContractLinkedDocumentDtoSchema
>;

export const ContractLinkedAssetDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string().min(1).max(160),
  assetKind: PropertyAssetKindSchema,
});
export type ContractLinkedAssetDto = z.infer<
  typeof ContractLinkedAssetDtoSchema
>;

export const ContractLinkedAccountDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string().min(1).max(160),
  currency: CurrencySchema,
});
export type ContractLinkedAccountDto = z.infer<
  typeof ContractLinkedAccountDtoSchema
>;

export const ContractLinkedSubscriptionDtoSchema = z.strictObject({
  id: UuidSchema,
  label: z.string().min(1).max(160),
  payee: SubscriptionPayeeSchema,
  status: SubscriptionStatusSchema,
});
export type ContractLinkedSubscriptionDto = z.infer<
  typeof ContractLinkedSubscriptionDtoSchema
>;

export const ContractPaymentDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  contractId: UuidSchema,
  scheduledFlowId: UuidSchema.nullable(),
  subscriptionId: UuidSchema.nullable(),
  label: z.string().min(1).max(160),
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  cadence: ContractPaymentCadenceSchema,
  startsOn: DaySchema,
  endsOn: DaySchema.nullable(),
  nextDueOn: DaySchema,
  obligationEndsOn: DaySchema.nullable(),
  active: z.boolean(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ContractPaymentDto = z.infer<typeof ContractPaymentDtoSchema>;

export const ContractReminderDtoSchema = z.strictObject({
  id: UuidSchema,
  contractId: UuidSchema,
  contractRevision: DecimalBigIntStringSchema,
  windowKey: z.string().min(1).max(120),
  kind: ContractReminderKindSchema,
  offsetDays: z.number().int().min(0).max(365),
  targetDay: DaySchema,
  remindOn: DaySchema,
  status: ContractReminderStatusSchema,
  sentAt: InstantSchema.nullable(),
  cancelledAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ContractReminderDto = z.infer<typeof ContractReminderDtoSchema>;

export const ContractDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(160),
  provider: z.string().max(160).nullable(),
  policyNumber: z.string().max(80).nullable(),
  kind: ContractKindSchema,
  startsOn: DaySchema,
  endsOn: DaySchema.nullable(),
  autoRenew: z.boolean(),
  renewalMinor: DecimalBigIntStringSchema.nullable(),
  renewalCurrency: CurrencySchema.nullable(),
  noticeOpens: DaySchema.nullable(),
  noticeCount: z.number().int().min(1).max(3650).nullable(),
  noticeUnit: ContractNoticeUnitSchema,
  noticeOverride: DaySchema.nullable(),
  noticeDeadline: DaySchema.nullable(),
  calculationMethod: ContractCalculationMethodSchema,
  noticeSentOn: DaySchema.nullable(),
  noticeConfirmedOn: DaySchema.nullable(),
  decision: ContractDecisionSchema,
  verified: z.boolean(),
  suggestionSource: ContractSuggestionSourceSchema.nullable(),
  reminderOpenOffsets: z.array(z.number().int().min(0).max(365)).max(12),
  reminderLastOffsets: z.array(z.number().int().min(0).max(365)).max(12),
  documentId: UuidSchema.nullable(),
  assetId: UuidSchema.nullable(),
  accountId: UuidSchema.nullable(),
  subscriptionId: UuidSchema.nullable(),
  document: ContractLinkedDocumentDtoSchema.nullable(),
  asset: ContractLinkedAssetDtoSchema.nullable(),
  account: ContractLinkedAccountDtoSchema.nullable(),
  subscription: ContractLinkedSubscriptionDtoSchema.nullable(),
  notes: z.string().max(1000).nullable(),
  payments: z.array(ContractPaymentDtoSchema),
  reminders: z.array(ContractReminderDtoSchema),
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ContractDto = z.infer<typeof ContractDtoSchema>;

export const ContractDeadlineDtoSchema = z.strictObject({
  id: UuidSchema,
  opens: DaySchema,
  last: DaySchema.nullable(),
  renewal: MoneyDtoSchema.nullable(),
});
export type ContractDeadlineDto = z.infer<typeof ContractDeadlineDtoSchema>;

export const ContractDeadlinesReportDtoSchema = z.strictObject({
  value: z.array(ContractDeadlineDtoSchema).nullable(),
  period: ProjectReportPeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string().min(1).max(256)),
  sources: z.array(ProjectCalculationSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string().min(1).max(512)),
});
export type ContractDeadlinesReportDto = z.infer<
  typeof ContractDeadlinesReportDtoSchema
>;

export const ContractDeadlineItemDtoSchema = z.strictObject({
  contractId: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string().min(1).max(160),
  provider: z.string().max(160).nullable(),
  policyNumber: z.string().max(80).nullable(),
  kind: ContractKindSchema,
  startsOn: DaySchema,
  endsOn: DaySchema.nullable(),
  autoRenew: z.boolean(),
  opens: DaySchema,
  last: DaySchema.nullable(),
  calculationMethod: ContractCalculationMethodSchema,
  noticeUnit: ContractNoticeUnitSchema,
  noticeCount: z.number().int().min(1).max(3650).nullable(),
  noticeOverride: DaySchema.nullable(),
  renewal: MoneyDtoSchema.nullable(),
  decision: ContractDecisionSchema,
  noticeSentOn: DaySchema.nullable(),
  noticeConfirmedOn: DaySchema.nullable(),
  verified: z.boolean(),
  suggestionSource: ContractSuggestionSourceSchema.nullable(),
  document: ContractLinkedDocumentDtoSchema.nullable(),
  asset: ContractLinkedAssetDtoSchema.nullable(),
  account: ContractLinkedAccountDtoSchema.nullable(),
  subscription: ContractLinkedSubscriptionDtoSchema.nullable(),
  revision: DecimalBigIntStringSchema,
});
export type ContractDeadlineItemDto = z.infer<
  typeof ContractDeadlineItemDtoSchema
>;

export const ListContractsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  kind: ContractKindSchema.optional(),
  assetId: UuidSchema.optional(),
  includeArchived: z.enum(["true", "false"]).optional(),
});
export type ListContractsQueryDto = z.infer<typeof ListContractsQuerySchema>;

export const ListContractsResponseSchema = z.strictObject({
  view: ViewSchema,
  baseCurrency: CurrencySchema,
  canWrite: z.boolean(),
  contracts: z.array(ContractDtoSchema),
});
export type ListContractsResponseDto = z.infer<
  typeof ListContractsResponseSchema
>;

export const ContractDeadlinesQuerySchema = z
  .strictObject({
    view: ViewSchema.optional(),
    from: DaySchema.optional(),
    to: DaySchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from >= data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Query 'to' must strictly follow 'from' ([from, to))",
      });
    }
  });
export type ContractDeadlinesQueryDto = z.infer<
  typeof ContractDeadlinesQuerySchema
>;

export const ContractDeadlinesResponseSchema = z.strictObject({
  view: ViewSchema,
  report: ContractDeadlinesReportDtoSchema,
  items: z.array(ContractDeadlineItemDtoSchema),
});
export type ContractDeadlinesResponseDto = z.infer<
  typeof ContractDeadlinesResponseSchema
>;

export const CreateContractPaymentBodySchema = z
  .strictObject({
    label: z.string().trim().min(1).max(160),
    amountMinor: PositiveMinorAmountInputSchema,
    currency: CurrencySchema.refine(
      (c) => isControlledCurrency(c),
      "Unsupported ISO-4217 currency",
    ),
    cadence: ContractPaymentCadenceSchema,
    startsOn: DaySchema,
    endsOn: DaySchema.nullable().optional(),
    nextDueOn: DaySchema,
    obligationEndsOn: DaySchema.nullable().optional(),
    scheduledFlowId: UuidSchema.nullable().optional(),
    subscriptionId: UuidSchema.nullable().optional(),
    active: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (detectCardSecretInText(data.label) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
    if (data.scheduledFlowId && data.subscriptionId) {
      ctx.addIssue({
        code: "custom",
        path: ["scheduledFlowId"],
        message: "Cannot link both scheduledFlowId and subscriptionId on the same contract payment",
      });
    }
    if (data.endsOn && data.endsOn < data.startsOn) {
      ctx.addIssue({
        code: "custom",
        path: ["endsOn"],
        message: "endsOn cannot precede startsOn",
      });
    }
    if (data.nextDueOn < data.startsOn) {
      ctx.addIssue({
        code: "custom",
        path: ["nextDueOn"],
        message: "nextDueOn cannot precede startsOn",
      });
    }
    if (data.obligationEndsOn && data.obligationEndsOn < data.startsOn) {
      ctx.addIssue({
        code: "custom",
        path: ["obligationEndsOn"],
        message: "obligationEndsOn cannot precede startsOn",
      });
    }
  });
export type CreateContractPaymentBodyDto = z.infer<
  typeof CreateContractPaymentBodySchema
>;

export const ContractPaymentResponseSchema = z.strictObject({
  payment: ContractPaymentDtoSchema,
});
export type ContractPaymentResponseDto = z.infer<
  typeof ContractPaymentResponseSchema
>;

export const CreateContractBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    name: z.string().trim().min(1).max(160),
    provider: z.string().trim().min(1).max(160).nullable().optional(),
    policyNumber: z.string().trim().min(1).max(80).nullable().optional(),
    kind: ContractKindSchema,
    startsOn: DaySchema,
    endsOn: DaySchema.nullable().optional(),
    autoRenew: z.boolean().optional(),
    renewalMinor: PositiveMinorAmountInputSchema.nullable().optional(),
    renewalCurrency: CurrencySchema.refine(
      (c) => isControlledCurrency(c),
      "Unsupported ISO-4217 currency",
    )
      .nullable()
      .optional(),
    noticeOpens: DaySchema.nullable().optional(),
    noticeCount: z.number().int().min(1).max(3650).nullable().optional(),
    noticeUnit: ContractNoticeUnitSchema.optional(),
    noticeOverride: DaySchema.nullable().optional(),
    noticeSentOn: DaySchema.nullable().optional(),
    noticeConfirmedOn: DaySchema.nullable().optional(),
    decision: ContractDecisionSchema.optional(),
    verified: z.boolean().optional(),
    suggestionSource: ContractSuggestionSourceSchema.nullable().optional(),
    documentId: UuidSchema.nullable().optional(),
    assetId: UuidSchema.nullable().optional(),
    accountId: UuidSchema.nullable().optional(),
    subscriptionId: UuidSchema.nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    payments: z.array(CreateContractPaymentBodySchema).max(20).optional(),
  })
  .superRefine((data, ctx) => {
    for (const [field, value] of [
      ["name", data.name],
      ["provider", data.provider],
      ["policyNumber", data.policyNumber],
      ["notes", data.notes],
    ] as const) {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        detectCardSecretInText(value) !== null
      ) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "Card secrets are forbidden",
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      }
    }
    const hasRenewalAmt =
      data.renewalMinor !== undefined && data.renewalMinor !== null;
    const hasRenewalCcy =
      data.renewalCurrency !== undefined && data.renewalCurrency !== null;
    if (hasRenewalAmt !== hasRenewalCcy) {
      ctx.addIssue({
        code: "custom",
        path: ["renewalCurrency"],
        message: "renewalMinor and renewalCurrency must be provided together",
      });
    }
  });
export type CreateContractBodyDto = z.infer<typeof CreateContractBodySchema>;

export const UpdateContractBodySchema = z
  .strictObject({
    expectedRevision: PositiveRevisionInputSchema.optional(),
    name: z.string().trim().min(1).max(160).optional(),
    provider: z.string().trim().min(1).max(160).nullable().optional(),
    policyNumber: z.string().trim().min(1).max(80).nullable().optional(),
    kind: ContractKindSchema.optional(),
    startsOn: DaySchema.optional(),
    endsOn: DaySchema.nullable().optional(),
    autoRenew: z.boolean().optional(),
    renewalMinor: PositiveMinorAmountInputSchema.nullable().optional(),
    renewalCurrency: CurrencySchema.refine(
      (c) => isControlledCurrency(c),
      "Unsupported ISO-4217 currency",
    )
      .nullable()
      .optional(),
    noticeOpens: DaySchema.nullable().optional(),
    noticeCount: z.number().int().min(1).max(3650).nullable().optional(),
    noticeUnit: ContractNoticeUnitSchema.optional(),
    noticeOverride: DaySchema.nullable().optional(),
    noticeSentOn: DaySchema.nullable().optional(),
    noticeConfirmedOn: DaySchema.nullable().optional(),
    decision: ContractDecisionSchema.optional(),
    verified: z.boolean().optional(),
    suggestionSource: ContractSuggestionSourceSchema.nullable().optional(),
    documentId: UuidSchema.nullable().optional(),
    assetId: UuidSchema.nullable().optional(),
    accountId: UuidSchema.nullable().optional(),
    subscriptionId: UuidSchema.nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    for (const [field, value] of [
      ["name", data.name],
      ["provider", data.provider],
      ["policyNumber", data.policyNumber],
      ["notes", data.notes],
    ] as const) {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        detectCardSecretInText(value) !== null
      ) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "Card secrets are forbidden",
          params: { errorCode: "CARD_SECRET_FORBIDDEN" },
        });
      }
    }
  });
export type UpdateContractBodyDto = z.infer<typeof UpdateContractBodySchema>;

export const ContractResponseSchema = z.strictObject({
  contract: ContractDtoSchema,
});
export type ContractResponseDto = z.infer<typeof ContractResponseSchema>;

export const UpdateContractRemindersBodySchema = z.strictObject({
  expectedRevision: PositiveRevisionInputSchema.optional(),
  openOffsets: z.array(z.number().int().min(0).max(365)).max(12),
  lastOffsets: z.array(z.number().int().min(0).max(365)).max(12),
});
export type UpdateContractRemindersBodyDto = z.infer<
  typeof UpdateContractRemindersBodySchema
>;

// =============================================================================
// M3v2-27: Unified Asset Cost Allocations & Evidence Links
// =============================================================================

export const AssetCostKindSchema = z.enum(ASSET_COST_KINDS);
export type AssetCostKindDto = z.infer<typeof AssetCostKindSchema>;

export const AssetCostPartInputSchema = z.strictObject({
  assetId: UuidSchema,
  splitId: UuidSchema.nullable().optional().default(null),
  minor: PositiveMinorAmountInputSchema,
  kind: AssetCostKindSchema,
});
export type AssetCostPartInputDto = z.infer<typeof AssetCostPartInputSchema>;

export const GetTransactionAssetPartsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
});
export type GetTransactionAssetPartsQueryDto = z.infer<
  typeof GetTransactionAssetPartsQuerySchema
>;

export const PutTransactionAssetPartsBodySchema = z.strictObject({
  revision: PositiveRevisionInputSchema,
  parts: z.array(AssetCostPartInputSchema).max(200),
});
export type PutTransactionAssetPartsBodyDto = z.infer<
  typeof PutTransactionAssetPartsBodySchema
>;

export const AssetCostPartDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  assetId: UuidSchema,
  assetName: z.string().min(1).max(120),
  assetKind: PropertyAssetKindSchema,
  transactionId: UuidSchema,
  splitId: UuidSchema.nullable(),
  minor: DecimalBigIntStringSchema,
  kind: AssetCostKindSchema,
  bookedOn: DaySchema,
  currency: CurrencySchema,
  payee: z.string().max(240),
  title: z.string().max(512),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type AssetCostPartDto = z.infer<typeof AssetCostPartDtoSchema>;

export const TransactionAssetSplitSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  position: z.number().int().min(0),
  amountMinor: DecimalBigIntStringSchema,
  note: z.string().max(240).nullable(),
});
export type TransactionAssetSplitSummaryDto = z.infer<
  typeof TransactionAssetSplitSummaryDtoSchema
>;

export const TransactionAssetSourceSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  scopeId: UuidSchema,
  bookedOn: DaySchema,
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  payee: z.string().max(240),
  title: z.string().max(512),
  status: TransactionStatusSchema,
  splits: z.array(TransactionAssetSplitSummaryDtoSchema),
});
export type TransactionAssetSourceSummaryDto = z.infer<
  typeof TransactionAssetSourceSummaryDtoSchema
>;

export const TransactionAssetPartsResponseSchema = z.strictObject({
  transactionId: UuidSchema,
  transactionRevision: DecimalBigIntStringSchema,
  totalAllocatedMinor: DecimalBigIntStringSchema,
  transaction: TransactionAssetSourceSummaryDtoSchema,
  parts: z.array(AssetCostPartDtoSchema),
});
export type TransactionAssetPartsResponseDto = z.infer<
  typeof TransactionAssetPartsResponseSchema
>;

export const GetAssetCostsQuerySchema = z
  .strictObject({
    from: DaySchema.optional(),
    to: DaySchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from >= data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Half-open period requires from strictly before to",
      });
    }
  });
export type GetAssetCostsQueryDto = z.infer<typeof GetAssetCostsQuerySchema>;

export const AssetCostCurrencyTotalDtoSchema = z.strictObject({
  currency: CurrencySchema,
  totalMinor: DecimalBigIntStringSchema,
  count: z.number().int().min(1),
});
export type AssetCostCurrencyTotalDto = z.infer<
  typeof AssetCostCurrencyTotalDtoSchema
>;

export const AssetCostKindSummaryDtoSchema = z.strictObject({
  currency: CurrencySchema,
  kind: AssetCostKindSchema,
  totalMinor: DecimalBigIntStringSchema,
  count: z.number().int().min(1),
});
export type AssetCostKindSummaryDto = z.infer<
  typeof AssetCostKindSummaryDtoSchema
>;

export const AssetEvidenceDocumentDtoSchema = z.strictObject({
  id: UuidSchema,
  docType: DocumentTypeSchema,
  vendorName: z.string().max(200).nullable(),
  originalFilename: z.string().max(255).nullable(),
  capturedOn: DaySchema.nullable(),
  currency: CurrencySchema.nullable(),
  totalMinor: DecimalBigIntStringSchema.nullable(),
  warrantyUntil: DaySchema.nullable(),
  statutoryWarrantyUntil: DaySchema.nullable(),
  revision: DecimalBigIntStringSchema,
});
export type AssetEvidenceDocumentDto = z.infer<
  typeof AssetEvidenceDocumentDtoSchema
>;

export const AssetEvidenceReceiptItemDtoSchema = z.strictObject({
  id: UuidSchema,
  documentId: UuidSchema,
  lineNo: z.number().int().min(1),
  label: z.string().min(1).max(200),
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema.nullable(),
  revision: DecimalBigIntStringSchema,
});
export type AssetEvidenceReceiptItemDto = z.infer<
  typeof AssetEvidenceReceiptItemDtoSchema
>;

export const AssetEvidenceWarrantyAlertDtoSchema = z.strictObject({
  id: UuidSchema,
  documentId: UuidSchema,
  warrantyKind: DocumentWarrantyKindSchema,
  dueOn: DaySchema,
  windowDays: DocumentWarrantyAlertWindowSchema,
  status: DocumentWarrantyAlertStatusSchema,
});
export type AssetEvidenceWarrantyAlertDto = z.infer<
  typeof AssetEvidenceWarrantyAlertDtoSchema
>;

export const AssetEvidenceScheduledFlowDtoSchema = z.strictObject({
  id: UuidSchema,
  label: z.string().min(1).max(120),
  kind: ScheduledFlowKindSchema,
  amountMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  cadence: ScheduledFlowCadenceSchema,
  startOn: DaySchema,
  endOn: DaySchema.nullable(),
  status: ScheduledFlowStatusSchema,
  revision: DecimalBigIntStringSchema,
});
export type AssetEvidenceScheduledFlowDto = z.infer<
  typeof AssetEvidenceScheduledFlowDtoSchema
>;

export const AssetEvidenceContractDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string().min(1).max(160),
  provider: z.string().max(160).nullable(),
  kind: ContractKindSchema,
  startsOn: DaySchema,
  endsOn: DaySchema.nullable(),
  renewalMinor: DecimalBigIntStringSchema.nullable(),
  renewalCurrency: CurrencySchema.nullable(),
  decision: ContractDecisionSchema,
});
export type AssetEvidenceContractDto = z.infer<
  typeof AssetEvidenceContractDtoSchema
>;

export const AssetEvidenceProjectDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string().min(1).max(120),
  currency: CurrencySchema,
  budgetMinor: DecimalBigIntStringSchema,
  status: ProjectLifecycleStatusSchema,
  excludeTypical: z.boolean(),
});
export type AssetEvidenceProjectDto = z.infer<
  typeof AssetEvidenceProjectDtoSchema
>;

export const AssetEvidenceLoanDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string().min(1).max(120),
  lender: z.string().max(120).nullable(),
  loanKind: LoanKindSchema,
  currency: CurrencySchema,
  currentBalanceMinor: DecimalBigIntStringSchema,
  scheduledPaymentMinor: DecimalBigIntStringSchema,
  closedAt: InstantSchema.nullable(),
});
export type AssetEvidenceLoanDto = z.infer<typeof AssetEvidenceLoanDtoSchema>;

export const AssetCostsResponseSchema = z.strictObject({
  propertyId: UuidSchema,
  assetKind: PropertyAssetKindSchema,
  name: z.string().min(1).max(120),
  currency: CurrencySchema,
  acquiredOn: DaySchema,
  disposedOn: DaySchema.nullable(),
  period: z.strictObject({
    from: DaySchema.nullable(),
    to: DaySchema.nullable(),
  }),
  totalCostMinor: DecimalBigIntStringSchema.nullable(),
  totalsByCurrency: z.array(AssetCostCurrencyTotalDtoSchema),
  byKind: z.array(AssetCostKindSummaryDtoSchema),
  costParts: z.array(AssetCostPartDtoSchema),
  evidence: z.strictObject({
    documents: z.array(AssetEvidenceDocumentDtoSchema),
    receiptItems: z.array(AssetEvidenceReceiptItemDtoSchema),
    warrantyAlerts: z.array(AssetEvidenceWarrantyAlertDtoSchema),
    scheduledFlows: z.array(AssetEvidenceScheduledFlowDtoSchema),
    contracts: z.array(AssetEvidenceContractDtoSchema),
    projects: z.array(AssetEvidenceProjectDtoSchema),
    loans: z.array(AssetEvidenceLoanDtoSchema),
  }),
});
export type AssetCostsResponseDto = z.infer<typeof AssetCostsResponseSchema>;

export const AssignAssetLinkBodySchema = z.strictObject({
  assetId: UuidSchema.nullable(),
  revision: PositiveRevisionInputSchema,
});
export type AssignAssetLinkBodyDto = z.infer<typeof AssignAssetLinkBodySchema>;

export const DocumentItemIdParamsSchema = z.strictObject({
  id: UuidSchema,
  itemId: UuidSchema,
});
export type DocumentItemIdParamsDto = z.infer<typeof DocumentItemIdParamsSchema>;

export const ReceiptItemResponseSchema = z.strictObject({
  item: ReceiptItemDtoSchema,
  documentRevision: DecimalBigIntStringSchema,
});
export type ReceiptItemResponseDto = z.infer<typeof ReceiptItemResponseSchema>;

// =============================================================================
// M3v2-28: Vehicle Refueling & Purchased EV Energy Log
// =============================================================================

export const EnergyCarrierSchema = z.enum(ENERGY_CARRIERS);
export type EnergyCarrierDto = z.infer<typeof EnergyCarrierSchema>;

export const EnergyMetricKindSchema = z.enum([
  "fuel_consumption_per_100km",
  "energy_purchased_per_100km",
]);
export type EnergyMetricKindDto = z.infer<typeof EnergyMetricKindSchema>;

export const EnergyRejectedFragmentReasonSchema = z.enum([
  "missing_opening_full",
  "missing_closing_full",
  "odometer_decrease",
  "odometer_unrecovered",
  "non_positive_distance",
  "meter_reset",
]);
export type EnergyRejectedFragmentReasonDto = z.infer<
  typeof EnergyRejectedFragmentReasonSchema
>;

export const VehicleEnergyEntryIdParamsSchema = z.strictObject({
  id: UuidSchema,
  entryId: UuidSchema,
});
export type VehicleEnergyEntryIdParamsDto = z.infer<
  typeof VehicleEnergyEntryIdParamsSchema
>;

export const GetVehicleEnergyQuerySchema = z
  .strictObject({
    from: DaySchema.optional(),
    to: DaySchema.optional(),
    carrier: EnergyCarrierSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from >= data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Half-open period requires from strictly before to",
      });
    }
  });
export type GetVehicleEnergyQueryDto = z.infer<
  typeof GetVehicleEnergyQuerySchema
>;

export const DeleteVehicleEnergyQuerySchema = z.strictObject({
  revision: PositiveRevisionInputSchema,
});
export type DeleteVehicleEnergyQueryDto = z.infer<
  typeof DeleteVehicleEnergyQuerySchema
>;

export const CreateVehicleEnergyBodySchema = z.strictObject({
  day: DaySchema,
  odometerKm: NonNegativeMinorAmountInputSchema,
  carrier: EnergyCarrierSchema,
  quantityAtoms: PositiveNumeric78StringSchema,
  quantityScale: z.number().int().min(0).max(MAX_ENERGY_QUANTITY_SCALE),
  fullFill: z.boolean(),
  meterReset: z.boolean().optional().default(false),
  transactionId: UuidSchema,
  splitId: UuidSchema.nullable().optional().default(null),
  costMinor: PositiveMinorAmountInputSchema,
  currency: AccountCurrencyInputSchema,
});
export type CreateVehicleEnergyBodyDto = z.infer<
  typeof CreateVehicleEnergyBodySchema
>;

export const UpdateVehicleEnergyBodySchema = z.strictObject({
  revision: PositiveRevisionInputSchema,
  day: DaySchema.optional(),
  odometerKm: NonNegativeMinorAmountInputSchema.optional(),
  carrier: EnergyCarrierSchema.optional(),
  quantityAtoms: PositiveNumeric78StringSchema.optional(),
  quantityScale: z
    .number()
    .int()
    .min(0)
    .max(MAX_ENERGY_QUANTITY_SCALE)
    .optional(),
  fullFill: z.boolean().optional(),
  meterReset: z.boolean().optional(),
  splitId: UuidSchema.nullable().optional(),
  costMinor: PositiveMinorAmountInputSchema.optional(),
  currency: AccountCurrencyInputSchema.optional(),
});
export type UpdateVehicleEnergyBodyDto = z.infer<
  typeof UpdateVehicleEnergyBodySchema
>;

export const VehicleEnergyEntryDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  assetId: UuidSchema,
  day: DaySchema,
  odometerKm: DecimalBigIntStringSchema,
  carrier: EnergyCarrierSchema,
  quantity: QtyDtoSchema,
  fullFill: z.boolean(),
  meterReset: z.boolean(),
  transactionId: UuidSchema,
  splitId: UuidSchema.nullable(),
  cost: MoneyDtoSchema,
  unitPrice: DerivedPositiveRatioDtoSchema,
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type VehicleEnergyEntryDto = z.infer<typeof VehicleEnergyEntryDtoSchema>;

export const VehicleEnergyEntryResponseSchema = z.strictObject({
  entry: VehicleEnergyEntryDtoSchema,
});
export type VehicleEnergyEntryResponseDto = z.infer<
  typeof VehicleEnergyEntryResponseSchema
>;

export const VehicleEnergyCycleDtoSchema = z.strictObject({
  startDay: DaySchema,
  endDay: DaySchema,
  startKm: DecimalBigIntStringSchema,
  endKm: DecimalBigIntStringSchema,
  distanceKm: DecimalBigIntStringSchema,
  quantity: QtyDtoSchema,
  ratePer100Km: DerivedPositiveRatioDtoSchema,
  entryIds: z.array(UuidSchema),
});
export type VehicleEnergyCycleDto = z.infer<typeof VehicleEnergyCycleDtoSchema>;

export const VehicleEnergyRejectedFragmentDtoSchema = z.strictObject({
  reason: EnergyRejectedFragmentReasonSchema,
  startDay: DaySchema,
  endDay: DaySchema,
  startKm: DecimalBigIntStringSchema,
  endKm: DecimalBigIntStringSchema,
  entryIds: z.array(UuidSchema),
});
export type VehicleEnergyRejectedFragmentDto = z.infer<
  typeof VehicleEnergyRejectedFragmentDtoSchema
>;

export const VehicleEnergyUnitPriceSummaryDtoSchema = z.strictObject({
  currency: CurrencySchema,
  weightedUnitPrice: DerivedPositiveRatioDtoSchema,
  totalCostMinor: DecimalBigIntStringSchema,
  totalQuantity: QtyDtoSchema,
  count: z.number().int().min(1),
});
export type VehicleEnergyUnitPriceSummaryDto = z.infer<
  typeof VehicleEnergyUnitPriceSummaryDtoSchema
>;

export const VehicleEnergyCarrierSummaryDtoSchema = z.strictObject({
  carrier: EnergyCarrierSchema,
  metricKind: EnergyMetricKindSchema,
  ratePer100Km: DerivedPositiveRatioDtoSchema.nullable(),
  validCycleCount: z.number().int().min(0),
  totalDistanceKm: DecimalBigIntStringSchema,
  totalQuantity: QtyDtoSchema.nullable(),
  cycles: z.array(VehicleEnergyCycleDtoSchema),
  rejectedFragments: z.array(VehicleEnergyRejectedFragmentDtoSchema),
  incompleteData: z.boolean(),
  entryCount: z.number().int().min(0),
  unitPricesByCurrency: z.array(VehicleEnergyUnitPriceSummaryDtoSchema),
});
export type VehicleEnergyCarrierSummaryDto = z.infer<
  typeof VehicleEnergyCarrierSummaryDtoSchema
>;

export const VehicleEnergyResponseSchema = z.strictObject({
  assetId: UuidSchema,
  assetName: z.string().min(1).max(120),
  currency: CurrencySchema,
  acquiredOn: DaySchema,
  disposedOn: DaySchema.nullable(),
  period: z.strictObject({
    from: DaySchema.nullable(),
    to: DaySchema.nullable(),
  }),
  entries: z.array(VehicleEnergyEntryDtoSchema),
  carriers: z.strictObject({
    fuel: VehicleEnergyCarrierSummaryDtoSchema,
    electric: VehicleEnergyCarrierSummaryDtoSchema,
  }),
});
export type VehicleEnergyResponseDto = z.infer<
  typeof VehicleEnergyResponseSchema
>;

// =============================================================================
// M3v2-29: Vehicle Cash Outflows, Financing & Economic TCO
// =============================================================================

export const VehicleTcoCategorySchema = z.enum(VEHICLE_TCO_CATEGORIES);
export type VehicleTcoCategoryDto = z.infer<typeof VehicleTcoCategorySchema>;

export const VehicleTcoCategoryGroupSchema = z.enum(["operating", "financing"]);
export type VehicleTcoCategoryGroupDto = z.infer<
  typeof VehicleTcoCategoryGroupSchema
>;

export const VehicleTcoValuationSourceSchema = z.enum([
  "acquisition",
  "appraisal",
  "disposal",
]);
export type VehicleTcoValuationSourceDto = z.infer<
  typeof VehicleTcoValuationSourceSchema
>;

export const VehicleDeadlineCategorySchema = z.enum([
  "insurance",
  "inspection",
  "service",
  "loan",
  "contract",
  "other",
]);
export type VehicleDeadlineCategoryDto = z.infer<
  typeof VehicleDeadlineCategorySchema
>;

export const GetVehicleTcoQuerySchema = z
  .strictObject({
    from: DaySchema.optional(),
    to: DaySchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from >= data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Half-open period requires from strictly before to",
      });
    }
  });
export type GetVehicleTcoQueryDto = z.infer<typeof GetVehicleTcoQuerySchema>;

export const VehicleTcoValueDtoSchema = z.strictObject({
  cash: DecimalBigIntStringSchema,
  operating: DecimalBigIntStringSchema,
  financing: DecimalBigIntStringSchema,
  valueChange: DecimalBigIntStringSchema.nullable(),
  economic: DecimalBigIntStringSchema.nullable(),
  perKm: SignedRatioDtoSchema.nullable(),
});
export type VehicleTcoValueDto = z.infer<typeof VehicleTcoValueDtoSchema>;

export const VehicleTcoNullableValueDtoSchema = z.strictObject({
  cash: DecimalBigIntStringSchema.nullable(),
  operating: DecimalBigIntStringSchema.nullable(),
  financing: DecimalBigIntStringSchema.nullable(),
  valueChange: DecimalBigIntStringSchema.nullable(),
  economic: DecimalBigIntStringSchema.nullable(),
  perKm: SignedRatioDtoSchema.nullable(),
});
export type VehicleTcoNullableValueDto = z.infer<
  typeof VehicleTcoNullableValueDtoSchema
>;

export const VehicleTcoReportDtoSchema = z.strictObject({
  value: VehicleTcoValueDtoSchema.nullable(),
  period: PeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string().min(1).max(160)),
  sources: z.array(CalculationReportSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string().min(1).max(320)),
});
export type VehicleTcoReportDto = z.infer<typeof VehicleTcoReportDtoSchema>;

export const VehicleTcoWithoutAppreciationDtoSchema = z.strictObject({
  economicMinor: DecimalBigIntStringSchema.nullable(),
  perKm: SignedRatioDtoSchema.nullable(),
});
export type VehicleTcoWithoutAppreciationDto = z.infer<
  typeof VehicleTcoWithoutAppreciationDtoSchema
>;

export const VehicleTcoValuationPointDtoSchema = z.strictObject({
  source: VehicleTcoValuationSourceSchema,
  day: DaySchema,
  value: MoneyDtoSchema,
  appraisalId: UuidSchema.nullable(),
});
export type VehicleTcoValuationPointDto = z.infer<
  typeof VehicleTcoValuationPointDtoSchema
>;

export const VehicleTcoLatestAppraisalDtoSchema = z.strictObject({
  id: UuidSchema,
  valuedOn: DaySchema,
  value: MoneyDtoSchema,
  method: AppraisalMethodSchema,
});
export type VehicleTcoLatestAppraisalDto = z.infer<
  typeof VehicleTcoLatestAppraisalDtoSchema
>;

export const VehicleTcoValuationSummaryDtoSchema = z.strictObject({
  acquisitionCost: MoneyDtoSchema,
  disposalProceeds: MoneyDtoSchema.nullable(),
  latestAppraisal: VehicleTcoLatestAppraisalDtoSchema.nullable(),
  startValuation: VehicleTcoValuationPointDtoSchema.nullable(),
  endValuation: VehicleTcoValuationPointDtoSchema.nullable(),
  valueChangeMinor: DecimalBigIntStringSchema.nullable(),
  appreciated: z.boolean(),
});
export type VehicleTcoValuationSummaryDto = z.infer<
  typeof VehicleTcoValuationSummaryDtoSchema
>;

export const VehicleTcoFinancingSummaryDtoSchema = z.strictObject({
  installmentsTotalMinor: DecimalBigIntStringSchema.nullable(),
  loanPrincipalMinor: DecimalBigIntStringSchema.nullable(),
  loanInterestMinor: DecimalBigIntStringSchema.nullable(),
  loanExtraMinor: DecimalBigIntStringSchema.nullable(),
  financingFeesMinor: DecimalBigIntStringSchema.nullable(),
  deduplicatedInstallmentTransactions: z.number().int().min(0),
});
export type VehicleTcoFinancingSummaryDto = z.infer<
  typeof VehicleTcoFinancingSummaryDtoSchema
>;

export const VehicleTcoMileageDtoSchema = z.strictObject({
  distanceKm: DecimalBigIntStringSchema.nullable(),
  startOdometerKm: DecimalBigIntStringSchema.nullable(),
  endOdometerKm: DecimalBigIntStringSchema.nullable(),
  readingCount: z.number().int().min(0),
  hasDecrease: z.boolean(),
  hasReset: z.boolean(),
  incomplete: z.boolean(),
});
export type VehicleTcoMileageDto = z.infer<typeof VehicleTcoMileageDtoSchema>;

export const VehicleTcoEnergyCarrierDtoSchema = z.strictObject({
  carrier: EnergyCarrierSchema,
  metricKind: EnergyMetricKindSchema,
  ratePer100Km: DerivedPositiveRatioDtoSchema.nullable(),
  validCycleCount: z.number().int().min(0),
  totalDistanceKm: DecimalBigIntStringSchema,
  incompleteData: z.boolean(),
  entryCount: z.number().int().min(0),
});
export type VehicleTcoEnergyCarrierDto = z.infer<
  typeof VehicleTcoEnergyCarrierDtoSchema
>;

export const VehicleTcoCategoryBreakdownDtoSchema = z.strictObject({
  category: VehicleTcoCategorySchema,
  group: VehicleTcoCategoryGroupSchema,
  totalMinor: DecimalBigIntStringSchema.nullable(),
  count: z.number().int().min(0),
  fxMissing: z.boolean(),
});
export type VehicleTcoCategoryBreakdownDto = z.infer<
  typeof VehicleTcoCategoryBreakdownDtoSchema
>;

export const VehicleTcoMonthlyBucketDtoSchema = z.strictObject({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  cashMinor: DecimalBigIntStringSchema.nullable(),
  operatingMinor: DecimalBigIntStringSchema.nullable(),
  financingMinor: DecimalBigIntStringSchema.nullable(),
  installmentsTotalMinor: DecimalBigIntStringSchema.nullable(),
  loanPrincipalExtraMinor: DecimalBigIntStringSchema.nullable(),
  fuelMinor: DecimalBigIntStringSchema.nullable(),
  chargingMinor: DecimalBigIntStringSchema.nullable(),
  fxMissing: z.boolean(),
});
export type VehicleTcoMonthlyBucketDto = z.infer<
  typeof VehicleTcoMonthlyBucketDtoSchema
>;

export const VehicleTcoAnnualBucketDtoSchema = z.strictObject({
  year: z.string().regex(/^\d{4}$/),
  cashMinor: DecimalBigIntStringSchema.nullable(),
  operatingMinor: DecimalBigIntStringSchema.nullable(),
  financingMinor: DecimalBigIntStringSchema.nullable(),
  installmentsTotalMinor: DecimalBigIntStringSchema.nullable(),
  loanPrincipalExtraMinor: DecimalBigIntStringSchema.nullable(),
  fuelMinor: DecimalBigIntStringSchema.nullable(),
  chargingMinor: DecimalBigIntStringSchema.nullable(),
  fxMissing: z.boolean(),
});
export type VehicleTcoAnnualBucketDto = z.infer<
  typeof VehicleTcoAnnualBucketDtoSchema
>;

export const VehicleTcoAppliedFxRateDtoSchema = z.strictObject({
  fromCurrency: CurrencySchema,
  toCurrency: CurrencySchema,
  day: DaySchema,
  rate: PositiveRatioDtoSchema,
  source: z.string().min(1).max(64),
  basis: QuoteBasisSchema,
  kind: z.enum(["frozen_snapshot", "historical_fixing"]),
  inverted: z.boolean(),
});
export type VehicleTcoAppliedFxRateDto = z.infer<
  typeof VehicleTcoAppliedFxRateDtoSchema
>;

export const VehicleDeadlineItemDtoSchema = z.strictObject({
  id: z.string().min(1).max(320),
  occurrenceId: UuidSchema.nullable(),
  source: z.string().min(1).max(64),
  sourceId: UuidSchema,
  category: VehicleDeadlineCategorySchema,
  label: z.string().min(1).max(240),
  dueOn: DaySchema,
  noticeOpensOn: DaySchema.nullable(),
  noticeLastOn: DaySchema.nullable(),
  amount: MoneyDtoSchema.nullable(),
  state: DueStateSchema,
  transactionId: UuidSchema.nullable(),
  contractKind: ContractKindSchema.nullable(),
  contractDecision: ContractDecisionSchema.nullable(),
  verified: z.boolean(),
});
export type VehicleDeadlineItemDto = z.infer<
  typeof VehicleDeadlineItemDtoSchema
>;

export const VehicleTcoResponseSchema = z.strictObject({
  assetId: UuidSchema,
  assetName: z.string().min(1).max(120),
  currency: CurrencySchema,
  acquiredOn: DaySchema,
  disposedOn: DaySchema.nullable(),
  requestedPeriod: PeriodDtoSchema,
  clippedPeriod: PeriodDtoSchema.nullable(),
  report: VehicleTcoReportDtoSchema,
  nullableTco: VehicleTcoNullableValueDtoSchema,
  partialTcoMinor: DecimalBigIntStringSchema.nullable(),
  withoutAppreciation: VehicleTcoWithoutAppreciationDtoSchema.nullable(),
  valuation: VehicleTcoValuationSummaryDtoSchema,
  financingSummary: VehicleTcoFinancingSummaryDtoSchema,
  mileage: VehicleTcoMileageDtoSchema,
  energy: z.strictObject({
    fuel: VehicleTcoEnergyCarrierDtoSchema,
    electric: VehicleTcoEnergyCarrierDtoSchema,
  }),
  byCategory: z.array(VehicleTcoCategoryBreakdownDtoSchema),
  monthly: z.array(VehicleTcoMonthlyBucketDtoSchema),
  annual: z.array(VehicleTcoAnnualBucketDtoSchema),
  upcomingDeadlines: z.array(VehicleDeadlineItemDtoSchema),
  closedDeadlines: z.array(VehicleDeadlineItemDtoSchema),
  appliedFxRates: z.array(VehicleTcoAppliedFxRateDtoSchema),
  businessTaxSummary: z
    .strictObject({
      allocationCount: z.number().int().min(0),
      cashflowMinor: DecimalBigIntStringSchema,
      grossMinor: NonNegativeBigIntStringSchema,
      netMinor: NonNegativeBigIntStringSchema,
      vatMinor: NonNegativeBigIntStringSchema,
      deductibleVatMinor: NonNegativeBigIntStringSchema,
      costBaseMinor: NonNegativeBigIntStringSchema,
      kupMinor: NonNegativeBigIntStringSchema,
      economicAfterRecoveredVatMinor: NonNegativeBigIntStringSchema,
      currency: CurrencySchema,
    })
    .nullable(),
});
export type VehicleTcoResponseDto = z.infer<typeof VehicleTcoResponseSchema>;

// =============================================================================
// M3v2-30: Real Estate Property Usage Periods, Ownership Shares & Costs
// =============================================================================

export const PropertyUsageKindSchema = z.enum(PROPERTY_USAGES);
export type PropertyUsageKindDto = z.infer<typeof PropertyUsageKindSchema>;

export const PropertyCostCategorySchema = z.enum(PROPERTY_COST_CATEGORIES);
export type PropertyCostCategoryDto = z.infer<typeof PropertyCostCategorySchema>;

export const PropertyCostCategoryGroupSchema = z.enum([
  "operating",
  "capex",
  "financing",
]);
export type PropertyCostCategoryGroupDto = z.infer<
  typeof PropertyCostCategoryGroupSchema
>;

export const GetPropertyCostsQuerySchema = z
  .strictObject({
    from: DaySchema.optional(),
    to: DaySchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from >= data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Half-open period requires from strictly before to",
      });
    }
  });
export type GetPropertyCostsQueryDto = z.infer<
  typeof GetPropertyCostsQuerySchema
>;

export const PropertyProfileInputSchema = z.strictObject({
  areaMilliM2: PositiveMinorAmountInputSchema.nullable().optional(),
  purchaseFeesMinor: NonNegativeMinorAmountInputSchema.optional(),
  equityMinor: NonNegativeMinorAmountInputSchema.nullable().optional(),
});
export type PropertyProfileInputDto = z.infer<typeof PropertyProfileInputSchema>;

export const PropertyUsagePeriodInputSchema = z
  .strictObject({
    id: UuidSchema.optional(),
    fromDay: DaySchema,
    toDay: DaySchema.nullable(),
    kind: PropertyUsageKindSchema,
  })
  .superRefine((data, ctx) => {
    if (data.toDay !== null && data.toDay <= data.fromDay) {
      ctx.addIssue({
        code: "custom",
        path: ["toDay"],
        message: "Half-open usage period requires toDay strictly after fromDay",
      });
    }
  });
export type PropertyUsagePeriodInputDto = z.infer<
  typeof PropertyUsagePeriodInputSchema
>;

export const PropertyOwnershipPeriodInputSchema = z
  .strictObject({
    id: UuidSchema.optional(),
    fromDay: DaySchema,
    toDay: DaySchema.nullable(),
    shareN: PositiveNumeric78StringSchema,
    shareD: PositiveNumeric78StringSchema,
  })
  .superRefine((data, ctx) => {
    if (data.toDay !== null && data.toDay <= data.fromDay) {
      ctx.addIssue({
        code: "custom",
        path: ["toDay"],
        message: "Half-open ownership period requires toDay strictly after fromDay",
      });
    }
    if (BigInt(data.shareN) > BigInt(data.shareD)) {
      ctx.addIssue({
        code: "custom",
        path: ["shareN"],
        message: "Ownership share must be in (0, 1] (shareN <= shareD)",
      });
    }
  });
export type PropertyOwnershipPeriodInputDto = z.infer<
  typeof PropertyOwnershipPeriodInputSchema
>;

export const PutPropertyUsageBodySchema = z
  .strictObject({
    revision: PositiveRevisionInputSchema,
    profile: PropertyProfileInputSchema.optional(),
    usagePeriods: z.array(PropertyUsagePeriodInputSchema).max(200).optional(),
    ownershipPeriods: z
      .array(PropertyOwnershipPeriodInputSchema)
      .max(200)
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.profile === undefined &&
      data.usagePeriods === undefined &&
      data.ownershipPeriods === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "At least one of profile, usagePeriods, or ownershipPeriods must be provided",
      });
    }
    if (data.usagePeriods) {
      const seen = new Set<string>();
      for (let i = 0; i < data.usagePeriods.length; i += 1) {
        const id = data.usagePeriods[i]?.id?.toLowerCase();
        if (!id) continue;
        if (seen.has(id)) {
          ctx.addIssue({
            code: "custom",
            path: ["usagePeriods", i, "id"],
            message: "Duplicate usage period id",
          });
        }
        seen.add(id);
      }
    }
    if (data.ownershipPeriods) {
      const seen = new Set<string>();
      for (let i = 0; i < data.ownershipPeriods.length; i += 1) {
        const id = data.ownershipPeriods[i]?.id?.toLowerCase();
        if (!id) continue;
        if (seen.has(id)) {
          ctx.addIssue({
            code: "custom",
            path: ["ownershipPeriods", i, "id"],
            message: "Duplicate ownership period id",
          });
        }
        seen.add(id);
      }
    }
  });
export type PutPropertyUsageBodyDto = z.infer<typeof PutPropertyUsageBodySchema>;

export const PropertyProfileDtoSchema = z.strictObject({
  id: UuidSchema.nullable(),
  areaMilliM2: DecimalBigIntStringSchema.nullable(),
  purchaseFeesMinor: DecimalBigIntStringSchema,
  equityMinor: DecimalBigIntStringSchema.nullable(),
  revision: DecimalBigIntStringSchema.nullable(),
});
export type PropertyProfileDto = z.infer<typeof PropertyProfileDtoSchema>;

export const PropertyUsagePeriodDtoSchema = z.strictObject({
  id: UuidSchema,
  fromDay: DaySchema,
  toDay: DaySchema.nullable(),
  kind: PropertyUsageKindSchema,
  revision: DecimalBigIntStringSchema,
});
export type PropertyUsagePeriodDto = z.infer<
  typeof PropertyUsagePeriodDtoSchema
>;

export const PropertyOwnershipPeriodDtoSchema = z.strictObject({
  id: UuidSchema,
  fromDay: DaySchema,
  toDay: DaySchema.nullable(),
  shareN: DecimalBigIntStringSchema,
  shareD: DecimalBigIntStringSchema,
  revision: DecimalBigIntStringSchema,
});
export type PropertyOwnershipPeriodDto = z.infer<
  typeof PropertyOwnershipPeriodDtoSchema
>;

export const PropertyUsageResponseSchema = z.strictObject({
  assetId: UuidSchema,
  propertyRevision: DecimalBigIntStringSchema,
  profile: PropertyProfileDtoSchema,
  usagePeriods: z.array(PropertyUsagePeriodDtoSchema),
  ownershipPeriods: z.array(PropertyOwnershipPeriodDtoSchema),
});
export type PropertyUsageResponseDto = z.infer<
  typeof PropertyUsageResponseSchema
>;

export const PropertyCostsValueDtoSchema = z.strictObject({
  operating: DecimalBigIntStringSchema,
  capex: DecimalBigIntStringSchema,
  perM2: SignedRatioDtoSchema.nullable(),
  debtService: DecimalBigIntStringSchema,
  outstanding: DecimalBigIntStringSchema,
});
export type PropertyCostsValueDto = z.infer<typeof PropertyCostsValueDtoSchema>;

export const PropertyCostsNullableValueDtoSchema = z.strictObject({
  operating: DecimalBigIntStringSchema.nullable(),
  capex: DecimalBigIntStringSchema.nullable(),
  perM2: SignedRatioDtoSchema.nullable(),
  debtService: DecimalBigIntStringSchema.nullable(),
  outstanding: DecimalBigIntStringSchema.nullable(),
});
export type PropertyCostsNullableValueDto = z.infer<
  typeof PropertyCostsNullableValueDtoSchema
>;

export const PropertyCostsReportDtoSchema = z.strictObject({
  value: PropertyCostsValueDtoSchema.nullable(),
  period: PeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string().min(1).max(160)),
  sources: z.array(CalculationReportSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string().min(1).max(240)),
});
export type PropertyCostsReportDto = z.infer<
  typeof PropertyCostsReportDtoSchema
>;

export const PropertyUsageCostTotalsDtoSchema = z.strictObject({
  own: DecimalBigIntStringSchema.nullable(),
  rent: DecimalBigIntStringSchema.nullable(),
  vacant: DecimalBigIntStringSchema.nullable(),
  unassigned: DecimalBigIntStringSchema.nullable(),
});
export type PropertyUsageCostTotalsDto = z.infer<
  typeof PropertyUsageCostTotalsDtoSchema
>;

export const PropertyUsageSummaryDtoSchema = z.strictObject({
  ownDays: z.number().int().min(0),
  rentDays: z.number().int().min(0),
  vacantDays: z.number().int().min(0),
  gapDays: z.number().int().min(0),
  operatingByUsage: PropertyUsageCostTotalsDtoSchema,
  capexByUsage: PropertyUsageCostTotalsDtoSchema,
});
export type PropertyUsageSummaryDto = z.infer<
  typeof PropertyUsageSummaryDtoSchema
>;

export const PropertyCostsFinancingSummaryDtoSchema = z.strictObject({
  installmentsTotalMinor: DecimalBigIntStringSchema.nullable(),
  loanPrincipalMinor: DecimalBigIntStringSchema.nullable(),
  loanInterestMinor: DecimalBigIntStringSchema.nullable(),
  loanExtraMinor: DecimalBigIntStringSchema.nullable(),
  financingFeesMinor: DecimalBigIntStringSchema.nullable(),
  outstandingMinor: DecimalBigIntStringSchema.nullable(),
  activeLoansCount: z.number().int().min(0),
  deduplicatedInstallmentTransactions: z.number().int().min(0),
});
export type PropertyCostsFinancingSummaryDto = z.infer<
  typeof PropertyCostsFinancingSummaryDtoSchema
>;

export const PropertyCostCategoryBreakdownDtoSchema = z.strictObject({
  category: PropertyCostCategorySchema,
  group: PropertyCostCategoryGroupSchema,
  totalMinor: DecimalBigIntStringSchema.nullable(),
  count: z.number().int().min(0),
  fxMissing: z.boolean(),
});
export type PropertyCostCategoryBreakdownDto = z.infer<
  typeof PropertyCostCategoryBreakdownDtoSchema
>;

export const PropertyCostMonthlyBucketDtoSchema = z.strictObject({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  operatingMinor: DecimalBigIntStringSchema.nullable(),
  capexMinor: DecimalBigIntStringSchema.nullable(),
  debtServiceMinor: DecimalBigIntStringSchema.nullable(),
  totalCashMinor: DecimalBigIntStringSchema.nullable(),
  fxMissing: z.boolean(),
});
export type PropertyCostMonthlyBucketDto = z.infer<
  typeof PropertyCostMonthlyBucketDtoSchema
>;

export const PropertyCostAnnualBucketDtoSchema = z.strictObject({
  year: z.string().regex(/^\d{4}$/),
  operatingMinor: DecimalBigIntStringSchema.nullable(),
  capexMinor: DecimalBigIntStringSchema.nullable(),
  debtServiceMinor: DecimalBigIntStringSchema.nullable(),
  totalCashMinor: DecimalBigIntStringSchema.nullable(),
  fxMissing: z.boolean(),
});
export type PropertyCostAnnualBucketDto = z.infer<
  typeof PropertyCostAnnualBucketDtoSchema
>;

export const PropertyLinkedProjectDtoSchema = z.strictObject({
  id: UuidSchema,
  name: z.string().min(1).max(120),
  currency: CurrencySchema,
  budgetMinor: DecimalBigIntStringSchema,
  status: ProjectLifecycleStatusSchema,
  excludeTypical: z.boolean(),
  spentMinor: DecimalBigIntStringSchema,
  remainingMinor: DecimalBigIntStringSchema,
  estimateMinor: DecimalBigIntStringSchema,
});
export type PropertyLinkedProjectDto = z.infer<
  typeof PropertyLinkedProjectDtoSchema
>;

export const PropertyLinkedDocumentDtoSchema = z.strictObject({
  id: UuidSchema,
  docType: z.enum(["receipt", "invoice", "bill"]),
  vendorName: z.string().max(160).nullable(),
  originalFilename: z.string().max(255).nullable(),
  capturedOn: DaySchema.nullable(),
  currency: CurrencySchema.nullable(),
  totalMinor: DecimalBigIntStringSchema.nullable(),
  warrantyUntil: DaySchema.nullable(),
  statutoryWarrantyUntil: DaySchema.nullable(),
});
export type PropertyLinkedDocumentDto = z.infer<
  typeof PropertyLinkedDocumentDtoSchema
>;

export const PropertyLinkedWarrantyDtoSchema = z.strictObject({
  id: UuidSchema,
  documentId: UuidSchema,
  warrantyKind: z.enum(["warranty", "statutory"]),
  dueOn: DaySchema,
  windowDays: z.union([z.literal(30), z.literal(7)]),
  status: z.enum(["active", "acknowledged", "cancelled"]),
});
export type PropertyLinkedWarrantyDto = z.infer<
  typeof PropertyLinkedWarrantyDtoSchema
>;

export const PropertyCostsResponseSchema = z.strictObject({
  assetId: UuidSchema,
  assetName: z.string().min(1).max(120),
  currency: CurrencySchema,
  acquiredOn: DaySchema,
  disposedOn: DaySchema.nullable(),
  propertyRevision: DecimalBigIntStringSchema,
  requestedPeriod: PeriodDtoSchema,
  clippedPeriod: PeriodDtoSchema.nullable(),
  profile: PropertyProfileDtoSchema,
  usagePeriods: z.array(PropertyUsagePeriodDtoSchema),
  ownershipPeriods: z.array(PropertyOwnershipPeriodDtoSchema),
  usageGaps: z.array(PeriodDtoSchema),
  ownershipGaps: z.array(PeriodDtoSchema),
  usageSummary: PropertyUsageSummaryDtoSchema,
  report: PropertyCostsReportDtoSchema,
  nullableCosts: PropertyCostsNullableValueDtoSchema,
  financingSummary: PropertyCostsFinancingSummaryDtoSchema,
  byCategory: z.array(PropertyCostCategoryBreakdownDtoSchema),
  monthly: z.array(PropertyCostMonthlyBucketDtoSchema),
  annual: z.array(PropertyCostAnnualBucketDtoSchema),
  links: z.strictObject({
    projects: z.array(PropertyLinkedProjectDtoSchema),
    documents: z.array(PropertyLinkedDocumentDtoSchema),
    warranties: z.array(PropertyLinkedWarrantyDtoSchema),
  }),
  appliedFxRates: z.array(VehicleTcoAppliedFxRateDtoSchema),
});
export type PropertyCostsResponseDto = z.infer<
  typeof PropertyCostsResponseSchema
>;

// =============================================================================
// M3v2-31: Rental Ledger, Arrears & Refundable Security Deposits
// =============================================================================

export const RENT_RECEIPT_CLASSIFICATIONS = [
  "rent",
  "pass_through",
  "owner_utilities",
] as const;
export type RentReceiptClassificationDto =
  (typeof RENT_RECEIPT_CLASSIFICATIONS)[number];
export const RentReceiptClassificationSchema = z.enum(
  RENT_RECEIPT_CLASSIFICATIONS,
);

export const RENTAL_DEPOSIT_KINDS = [
  "received",
  "refunded",
  "forfeited",
] as const;
export type RentalDepositKindDto = (typeof RENTAL_DEPOSIT_KINDS)[number];
export const RentalDepositKindSchema = z.enum(RENTAL_DEPOSIT_KINDS);

export const CreateRentDueBodySchema = z.strictObject({
  usageId: UuidSchema,
  contractId: UuidSchema.nullable().optional(),
  dueOn: DaySchema,
  minor: PositiveMinorAmountInputSchema,
  currency: AccountCurrencyInputSchema.optional(),
  notes: z.string().trim().min(1).max(500).nullable().optional(),
});
export type CreateRentDueBodyDto = z.infer<typeof CreateRentDueBodySchema>;

export const RentDueRecordDtoSchema = z.strictObject({
  id: UuidSchema,
  assetId: UuidSchema,
  usageId: UuidSchema,
  contractId: UuidSchema.nullable(),
  dueOn: DaySchema,
  minor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  notes: z.string().nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type RentDueRecordDto = z.infer<typeof RentDueRecordDtoSchema>;

export const RentDueOccurrenceSummaryDtoSchema = z.strictObject({
  id: UuidSchema,
  occurrenceKey: z.string().min(1).max(240),
  dueOn: DaySchema,
  amountMinor: DecimalBigIntStringSchema,
  remainingMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  state: DueStateSchema,
  transactionId: UuidSchema.nullable(),
  matchedTransactionId: UuidSchema.nullable(),
  revision: DecimalBigIntStringSchema,
});
export type RentDueOccurrenceSummaryDto = z.infer<
  typeof RentDueOccurrenceSummaryDtoSchema
>;

export const CreateRentDueResponseSchema = z.strictObject({
  due: RentDueRecordDtoSchema,
  occurrence: RentDueOccurrenceSummaryDtoSchema,
});
export type CreateRentDueResponseDto = z.infer<
  typeof CreateRentDueResponseSchema
>;

export const CreateRentReceiptBodySchema = z
  .strictObject({
    dueId: UuidSchema,
    transactionId: UuidSchema,
    splitId: UuidSchema.nullable().optional(),
    minor: PositiveMinorAmountInputSchema,
    classification: RentReceiptClassificationSchema,
    confirmed: z.boolean().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.classification === "rent" && data.confirmed === false) {
      ctx.addIssue({
        code: "custom",
        path: ["confirmed"],
        message: "Rent receipts with classification 'rent' must be confirmed",
      });
    }
  });
export type CreateRentReceiptBodyDto = z.infer<
  typeof CreateRentReceiptBodySchema
>;

export const RentReceiptRecordDtoSchema = z.strictObject({
  id: UuidSchema,
  dueId: UuidSchema,
  transactionId: UuidSchema,
  splitId: UuidSchema.nullable(),
  minor: DecimalBigIntStringSchema,
  classification: RentReceiptClassificationSchema,
  confirmed: z.boolean(),
  bookedOn: DaySchema,
  currency: CurrencySchema,
  payee: z.string(),
  title: z.string(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type RentReceiptRecordDto = z.infer<typeof RentReceiptRecordDtoSchema>;

export const CreateRentReceiptResponseSchema = z.strictObject({
  receipt: RentReceiptRecordDtoSchema,
  dueSummary: z.strictObject({
    dueId: UuidSchema,
    dueMinor: DecimalBigIntStringSchema,
    receivedMinor: DecimalBigIntStringSchema,
    arrearsMinor: DecimalBigIntStringSchema,
    passThroughMinor: DecimalBigIntStringSchema,
    ownerUtilitiesMinor: DecimalBigIntStringSchema,
  }),
  occurrence: RentDueOccurrenceSummaryDtoSchema.nullable(),
});
export type CreateRentReceiptResponseDto = z.infer<
  typeof CreateRentReceiptResponseSchema
>;

export const CreateRentalDepositBodySchema = z
  .strictObject({
    kind: RentalDepositKindSchema,
    day: DaySchema.optional(),
    minor: PositiveMinorAmountInputSchema,
    currency: AccountCurrencyInputSchema.optional(),
    transactionId: UuidSchema.nullable().optional(),
    notes: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.kind === "forfeited") {
      if (data.transactionId !== undefined && data.transactionId !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["transactionId"],
          message: "Forfeited rental deposits must not link a cash transaction",
        });
      }
      if (!data.day) {
        ctx.addIssue({
          code: "custom",
          path: ["day"],
          message: "Field 'day' is required for forfeited rental deposits",
        });
      }
    } else if (!data.transactionId) {
      ctx.addIssue({
        code: "custom",
        path: ["transactionId"],
        message: "Field 'transactionId' is required for received and refunded rental deposits",
      });
    }
  });
export type CreateRentalDepositBodyDto = z.infer<
  typeof CreateRentalDepositBodySchema
>;

export const RentalDepositRecordDtoSchema = z.strictObject({
  id: UuidSchema,
  assetId: UuidSchema,
  transactionId: UuidSchema.nullable(),
  day: DaySchema,
  kind: RentalDepositKindSchema,
  minor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  notes: z.string().nullable(),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type RentalDepositRecordDto = z.infer<
  typeof RentalDepositRecordDtoSchema
>;

export const CreateRentalDepositResponseSchema = z.strictObject({
  deposit: RentalDepositRecordDtoSchema,
  heldBalanceMinor: DecimalBigIntStringSchema,
});
export type CreateRentalDepositResponseDto = z.infer<
  typeof CreateRentalDepositResponseSchema
>;

export const GetRentLedgerQuerySchema = z
  .strictObject({
    from: DaySchema.optional(),
    to: DaySchema.optional(),
    view: ViewSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from >= data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Query parameter 'from' must strictly precede 'to' ([from, to))",
      });
    }
  });
export type GetRentLedgerQueryDto = z.infer<typeof GetRentLedgerQuerySchema>;

export const RentLedgerValueDtoSchema = z.strictObject({
  due: DecimalBigIntStringSchema,
  received: DecimalBigIntStringSchema,
  arrears: DecimalBigIntStringSchema,
  depositLiability: DecimalBigIntStringSchema.nullable(),
  passThrough: DecimalBigIntStringSchema,
});
export type RentLedgerValueDto = z.infer<typeof RentLedgerValueDtoSchema>;

export const RentLedgerReportDtoSchema = z.strictObject({
  value: RentLedgerValueDtoSchema.nullable(),
  period: PeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string()),
  sources: z.array(CalculationReportSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string()),
});
export type RentLedgerReportDto = z.infer<typeof RentLedgerReportDtoSchema>;

export const RentDueWithReceiptsDtoSchema = z.strictObject({
  due: RentDueRecordDtoSchema,
  receivedMinor: DecimalBigIntStringSchema,
  arrearsMinor: DecimalBigIntStringSchema,
  passThroughMinor: DecimalBigIntStringSchema,
  ownerUtilitiesMinor: DecimalBigIntStringSchema,
  occurrence: RentDueOccurrenceSummaryDtoSchema.nullable(),
  receipts: z.array(RentReceiptRecordDtoSchema),
});
export type RentDueWithReceiptsDto = z.infer<
  typeof RentDueWithReceiptsDtoSchema
>;

export const RentDepositHeldByCurrencyDtoSchema = z.strictObject({
  currency: CurrencySchema,
  receivedMinor: DecimalBigIntStringSchema,
  refundedMinor: DecimalBigIntStringSchema,
  forfeitedMinor: DecimalBigIntStringSchema,
  heldMinor: DecimalBigIntStringSchema,
});
export type RentDepositHeldByCurrencyDto = z.infer<
  typeof RentDepositHeldByCurrencyDtoSchema
>;

export const RentLedgerResponseSchema = z.strictObject({
  assetId: UuidSchema,
  assetName: z.string().min(1).max(120),
  currency: CurrencySchema,
  acquiredOn: DaySchema,
  disposedOn: DaySchema.nullable(),
  report: RentLedgerReportDtoSchema,
  ownerUtilitiesMinor: DecimalBigIntStringSchema,
  unconfirmedUtilitiesCount: z.number().int().min(0),
  rentUsagePeriods: z.array(PropertyUsagePeriodDtoSchema),
  dues: z.array(RentDueWithReceiptsDtoSchema),
  deposits: z.array(RentalDepositRecordDtoSchema),
  heldDepositsByCurrency: z.array(RentDepositHeldByCurrencyDtoSchema),
  appliedFxRates: z.array(VehicleTcoAppliedFxRateDtoSchema),
});
export type RentLedgerResponseDto = z.infer<typeof RentLedgerResponseSchema>;

// =============================================================================
// M3v2-32: Polish Rental Flat-Rate Tax (Ryczałt) per Taxpayer & Year
// =============================================================================

export const RENTAL_TAX_ALLOCATION_METHOD =
  "proportional_to_qualified_revenue_largest_remainder" as const;

export const RentalTaxYearParamsSchema = z.strictObject({
  year: z.coerce.number().int().min(2020).max(2100),
});
export type RentalTaxYearParamsDto = z.infer<typeof RentalTaxYearParamsSchema>;

export const GetRentalTaxQuerySchema = z.strictObject({
  verifiedMixedExcessSplit: z.enum(["true", "false"]).optional(),
  verifiedRelatedExcessMinor: NonNegativeMinorAmountInputSchema.optional(),
});
export type GetRentalTaxQueryDto = z.infer<typeof GetRentalTaxQuerySchema>;

const RESERVED_RENTAL_PROPERTY_REF_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const RentalTaxPropertyRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (v) => !RESERVED_RENTAL_PROPERTY_REF_KEYS.has(v),
    "propertyRef cannot be a reserved object key",
  );

export const PutRentalTaxInputItemSchema = z.strictObject({
  propertyRef: RentalTaxPropertyRefSchema,
  day: DaySchema,
  eligibleMinor: PositiveMinorAmountInputSchema,
  related: z.boolean().default(false),
  confirmed: z.boolean().default(false),
  notes: z.string().trim().min(1).max(500).nullable().optional(),
});
export type PutRentalTaxInputItemDto = z.infer<
  typeof PutRentalTaxInputItemSchema
>;

export const PutRentalTaxClassificationItemSchema = z.strictObject({
  propertyRef: RentalTaxPropertyRefSchema,
  related: z.boolean(),
  confirmed: z.boolean(),
});
export type PutRentalTaxClassificationItemDto = z.infer<
  typeof PutRentalTaxClassificationItemSchema
>;

export const PutRentalTaxBodySchema = z
  .strictObject({
    maritalElection: z.boolean(),
    maritalCommunityConfirmed: z.boolean(),
    statementFiledConfirmed: z.boolean(),
    evidence: z.string().trim().min(1).max(500).nullable().optional(),
    expectedRevision: NonNegativeMinorAmountInputSchema,
    verifiedMixedExcessSplit: z.boolean().optional(),
    verifiedRelatedExcessMinor: NonNegativeMinorAmountInputSchema
      .nullable()
      .optional(),
    verifiedRevenueFingerprint: z
      .string()
      .min(1)
      .max(128)
      .nullable()
      .optional(),
    inputs: z.array(PutRentalTaxInputItemSchema).max(500).optional(),
    classifications: z
      .array(PutRentalTaxClassificationItemSchema)
      .max(500)
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.maritalElection) {
      if (!data.maritalCommunityConfirmed) {
        ctx.addIssue({
          code: "custom",
          path: ["maritalCommunityConfirmed"],
          message:
            "Marital community of property must be confirmed to use the 200,000 PLN spousal threshold",
        });
      }
      if (!data.statementFiledConfirmed) {
        ctx.addIssue({
          code: "custom",
          path: ["statementFiledConfirmed"],
          message:
            "Filed written single-spouse taxation statement must be confirmed to use the 200,000 PLN spousal threshold",
        });
      }
    }
    if (
      data.verifiedRelatedExcessMinor !== undefined &&
      data.verifiedRelatedExcessMinor !== null &&
      data.verifiedMixedExcessSplit !== true
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["verifiedMixedExcessSplit"],
        message:
          "verifiedMixedExcessSplit must be true when verifiedRelatedExcessMinor is specified",
      });
    }
    if (
      data.verifiedMixedExcessSplit === true &&
      (!data.verifiedRevenueFingerprint ||
        data.verifiedRevenueFingerprint.trim().length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["verifiedRevenueFingerprint"],
        message:
          "verifiedRevenueFingerprint is required when verifiedMixedExcessSplit is true",
      });
    }
    if (data.classifications) {
      const seen = new Set<string>();
      for (let i = 0; i < data.classifications.length; i += 1) {
        const ref = data.classifications[i]!.propertyRef;
        if (seen.has(ref)) {
          ctx.addIssue({
            code: "custom",
            path: ["classifications", i, "propertyRef"],
            message: `Duplicate propertyRef "${ref}" in classifications`,
          });
        }
        seen.add(ref);
      }
    }
  });
export type PutRentalTaxBodyDto = z.infer<typeof PutRentalTaxBodySchema>;

export const RentalTaxProfileDtoSchema = z.strictObject({
  id: UuidSchema.nullable(),
  year: z.number().int().min(2020).max(2100),
  maritalElection: z.boolean(),
  maritalCommunityConfirmed: z.boolean(),
  statementFiledConfirmed: z.boolean(),
  evidence: z.string().nullable(),
  ruleVersion: z.string().min(1).max(64),
  verifiedMixedExcessSplit: z.boolean(),
  verifiedRelatedExcessMinor: DecimalBigIntStringSchema.nullable(),
  verifiedRevenueFingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  revision: DecimalBigIntStringSchema,
  updatedAt: InstantSchema.nullable(),
});
export type RentalTaxProfileDto = z.infer<typeof RentalTaxProfileDtoSchema>;

export const RentalTaxClassificationRecordDtoSchema = z.strictObject({
  id: UuidSchema,
  year: z.number().int().min(2020).max(2100),
  propertyRef: z.string().min(1).max(120),
  related: z.boolean(),
  confirmed: z.boolean(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type RentalTaxClassificationRecordDto = z.infer<
  typeof RentalTaxClassificationRecordDtoSchema
>;

export const RentalTaxInputRecordDtoSchema = z.strictObject({
  id: UuidSchema,
  year: z.number().int().min(2020).max(2100),
  propertyRef: z.string().min(1).max(120),
  day: DaySchema,
  eligibleMinor: DecimalBigIntStringSchema,
  related: z.boolean(),
  confirmed: z.boolean(),
  notes: z.string().nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type RentalTaxInputRecordDto = z.infer<
  typeof RentalTaxInputRecordDtoSchema
>;

export const RentalTaxByPropertyItemDtoSchema = z.strictObject({
  propertyRef: z.string().min(1).max(120),
  propertyName: z.string().nullable(),
  revenueMinor: DecimalBigIntStringSchema,
  allocatedTaxMinor: DecimalBigIntStringSchema.nullable(),
});
export type RentalTaxByPropertyItemDto = z.infer<
  typeof RentalTaxByPropertyItemDtoSchema
>;

export const RentalTaxValueDtoSchema = z.strictObject({
  tax: DecimalBigIntStringSchema,
  byProperty: z.record(z.string(), DecimalBigIntStringSchema),
});
export type RentalTaxValueDto = z.infer<typeof RentalTaxValueDtoSchema>;

export const RentalTaxReportDtoSchema = z.strictObject({
  value: RentalTaxValueDtoSchema.nullable(),
  period: PeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string()),
  sources: z.array(CalculationReportSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string()),
});
export type RentalTaxReportDto = z.infer<typeof RentalTaxReportDtoSchema>;

export const RentalTaxLegalSourceDtoSchema = z.strictObject({
  title: z.string().min(1).max(200),
  url: z.string().url(),
  updatedOn: DaySchema,
});
export type RentalTaxLegalSourceDto = z.infer<
  typeof RentalTaxLegalSourceDtoSchema
>;

export const RentalTaxResponseSchema = z.strictObject({
  year: z.number().int().min(2020).max(2100),
  currency: CurrencySchema,
  ruleVersion: z.string().min(1).max(64),
  thresholdMinor: DecimalBigIntStringSchema,
  totalQualifiedRevenueMinor: DecimalBigIntStringSchema,
  relatedRevenueMinor: DecimalBigIntStringSchema,
  unrelatedRevenueMinor: DecimalBigIntStringSchema,
  baseRateBps: DecimalBigIntStringSchema,
  excessRateBps: DecimalBigIntStringSchema,
  relatedExcessRateBps: DecimalBigIntStringSchema,
  allocationMethod: z.literal(RENTAL_TAX_ALLOCATION_METHOD),
  currentRevenueFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  profile: RentalTaxProfileDtoSchema,
  inputs: z.array(RentalTaxInputRecordDtoSchema),
  classifications: z.array(RentalTaxClassificationRecordDtoSchema),
  byPropertyBreakdown: z.array(RentalTaxByPropertyItemDtoSchema),
  unconfirmedReceiptsCount: z.number().int().min(0),
  unconfirmedInputsCount: z.number().int().min(0),
  legalSources: z.array(RentalTaxLegalSourceDtoSchema),
  appliedFxRates: z.array(VehicleTcoAppliedFxRateDtoSchema),
  report: RentalTaxReportDtoSchema,
});
export type RentalTaxResponseDto = z.infer<typeof RentalTaxResponseSchema>;

// =============================================================================
// M3v2-33: Rental Economic Performance per Property (NOI, CF, ROI, CoC, XIRR)
// =============================================================================

export const GetRentalPerformanceQuerySchema = z
  .strictObject({
    from: DaySchema.optional(),
    to: DaySchema.optional(),
    view: ViewSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from >= data.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Query parameter 'from' must strictly precede 'to' ([from, to))",
      });
    }
  });
export type GetRentalPerformanceQueryDto = z.infer<
  typeof GetRentalPerformanceQuerySchema
>;

export const RentalResultValueDtoSchema = z.strictObject({
  noi: DecimalBigIntStringSchema,
  cf: DecimalBigIntStringSchema.nullable(),
  roi: SignedRatioDtoSchema.nullable(),
  cashOnCash: SignedRatioDtoSchema.nullable(),
  xirr: SignedRatioDtoSchema.nullable(),
  principal: DecimalBigIntStringSchema,
  valueChange: DecimalBigIntStringSchema.nullable(),
});
export type RentalResultValueDto = z.infer<typeof RentalResultValueDtoSchema>;

export const RentalPerformanceReportDtoSchema = z.strictObject({
  value: RentalResultValueDtoSchema.nullable(),
  period: PeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string()),
  sources: z.array(CalculationReportSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string()),
});
export type RentalPerformanceReportDto = z.infer<
  typeof RentalPerformanceReportDtoSchema
>;

export const RentalPerformanceComponentsDtoSchema = z.strictObject({
  dueMinor: DecimalBigIntStringSchema,
  receivedMinor: DecimalBigIntStringSchema.nullable(),
  operatingMinor: DecimalBigIntStringSchema.nullable(),
  installmentsMinor: DecimalBigIntStringSchema.nullable(),
  financingFeesMinor: DecimalBigIntStringSchema.nullable(),
  capexMinor: DecimalBigIntStringSchema.nullable(),
  cumulativeCapexMinor: DecimalBigIntStringSchema.nullable(),
  taxMinor: DecimalBigIntStringSchema.nullable(),
  principalMinor: DecimalBigIntStringSchema.nullable(),
  acquisitionCostMinor: DecimalBigIntStringSchema,
  purchaseFeesMinor: DecimalBigIntStringSchema,
  costBasisMinor: DecimalBigIntStringSchema.nullable(),
  investedEquityMinor: DecimalBigIntStringSchema.nullable(),
  startDebtMinor: DecimalBigIntStringSchema.nullable(),
  endDebtMinor: DecimalBigIntStringSchema.nullable(),
});
export type RentalPerformanceComponentsDto = z.infer<
  typeof RentalPerformanceComponentsDtoSchema
>;

export const RentalPerformanceValuationPointDtoSchema = z.strictObject({
  source: z.enum(["acquisition", "appraisal", "disposal"]),
  day: DaySchema,
  valueMinor: DecimalBigIntStringSchema,
  appraisalId: UuidSchema.nullable(),
});
export type RentalPerformanceValuationPointDto = z.infer<
  typeof RentalPerformanceValuationPointDtoSchema
>;

export const RentalPerformanceCashFlowDtoSchema = z.strictObject({
  day: DaySchema,
  minor: DecimalBigIntStringSchema,
  kind: z.enum([
    "initial_equity",
    "rent_receipt",
    "operating",
    "capex",
    "financing_fee",
    "installment",
    "tax",
    "terminal_equity",
  ]),
});
export type RentalPerformanceCashFlowDto = z.infer<
  typeof RentalPerformanceCashFlowDtoSchema
>;

export const RentalPerformanceResponseSchema = z.strictObject({
  assetId: UuidSchema,
  assetName: z.string().min(1).max(120),
  currency: CurrencySchema,
  view: ViewSchema,
  taxHiddenInSharedView: z.boolean(),
  acquiredOn: DaySchema,
  disposedOn: DaySchema.nullable(),
  requestedPeriod: PeriodDtoSchema,
  clippedPeriod: PeriodDtoSchema.nullable(),
  isFullYear: z.boolean(),
  fullYearsCount: z.number().int().min(0),
  report: RentalPerformanceReportDtoSchema,
  components: RentalPerformanceComponentsDtoSchema,
  startValuation: RentalPerformanceValuationPointDtoSchema.nullable(),
  endValuation: RentalPerformanceValuationPointDtoSchema.nullable(),
  xirrSchedule: z.array(RentalPerformanceCashFlowDtoSchema),
  appliedFxRates: z.array(VehicleTcoAppliedFxRateDtoSchema),
});
export type RentalPerformanceResponseDto = z.infer<
  typeof RentalPerformanceResponseSchema
>;

// =============================================================================
// M3v2-34: Personal Inflation Level 1 (Fixed Recurring Basket & Energy)
// =============================================================================

export const PersonalInflationSourceKindSchema = z.enum(
  PERSONAL_INFLATION_SOURCE_KINDS,
);
export type PersonalInflationSourceKindDto = z.infer<
  typeof PersonalInflationSourceKindSchema
>;

export const PersonalInflationExclusionReasonSchema = z.enum(
  PERSONAL_INFLATION_EXCLUSION_REASONS,
);
export type PersonalInflationExclusionReasonDto = z.infer<
  typeof PersonalInflationExclusionReasonSchema
>;

export const GetPersonalInflationQuerySchema = z
  .strictObject({
    view: ViewSchema.optional(),
    baseFrom: DaySchema.optional(),
    baseTo: DaySchema.optional(),
    currentFrom: DaySchema.optional(),
    currentTo: DaySchema.optional(),
    level: z.enum(["1", "2"]).optional(),
    includeTotalChange: z.enum(["true", "false"]).optional(),
  })
  .superRefine((data, ctx) => {
    if ((data.baseFrom && !data.baseTo) || (!data.baseFrom && data.baseTo)) {
      ctx.addIssue({
        code: "custom",
        path: ["baseTo"],
        message: "Both baseFrom and baseTo must be provided together",
      });
    }
    if (data.baseFrom && data.baseTo && data.baseFrom >= data.baseTo) {
      ctx.addIssue({
        code: "custom",
        path: ["baseTo"],
        message: "Base period requires baseFrom strictly before baseTo ([from, to))",
      });
    }
    if (
      (data.currentFrom && !data.currentTo) ||
      (!data.currentFrom && data.currentTo)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["currentTo"],
        message: "Both currentFrom and currentTo must be provided together",
      });
    }
    if (
      data.currentFrom &&
      data.currentTo &&
      data.currentFrom >= data.currentTo
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["currentTo"],
        message:
          "Current period requires currentFrom strictly before currentTo ([from, to))",
      });
    }
  });
export type GetPersonalInflationQueryDto = z.infer<
  typeof GetPersonalInflationQuerySchema
>;

export const InflationValueDtoSchema = z.strictObject({
  rate: SignedRatioDtoSchema.nullable(),
  priceDelta: DecimalBigIntStringSchema,
  quantityDelta: DecimalBigIntStringSchema,
  mixDelta: DecimalBigIntStringSchema.nullable(),
  matched: z.number().int().min(0),
  excluded: z.number().int().min(0),
});
export type InflationValueDto = z.infer<typeof InflationValueDtoSchema>;

export const PersonalInflationReportDtoSchema = z.strictObject({
  value: InflationValueDtoSchema.nullable(),
  period: PeriodDtoSchema,
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string().min(1).max(160)),
  sources: z.array(CalculationReportSourceDtoSchema),
  asOf: DaySchema,
  version: z.string().min(1).max(64),
  assumptions: z.array(z.string().min(1).max(320)),
});
export type PersonalInflationReportDto = z.infer<
  typeof PersonalInflationReportDtoSchema
>;

export const PersonalInflationCoverageDtoSchema = z.strictObject({
  matchedCount: z.number().int().min(0),
  excludedCount: z.number().int().min(0),
  baseMatchedSpendMinor: DecimalBigIntStringSchema,
  currentMatchedSpendMinor: DecimalBigIntStringSchema,
  baseTotalSpendMinor: DecimalBigIntStringSchema.nullable(),
  currentTotalSpendMinor: DecimalBigIntStringSchema.nullable(),
  coverageRatio: SignedRatioDtoSchema.nullable(),
});
export type PersonalInflationCoverageDto = z.infer<
  typeof PersonalInflationCoverageDtoSchema
>;

export const PersonalInflationContributionDtoSchema = z.strictObject({
  key: z.string().min(1).max(240),
  label: z.string().min(1).max(240),
  sourceKind: PersonalInflationSourceKindSchema,
  cadence: z.string().min(1).max(32).nullable(),
  unit: z.string().min(1).max(32),
  currency: CurrencySchema,
  calculationCurrency: CurrencySchema,
  sourceCurrency: CurrencySchema,
  basePrice: DerivedPositiveRatioDtoSchema,
  currentPrice: DerivedPositiveRatioDtoSchema,
  baseQty: QtyDtoSchema,
  currentQty: QtyDtoSchema,
  baseSpendMinor: DecimalBigIntStringSchema,
  currentSpendMinor: DecimalBigIntStringSchema,
  priceDeltaMinor: DecimalBigIntStringSchema,
  quantityDeltaMinor: DecimalBigIntStringSchema,
  rate: SignedRatioDtoSchema,
  shrinkflation: z.boolean().optional(),
  basePack: QtyDtoSchema.nullable().optional(),
  currentPack: QtyDtoSchema.nullable().optional(),
  packSizeChangeRatio: SignedRatioDtoSchema.nullable().optional(),
});
export type PersonalInflationContributionDto = z.infer<
  typeof PersonalInflationContributionDtoSchema
>;

export const PersonalInflationExclusionDtoSchema = z.strictObject({
  key: z.string().min(1).max(240),
  label: z.string().min(1).max(240),
  sourceKind: PersonalInflationSourceKindSchema,
  reason: PersonalInflationExclusionReasonSchema,
  detail: z.string().max(240).nullable(),
});
export type PersonalInflationExclusionDto = z.infer<
  typeof PersonalInflationExclusionDtoSchema
>;

export const PersonalInflationSourceRefDtoSchema = z.strictObject({
  id: z.string().min(1).max(240),
  kind: PersonalInflationSourceKindSchema,
  label: z.string().min(1).max(240),
  day: DaySchema,
  version: z.string().min(1).max(64),
});
export type PersonalInflationSourceRefDto = z.infer<
  typeof PersonalInflationSourceRefDtoSchema
>;

export const PersonalInflationBasketSummaryDtoSchema = z.strictObject({
  exists: z.boolean(),
  consentGranted: z.boolean(),
  basketVersion: NonNegativeMinorAmountInputSchema,
  sharedSummaryOptIn: z.boolean(),
  shrinkflationCount: z.number().int().min(0),
});
export type PersonalInflationBasketSummaryDto = z.infer<
  typeof PersonalInflationBasketSummaryDtoSchema
>;

export const PersonalInflationResponseSchema = z.strictObject({
  level: z.union([z.literal(1), z.literal(2)]),
  view: ViewSchema,
  base: PeriodDtoSchema,
  current: PeriodDtoSchema,
  includeTotalChange: z.boolean(),
  report: PersonalInflationReportDtoSchema,
  coverage: PersonalInflationCoverageDtoSchema,
  contributions: z.array(PersonalInflationContributionDtoSchema),
  exclusions: z.array(PersonalInflationExclusionDtoSchema),
  sources: z.array(PersonalInflationSourceRefDtoSchema),
  basket: PersonalInflationBasketSummaryDtoSchema.nullable().optional(),
});
export type PersonalInflationResponseDto = z.infer<
  typeof PersonalInflationResponseSchema
>;

// =============================================================================
// M3v2-35: Personal Inflation Level 2 Consented Receipt Basket & Shrinkflation
// =============================================================================

export const BasketUnitSchema = z.enum(BASKET_UNITS);
export type BasketUnitDto = z.infer<typeof BasketUnitSchema>;

export const PersonalInflationBasketItemInputSchema = z.strictObject({
  receiptItemId: UuidSchema,
  productKey: z.string().trim().min(1).max(120),
  packAtoms: PositiveNumeric78StringSchema,
  packScale: z.number().int().min(0).max(12),
  unit: BasketUnitSchema,
  confirmed: z.boolean().default(false),
  reconfirm: z.boolean().optional(),
});
export type PersonalInflationBasketItemInputDto = z.infer<
  typeof PersonalInflationBasketItemInputSchema
>;

export const PutPersonalInflationBasketBodySchema = z
  .strictObject({
    expectedRevision: NonNegativeMinorAmountInputSchema,
    consentGranted: z.boolean(),
    sharedSummaryOptIn: z.boolean().optional(),
    items: z
      .array(PersonalInflationBasketItemInputSchema)
      .max(500)
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.sharedSummaryOptIn === true && data.consentGranted !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["sharedSummaryOptIn"],
        message: "sharedSummaryOptIn requires consentGranted to be true",
      });
    }
  });
export type PutPersonalInflationBasketBodyDto = z.infer<
  typeof PutPersonalInflationBasketBodySchema
>;

export const PersonalInflationBasketItemDtoSchema = z.strictObject({
  id: UuidSchema,
  receiptItemId: UuidSchema,
  receiptItemScopeId: UuidSchema,
  documentId: UuidSchema,
  documentType: z.enum(["receipt", "invoice"]),
  documentCapturedOn: DaySchema.nullable(),
  documentVendorName: z.string().max(240).nullable(),
  receiptItemLabel: z.string().min(1).max(240),
  receiptItemQuantityMilli: z.number().int().min(1),
  receiptItemAmountMinor: DecimalBigIntStringSchema,
  receiptCurrency: CurrencySchema.nullable(),
  productKey: z.string().min(1).max(120),
  packAtoms: PositiveNumeric78StringSchema,
  packScale: z.number().int().min(0).max(12),
  unit: BasketUnitSchema,
  confirmed: z.boolean(),
  needsReconfirmation: z.boolean(),
  revision: DecimalBigIntStringSchema,
});
export type PersonalInflationBasketItemDto = z.infer<
  typeof PersonalInflationBasketItemDtoSchema
>;

export const PersonalInflationBasketResponseSchema = z.strictObject({
  exists: z.boolean(),
  basketId: UuidSchema.nullable(),
  consentGranted: z.boolean(),
  consentGrantedAt: InstantSchema.nullable(),
  basketVersion: NonNegativeMinorAmountInputSchema,
  sharedSummaryOptIn: z.boolean(),
  revision: NonNegativeMinorAmountInputSchema,
  items: z.array(PersonalInflationBasketItemDtoSchema),
});
export type PersonalInflationBasketResponseDto = z.infer<
  typeof PersonalInflationBasketResponseSchema
>;

export const RevokePersonalInflationConsentResponseSchema = z.strictObject({
  revoked: z.boolean(),
  consentGranted: z.literal(false),
  sharedSummaryOptIn: z.literal(false),
  revision: NonNegativeMinorAmountInputSchema,
});
export type RevokePersonalInflationConsentResponseDto = z.infer<
  typeof RevokePersonalInflationConsentResponseSchema
>;

// =============================================================================
// M3v2-36 · Portfolio Plans & Contribution-Only Rebalancing
// =============================================================================

export const PortfolioPlanObjectiveSchema = z.enum(["squared", "proportional"]);
export type PortfolioPlanObjectiveDto = z.infer<
  typeof PortfolioPlanObjectiveSchema
>;

export const PortfolioPlanAxisSchema = z.enum([
  "asset_class",
  "instrument",
  "currency",
  "region",
]);
export type PortfolioPlanAxisDto = z.infer<typeof PortfolioPlanAxisSchema>;

export const PortfolioPlanIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type PortfolioPlanIdParamsDto = z.infer<
  typeof PortfolioPlanIdParamsSchema
>;

export const ListPortfolioPlansQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
});
export type ListPortfolioPlansQueryDto = z.infer<
  typeof ListPortfolioPlansQuerySchema
>;

export const PlanTargetInputSchema = z.strictObject({
  targetKey: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(160),
  portfolioId: UuidSchema.nullable().optional(),
  instrumentId: UuidSchema.nullable().optional(),
  targetBps: z.number().int().min(0).max(10000),
  lotCostMinor: PositiveMinorAmountInputSchema.optional(),
  feeMinor: NonNegativeMinorAmountInputSchema.optional(),
  feeBps: z.number().int().min(0).max(9999).optional(),
});
export type PlanTargetInputDto = z.infer<typeof PlanTargetInputSchema>;

export const PutPortfolioPlanBodySchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  currency: CurrencySchema,
  visibility: z.enum(["private", "shared"]).optional(),
  objective: PortfolioPlanObjectiveSchema,
  axis: PortfolioPlanAxisSchema,
  assumptions: z.record(z.string(), z.unknown()).optional(),
  portfolioIds: z.array(UuidSchema).max(64).optional(),
  targets: z.array(PlanTargetInputSchema).min(1).max(128),
});
export type PutPortfolioPlanBodyDto = z.infer<
  typeof PutPortfolioPlanBodySchema
>;

export const PlanTargetDtoSchema = z.strictObject({
  id: UuidSchema,
  targetKey: z.string(),
  label: z.string(),
  axis: PortfolioPlanAxisSchema,
  portfolioId: UuidSchema.nullable(),
  instrumentId: UuidSchema.nullable(),
  targetBps: z.number().int().min(0).max(10000),
  lotCostMinor: PositiveMinorAmountInputSchema,
  feeMinor: NonNegativeMinorAmountInputSchema,
  feeBps: z.number().int().min(0).max(9999),
});
export type PlanTargetDto = z.infer<typeof PlanTargetDtoSchema>;

export const PortfolioPlanDtoSchema = z.strictObject({
  id: UuidSchema,
  visibility: z.enum(["private", "shared"]),
  ownerUserId: UuidSchema,
  name: z.string(),
  currency: CurrencySchema,
  objective: PortfolioPlanObjectiveSchema,
  axis: PortfolioPlanAxisSchema,
  version: NonNegativeMinorAmountInputSchema,
  assumptions: z.record(z.string(), z.unknown()),
  portfolioIds: z.array(UuidSchema),
  targets: z.array(PlanTargetDtoSchema),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: NonNegativeMinorAmountInputSchema,
});
export type PortfolioPlanDto = z.infer<typeof PortfolioPlanDtoSchema>;

export const PortfolioPlanResponseSchema = z.strictObject({
  plan: PortfolioPlanDtoSchema,
});
export type PortfolioPlanResponseDto = z.infer<
  typeof PortfolioPlanResponseSchema
>;

export const ListPortfolioPlansResponseSchema = z.strictObject({
  plans: z.array(PortfolioPlanDtoSchema),
});
export type ListPortfolioPlansResponseDto = z.infer<
  typeof ListPortfolioPlansResponseSchema
>;

export const RebalanceTargetInputSchema = z.strictObject({
  id: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(160).optional(),
  currentMinor: NonNegativeMinorAmountInputSchema,
  bps: z.number().int().min(0).max(10000),
  lotCostMinor: PositiveMinorAmountInputSchema.optional(),
  feeMinor: NonNegativeMinorAmountInputSchema.optional(),
  feeBps: z.number().int().min(0).max(9999).optional(),
});
export type RebalanceTargetInputDto = z.infer<
  typeof RebalanceTargetInputSchema
>;

export const RebalanceBodySchema = z.strictObject({
  planId: UuidSchema.optional(),
  cashMinor: NonNegativeMinorAmountInputSchema,
  objective: PortfolioPlanObjectiveSchema.optional(),
  currency: CurrencySchema.optional(),
  targets: z.array(RebalanceTargetInputSchema).min(1).max(128).optional(),
});
export type RebalanceBodyDto = z.infer<typeof RebalanceBodySchema>;

export const RebalanceItemDtoSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  targetBps: z.number().int().min(0).max(10000),
  currentMinor: NonNegativeMinorAmountInputSchema,
  buyMinor: NonNegativeMinorAmountInputSchema,
  feeMinor: NonNegativeMinorAmountInputSchema,
  afterMinor: NonNegativeMinorAmountInputSchema,
  driftMinor: SignedMinorAmountInputSchema,
  beforeBps: z.number().int().min(0).max(10000),
  afterBps: z.number().int().min(0).max(10000),
});
export type RebalanceItemDto = z.infer<typeof RebalanceItemDtoSchema>;

export const RebalanceAllocationDtoSchema = z.strictObject({
  buys: z.array(NonNegativeMinorAmountInputSchema),
  feesMinor: NonNegativeMinorAmountInputSchema,
  unusedMinor: NonNegativeMinorAmountInputSchema,
  drift: z.array(SignedMinorAmountInputSchema),
  extraMinor: NonNegativeMinorAmountInputSchema.nullable(),
  extraUnconstrainedMinor: NonNegativeMinorAmountInputSchema.nullable(),
  extraExplanation: z.string().nullable(),
  approximate: z.boolean(),
  statesExplored: z.number().int().min(0),
});
export type RebalanceAllocationDto = z.infer<
  typeof RebalanceAllocationDtoSchema
>;

export const RebalanceResponseSchema = z.strictObject({
  planId: UuidSchema.nullable(),
  objective: PortfolioPlanObjectiveSchema,
  currency: CurrencySchema,
  cashMinor: NonNegativeMinorAmountInputSchema,
  totalBeforeMinor: NonNegativeMinorAmountInputSchema,
  totalAfterMinor: NonNegativeMinorAmountInputSchema,
  noSalesOnly: z.literal(true),
  noSalesNotice: z.string(),
  allocation: RebalanceAllocationDtoSchema,
  items: z.array(RebalanceItemDtoSchema),
});
export type RebalanceResponseDto = z.infer<typeof RebalanceResponseSchema>;

// =============================================================================
// M3v2-37 · FIRE, Retirement & Liquidity Bridge
// =============================================================================

export const FirePresetSchema = z.enum([
  "base",
  "cautious",
  "optimistic",
  "custom",
  "stress",
]);
export type FirePresetDto = z.infer<typeof FirePresetSchema>;

export const SignedRatioInputSchema = z.strictObject({
  n: SignedMinorAmountInputSchema,
  d: PositiveMinorAmountInputSchema,
});
export type SignedRatioInputDto = z.infer<typeof SignedRatioInputSchema>;

export const PositiveRatioInputSchema = z.strictObject({
  n: PositiveMinorAmountInputSchema,
  d: PositiveMinorAmountInputSchema,
});
export type PositiveRatioInputDto = z.infer<typeof PositiveRatioInputSchema>;

export const FireAccountInputSchema = z.strictObject({
  id: z.string().trim().min(1).max(120).optional(),
  kind: PortfolioTaxWrapperSchema,
  valueMinor: NonNegativeMinorAmountInputSchema,
  availableDay: DaySchema,
});
export type FireAccountInputDto = z.infer<typeof FireAccountInputSchema>;

export const FireMonthInputSchema = z.strictObject({
  incomeMinor: NonNegativeMinorAmountInputSchema,
  expenseMinor: NonNegativeMinorAmountInputSchema,
  debtMinor: NonNegativeMinorAmountInputSchema,
  contributionMinor: NonNegativeMinorAmountInputSchema,
  pensionMinor: NonNegativeMinorAmountInputSchema,
  growth: SignedRatioInputSchema,
  inflation: SignedRatioInputSchema,
  taxMinor: NonNegativeMinorAmountInputSchema,
  feesMinor: NonNegativeMinorAmountInputSchema,
});
export type FireMonthInputDto = z.infer<typeof FireMonthInputSchema>;

export const FireSimulationBodySchema = z.strictObject({
  preset: FirePresetSchema,
  startDay: DaySchema,
  horizonMonths: z.number().int().min(1).max(600),
  currency: CurrencySchema.optional(),
  referenceMonths: z.union([z.literal(12), z.literal(24), z.literal(36)]).optional(),
  includeProjects: z.boolean().optional(),
  rentalMode: z.enum(["none", "income", "sale"]).optional(),
  usePersonalInflation: z.boolean().optional(),
  annualGapMinor: NonNegativeMinorAmountInputSchema,
  withdrawalRate: PositiveRatioInputSchema,
  accounts: z.array(FireAccountInputSchema).max(64),
  months: z.array(FireMonthInputSchema).min(1).max(600),
  stressMonth: z.number().int().min(0).max(599).optional(),
  stressDrop: PositiveRatioInputSchema.optional(),
  presetReturnDelta: SignedRatioInputSchema.optional(),
});
export type FireSimulationBodyDto = z.infer<typeof FireSimulationBodySchema>;

export const FireSimulationResponseSchema = z.strictObject({
  preset: FirePresetSchema,
  currency: CurrencySchema,
  startDay: DaySchema,
  horizonMonths: z.number().int().min(1).max(600),
  ownerOccupiedHomeExcluded: z.literal(true),
  rentalMode: z.enum(["none", "income", "sale"]),
  targetMinor: NonNegativeMinorAmountInputSchema,
  coverage: SignedRatioInputSchema.nullable(),
  goalYear: z.number().int().nullable(),
  extraMonthlyMinor: NonNegativeMinorAmountInputSchema.nullable(),
  bridgeMinor: NonNegativeMinorAmountInputSchema,
  depletionDay: DaySchema.nullable(),
  debtFreeDay: DaySchema.nullable(),
  nominalMinor: z.array(NonNegativeMinorAmountInputSchema),
  realMinor: z.array(NonNegativeMinorAmountInputSchema),
  assumptions: z.array(z.string()),
});
export type FireSimulationResponseDto = z.infer<
  typeof FireSimulationResponseSchema
>;

// =============================================================================
// M3v2-38 · Equal-Budget Instrument Simulator & Break-Even Rate
// =============================================================================

export const ScenarioStrategySchema = z.enum([
  "shorten",
  "reduce",
  "EDO",
  "COI",
  "TOS",
  "taxable_etf",
  "ike_etf",
  "ikze_etf",
  "oki_etf",
]);
export type ScenarioStrategyDto = z.infer<typeof ScenarioStrategySchema>;

export const BudgetPathInputSchema = z.strictObject({
  initialMinor: NonNegativeMinorAmountInputSchema,
  monthlyMinor: z.array(NonNegativeMinorAmountInputSchema).min(1).max(600),
  release: z.enum(["cash", "reinvest"]),
  coupons: z.boolean(),
  benefits: z.boolean(),
});
export type BudgetPathInputDto = z.infer<typeof BudgetPathInputSchema>;

export const CompareScenariosBodySchema = z.strictObject({
  startDay: DaySchema,
  currency: CurrencySchema.optional(),
  loanId: UuidSchema.optional(),
  loanPrincipalMinor: NonNegativeMinorAmountInputSchema.optional(),
  loanRate: SignedRatioInputSchema.optional(),
  loanTermMonths: z.number().int().min(1).max(600).optional(),
  path: BudgetPathInputSchema,
  rate: SignedRatioInputSchema,
  inflation: SignedRatioInputSchema,
  feeBps: z.number().int().min(0).max(9999),
  reference: ScenarioStrategySchema,
  okiQualified: z.boolean().nullable().optional(),
  releaseOn: z.record(ScenarioStrategySchema, DaySchema).optional(),
});
export type CompareScenariosBodyDto = z.infer<
  typeof CompareScenariosBodySchema
>;

export const ScenarioTaxFlowDtoSchema = z.strictObject({
  day: DaySchema,
  kind: z.string(),
  amountMinor: NonNegativeMinorAmountInputSchema,
});
export type ScenarioTaxFlowDto = z.infer<typeof ScenarioTaxFlowDtoSchema>;

export const ScenarioResultDtoSchema = z.strictObject({
  kind: ScenarioStrategySchema,
  paidMinor: NonNegativeMinorAmountInputSchema,
  netMinor: NonNegativeMinorAmountInputSchema,
  realMinor: NonNegativeMinorAmountInputSchema,
  savedInterestMinor: NonNegativeMinorAmountInputSchema,
  taxes: z.array(ScenarioTaxFlowDtoSchema),
  liquidOn: DaySchema.nullable(),
  breakEvenBps: SignedMinorAmountInputSchema.nullable(),
  status: z.enum(["complete", "partial"]),
  gaps: z.array(z.string()),
});
export type ScenarioResultDto = z.infer<typeof ScenarioResultDtoSchema>;

export const CompareScenariosResponseSchema = z.strictObject({
  status: z.enum(["complete", "partial"]),
  currency: CurrencySchema,
  startDay: DaySchema,
  reference: ScenarioStrategySchema,
  noAffiliateRanking: z.literal(true),
  gaps: z.array(z.string()),
  scenarios: z.array(ScenarioResultDtoSchema),
});
export type CompareScenariosResponseDto = z.infer<
  typeof CompareScenariosResponseSchema
>;

// =============================================================================
// M3v2-40 · Private Broker Connections, Consent & Revocation
// =============================================================================

export const BrokerConnectionIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type BrokerConnectionIdParamsDto = z.infer<
  typeof BrokerConnectionIdParamsSchema
>;

export const BrokerConnectionStatusSchema = z.enum([
  "pending",
  "active",
  "paused_drift",
  "revoked",
  "error",
]);
export type BrokerConnectionStatusDto = z.infer<
  typeof BrokerConnectionStatusSchema
>;

export const BrokerAccountDtoSchema = z.strictObject({
  id: UuidSchema,
  remoteRef: z.string(),
  portfolioId: UuidSchema.nullable(),
  active: z.boolean(),
});
export type BrokerAccountDto = z.infer<typeof BrokerAccountDtoSchema>;

export const BrokerConnectionDtoSchema = z.strictObject({
  id: UuidSchema,
  provider: z.string(),
  status: BrokerConnectionStatusSchema,
  checkedAt: InstantSchema.nullable(),
  proofVersion: NonNegativeMinorAmountInputSchema,
  accounts: z.array(BrokerAccountDtoSchema),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: NonNegativeMinorAmountInputSchema,
});
export type BrokerConnectionDto = z.infer<typeof BrokerConnectionDtoSchema>;

export const ListBrokerConnectionsResponseSchema = z.strictObject({
  connections: z.array(BrokerConnectionDtoSchema),
});
export type ListBrokerConnectionsResponseDto = z.infer<
  typeof ListBrokerConnectionsResponseSchema
>;

export const ConnectBrokerBodySchema = z.strictObject({
  provider: z.string().trim().min(1).max(64),
  method: z.enum(["oauth", "report", "api"]),
  secret: z.string().min(1).max(8192),
  accounts: z.array(z.string().trim().min(1).max(160)).min(1).max(64),
});
export type ConnectBrokerBodyDto = z.infer<typeof ConnectBrokerBodySchema>;

export const BrokerConnectionResponseSchema = z.strictObject({
  connection: BrokerConnectionDtoSchema,
});
export type BrokerConnectionResponseDto = z.infer<
  typeof BrokerConnectionResponseSchema
>;

export const BindBrokerAccountsBodySchema = z.strictObject({
  accounts: z
    .array(
      z.strictObject({
        remoteRef: z.string().trim().min(1).max(160),
        portfolioId: UuidSchema.nullable(),
        active: z.boolean(),
      }),
    )
    .min(1)
    .max(64),
});
export type BindBrokerAccountsBodyDto = z.infer<
  typeof BindBrokerAccountsBodySchema
>;

export const DisconnectBrokerResponseSchema = z.strictObject({
  id: UuidSchema,
  status: z.literal("revoked"),
  credentialsDeleted: z.literal(true),
  historyPreserved: z.literal(true),
  manualRevokeRequired: z.boolean(),
  manualRevokeMessage: z.string().nullable(),
});
export type DisconnectBrokerResponseDto = z.infer<
  typeof DisconnectBrokerResponseSchema
>;

export const BrokerCommitBodySchema = z.strictObject({
  digest: z.string().trim().min(16).max(128),
});
export type BrokerCommitBodyDto = z.infer<typeof BrokerCommitBodySchema>;

export const BrokerDiffResponseSchema = z.strictObject({
  digest: z.string(),
  added: z.number().int().min(0),
  linked: z.number().int().min(0),
  revised: z.number().int().min(0),
  unresolved: z.array(z.string()),
  basisMissing: z.array(UuidSchema),
});
export type BrokerDiffResponseDto = z.infer<typeof BrokerDiffResponseSchema>;

export const BrokerSyncResponseSchema = z.strictObject({
  connectionId: UuidSchema,
  status: z.string(),
  enqueued: z.boolean(),
});
export type BrokerSyncResponseDto = z.infer<typeof BrokerSyncResponseSchema>;

// =============================================================================
// M3v2-50: Emergency Vault
// =============================================================================

export const EmergencySectionSchema = z.enum(EMERGENCY_SECTIONS);
export type EmergencySectionDto = z.infer<typeof EmergencySectionSchema>;

export const EmergencyVaultItemIdParamsSchema = z.strictObject({
  id: UuidSchema,
});
export type EmergencyVaultItemIdParamsDto = z.infer<
  typeof EmergencyVaultItemIdParamsSchema
>;

export const ListEmergencyVaultItemsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  section: EmergencySectionSchema.optional(),
});
export type ListEmergencyVaultItemsQueryDto = z.infer<
  typeof ListEmergencyVaultItemsQuerySchema
>;

export const EmergencyVaultItemDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  section: EmergencySectionSchema,
  label: z.string().min(1).max(MAX_VAULT_LABEL_LENGTH),
  contact: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable(),
  instruction: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable(),
  last4: z.string().regex(/^[0-9]{4}$/).nullable(),
  location: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable(),
  publicAddress: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable(),
  network: CryptoChainSchema.nullable().optional(),
  reviewOn: DaySchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: NonNegativeMinorAmountInputSchema,
});
export type EmergencyVaultItemDto = z.infer<typeof EmergencyVaultItemDtoSchema>;

export const CreateEmergencyVaultItemBodySchema = z
  .strictObject({
    visibility: AccountVisibilitySchema.optional(),
    section: EmergencySectionSchema,
    label: z.string().min(1).max(MAX_VAULT_LABEL_LENGTH),
    contact: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable().optional(),
    instruction: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable().optional(),
    last4: z.string().max(16).nullable().optional(),
    location: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable().optional(),
    publicAddress: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable().optional(),
    network: CryptoChainSchema.nullable().optional(),
    reviewOn: DaySchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    try {
      validateVaultItem({
        section: data.section,
        label: data.label,
        contact: data.contact ?? null,
        instruction: data.instruction ?? null,
        last4: data.last4 ?? null,
        location: data.location ?? null,
        publicAddress: data.publicAddress ?? null,
        ...(data.network !== undefined ? { network: data.network } : {}),
      });
    } catch (err) {
      if (err instanceof ValidationError) {
        const detailsObj =
          err.details && typeof err.details === "object"
            ? (err.details as Record<string, unknown>)
            : null;
        const field =
          typeof detailsObj?.field === "string" ? detailsObj.field : "label";
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: err.message,
        });
        return;
      }
      throw err;
    }
  });
export type CreateEmergencyVaultItemBodyDto = z.infer<
  typeof CreateEmergencyVaultItemBodySchema
>;

export const UpdateEmergencyVaultItemBodySchema = z
  .strictObject({
    section: EmergencySectionSchema.optional(),
    label: z.string().min(1).max(MAX_VAULT_LABEL_LENGTH).optional(),
    contact: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable().optional(),
    instruction: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable().optional(),
    last4: z.string().max(16).nullable().optional(),
    location: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable().optional(),
    publicAddress: z.string().max(MAX_VAULT_TEXT_LENGTH).nullable().optional(),
    network: CryptoChainSchema.nullable().optional(),
    reviewOn: DaySchema.nullable().optional(),
    expectedRevision: NonNegativeMinorAmountInputSchema.optional(),
  })
  .superRefine((data, ctx) => {
    for (const key of Object.keys(data)) {
      if (isForbiddenVaultKey(key)) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `Field '${key}' is strictly forbidden in Emergency Vault`,
        });
      }
    }
    const hasMutableField =
      data.section !== undefined ||
      data.label !== undefined ||
      data.contact !== undefined ||
      data.instruction !== undefined ||
      data.last4 !== undefined ||
      data.location !== undefined ||
      data.publicAddress !== undefined ||
      data.network !== undefined ||
      data.reviewOn !== undefined;
    if (!hasMutableField) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "At least one updatable field must be provided",
      });
    }
  });
export type UpdateEmergencyVaultItemBodyDto = z.infer<
  typeof UpdateEmergencyVaultItemBodySchema
>;

export const EmergencyVaultItemResponseSchema = z.strictObject({
  item: EmergencyVaultItemDtoSchema,
});
export type EmergencyVaultItemResponseDto = z.infer<
  typeof EmergencyVaultItemResponseSchema
>;

export const EmergencyInventoryBankDtoSchema = z.strictObject({
  id: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string(),
  kind: z.string(),
  currency: CurrencySchema,
  paymentMethods: z.array(
    z.strictObject({
      id: UuidSchema,
      label: z.string(),
      kind: z.string(),
      last4: z.string().nullable(),
    }),
  ),
});

export const EmergencyInventoryBrokerDtoSchema = z.strictObject({
  id: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string(),
  brokerName: z.string().nullable(),
  taxWrapper: z.string(),
  currency: CurrencySchema,
});

export const EmergencyInventoryBondDtoSchema = z.strictObject({
  id: UuidSchema,
  visibility: AccountVisibilitySchema,
  series: z.string(),
  units: z.number().int().min(1),
  boughtOn: DaySchema,
});

export const EmergencyInventoryCryptoDtoSchema = z.strictObject({
  id: UuidSchema,
  visibility: AccountVisibilitySchema,
  chain: z.string(),
  label: z.string(),
  hasPublicAddress: z.boolean(),
});

export const EmergencyInventoryMetalDtoSchema = z.strictObject({
  id: UuidSchema,
  visibility: AccountVisibilitySchema,
  metalCode: z.string(),
  name: z.string(),
  form: z.string(),
  units: z.number().int().min(1),
});

export const EmergencyInventoryPropertyDtoSchema = z.strictObject({
  id: UuidSchema,
  visibility: AccountVisibilitySchema,
  assetKind: z.enum(["real_estate", "vehicle"]),
  name: z.string(),
  currency: CurrencySchema,
});

export const EmergencyInventoryLoanDtoSchema = z.strictObject({
  id: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string(),
  lender: z.string().nullable(),
  loanKind: z.string(),
  currency: CurrencySchema,
});

export const EmergencyInventoryPolicyDtoSchema = z.strictObject({
  id: UuidSchema,
  visibility: AccountVisibilitySchema,
  name: z.string(),
  kind: z.string(),
  provider: z.string().nullable(),
  policyNumber: z.string().nullable(),
  endsOn: DaySchema.nullable(),
});

export const EmergencyVaultReviewStatusDtoSchema = z.strictObject({
  needsReview: z.boolean(),
  reasons: z.array(
    z.enum(["empty_vault", "review_date_due", "wealth_changed"]),
  ),
  nextReviewOn: DaySchema.nullable(),
  lastUpdatedAt: InstantSchema.nullable(),
  latestWealthChangeAt: InstantSchema.nullable(),
});

export const EmergencyVaultListResponseSchema = z.strictObject({
  view: ViewSchema,
  items: z.array(EmergencyVaultItemDtoSchema),
  inventory: z.strictObject({
    banks: z.array(EmergencyInventoryBankDtoSchema),
    brokers: z.array(EmergencyInventoryBrokerDtoSchema),
    bonds: z.array(EmergencyInventoryBondDtoSchema),
    crypto: z.array(EmergencyInventoryCryptoDtoSchema),
    metals: z.array(EmergencyInventoryMetalDtoSchema),
    realEstate: z.array(EmergencyInventoryPropertyDtoSchema),
    vehicles: z.array(EmergencyInventoryPropertyDtoSchema),
    loans: z.array(EmergencyInventoryLoanDtoSchema),
    policies: z.array(EmergencyInventoryPolicyDtoSchema),
  }),
  review: EmergencyVaultReviewStatusDtoSchema,
  secretDetectionLimitationNote: z.string().min(1),
});
export type EmergencyVaultListResponseDto = z.infer<
  typeof EmergencyVaultListResponseSchema
>;

export const EmergencyVaultAmountModeSchema = z.enum([
  "none",
  "approximate",
  "full",
]);
export type EmergencyVaultAmountModeDto = z.infer<
  typeof EmergencyVaultAmountModeSchema
>;

export const EmergencyVaultSelectionModeSchema = z.enum([
  "explicit",
  "all_in_view",
]);
export type EmergencyVaultSelectionModeDto = z.infer<
  typeof EmergencyVaultSelectionModeSchema
>;

export const EmergencyVaultExportSelectionSchema = z.strictObject({
  view: ViewSchema.default("mine"),
  amounts: EmergencyVaultAmountModeSchema.default("none"),
  locations: z.boolean().default(false),
  addresses: z.boolean().default(false),
  selectionMode: EmergencyVaultSelectionModeSchema.optional(),
  ids: z.array(UuidSchema).max(500).default([]),
  inventoryIds: z.array(UuidSchema).max(500).default([]),
});
export type EmergencyVaultExportSelectionDto = z.infer<
  typeof EmergencyVaultExportSelectionSchema
>;

export const EmergencyVaultExportBodySchema =
  EmergencyVaultExportSelectionSchema.extend({
    grantNonce: z.string().trim().min(16).max(128),
  });
export type EmergencyVaultExportBodyDto = z.infer<
  typeof EmergencyVaultExportBodySchema
>;

export const EmergencyVaultBundleSelectionSchema =
  EmergencyVaultExportSelectionSchema.extend({
    recipient: z.string().trim().min(20).max(4096),
  });
export type EmergencyVaultBundleSelectionDto = z.infer<
  typeof EmergencyVaultBundleSelectionSchema
>;

export const EmergencyVaultBundleBodySchema =
  EmergencyVaultBundleSelectionSchema.extend({
    grantNonce: z.string().trim().min(16).max(128),
  });
export type EmergencyVaultBundleBodyDto = z.infer<
  typeof EmergencyVaultBundleBodySchema
>;

// =============================================================================
// M3v2-53: Family Allowances (guardian-managed virtual jars & entries)
// =============================================================================

export const AllowanceCadenceSchema = z.enum([
  "none",
  "weekly",
  "biweekly",
  "monthly",
]);
export type AllowanceCadenceDto = z.infer<typeof AllowanceCadenceSchema>;

export const AllowanceEntryKindSchema = z.enum([
  "grant",
  "expense",
  "cash_payout",
  "adjustment",
]);
export type AllowanceEntryKindDto = z.infer<typeof AllowanceEntryKindSchema>;

export const AllowanceEntryStateSchema = z.enum([
  "draft",
  "approved",
  "reconciled",
  "rejected",
  "voided",
]);
export type AllowanceEntryStateDto = z.infer<typeof AllowanceEntryStateSchema>;

export const AllowanceGuardianStatusSchema = z.enum(["active", "revoked"]);
export type AllowanceGuardianStatusDto = z.infer<
  typeof AllowanceGuardianStatusSchema
>;

export const AllowanceProgramIdParamsSchema = z.strictObject({
  id: UuidSchema,
});

export const AllowanceEntryParamsSchema = z.strictObject({
  id: UuidSchema,
  entryId: UuidSchema,
});

export const AllowanceGuardianParamsSchema = z.strictObject({
  id: UuidSchema,
  guardianUserId: UuidSchema,
});

export const CreateAllowanceJarInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  bps: z.number().int().min(1).max(10000),
  goalMinor: PositiveBigIntStringSchema.nullable().optional(),
});
export type CreateAllowanceJarInputDto = z.infer<
  typeof CreateAllowanceJarInputSchema
>;

export const CreateAllowanceProgramBodySchema = z.strictObject({
  visibility: AccountVisibilitySchema.default("shared"),
  alias: z.string().trim().min(1).max(80),
  currency: CurrencySchema,
  cadence: AllowanceCadenceSchema.default("monthly"),
  defaultGrantMinor: PositiveBigIntStringSchema.nullable().optional(),
  nextOn: DaySchema.nullable().optional(),
  jars: z.array(CreateAllowanceJarInputSchema).min(1).max(20),
});
export type CreateAllowanceProgramBodyDto = z.infer<
  typeof CreateAllowanceProgramBodySchema
>;

export const GrantAllowanceBodySchema = z.strictObject({
  amountMinor: PositiveBigIntStringSchema,
  currency: CurrencySchema,
  occurrence: z.string().trim().min(1).max(64),
  occurredOn: DaySchema.optional(),
  title: z.string().trim().min(1).max(160).optional(),
});
export type GrantAllowanceBodyDto = z.infer<typeof GrantAllowanceBodySchema>;

export const CreateAllowanceEntryBodySchema = z.strictObject({
  jarId: UuidSchema,
  entryKind: z.enum(["expense", "cash_payout", "adjustment"]),
  amountMinor: DecimalBigIntStringSchema,
  title: z.string().trim().min(1).max(160),
  occurredOn: DaySchema.optional(),
  approveImmediately: z.boolean().default(false),
});
export type CreateAllowanceEntryBodyDto = z.infer<
  typeof CreateAllowanceEntryBodySchema
>;

export const UpdateAllowanceEntryStateBodySchema = z.strictObject({
  action: z.enum(["approve", "reject", "void"]),
  expectedRevision: PositiveBigIntStringSchema.optional(),
});
export type UpdateAllowanceEntryStateBodyDto = z.infer<
  typeof UpdateAllowanceEntryStateBodySchema
>;

export const ReconcileAllowanceBodySchema = z.strictObject({
  entryId: UuidSchema,
  transactionId: UuidSchema,
  splitId: UuidSchema.nullable().default(null),
  minor: PositiveBigIntStringSchema,
});
export type ReconcileAllowanceBodyDto = z.infer<
  typeof ReconcileAllowanceBodySchema
>;

export const AssignAllowanceGuardianBodySchema = z.strictObject({
  guardianUserId: UuidSchema,
});
export type AssignAllowanceGuardianBodyDto = z.infer<
  typeof AssignAllowanceGuardianBodySchema
>;

export const AllowanceJarDtoSchema = z.strictObject({
  id: UuidSchema,
  programId: UuidSchema,
  name: z.string(),
  sortOrder: z.number().int().min(0),
  bps: z.number().int().min(1).max(10000),
  goalMinor: PositiveBigIntStringSchema.nullable(),
  balanceMinor: DecimalBigIntStringSchema,
  revision: PositiveBigIntStringSchema,
});
export type AllowanceJarDto = z.infer<typeof AllowanceJarDtoSchema>;

export const AllowanceGuardianDtoSchema = z.strictObject({
  id: UuidSchema,
  programId: UuidSchema,
  guardianUserId: UuidSchema,
  assignedByUserId: UuidSchema,
  status: AllowanceGuardianStatusSchema,
  revokedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  revision: PositiveBigIntStringSchema,
});
export type AllowanceGuardianDto = z.infer<typeof AllowanceGuardianDtoSchema>;

export const AllowanceEntryDtoSchema = z.strictObject({
  id: UuidSchema,
  programId: UuidSchema,
  jarId: UuidSchema,
  entryKind: AllowanceEntryKindSchema,
  occurrence: z.string().nullable(),
  occurredOn: DaySchema,
  minor: DecimalBigIntStringSchema,
  title: z.string(),
  state: AllowanceEntryStateSchema,
  transactionId: UuidSchema.nullable(),
  splitId: UuidSchema.nullable(),
  createdAt: InstantSchema,
  revision: PositiveBigIntStringSchema,
});
export type AllowanceEntryDto = z.infer<typeof AllowanceEntryDtoSchema>;

export const AllowanceProgramDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  alias: z.string(),
  currency: CurrencySchema,
  guardianId: UuidSchema,
  cadence: AllowanceCadenceSchema,
  defaultGrantMinor: PositiveBigIntStringSchema.nullable(),
  nextOn: DaySchema.nullable(),
  totalBalanceMinor: DecimalBigIntStringSchema,
  archivedAt: InstantSchema.nullable(),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: PositiveBigIntStringSchema,
});
export type AllowanceProgramDto = z.infer<typeof AllowanceProgramDtoSchema>;

export const AllowanceProgramDetailResponseSchema = z.strictObject({
  program: AllowanceProgramDtoSchema,
  jars: z.array(AllowanceJarDtoSchema),
  guardians: z.array(AllowanceGuardianDtoSchema),
  entries: z.array(AllowanceEntryDtoSchema),
});
export type AllowanceProgramDetailResponseDto = z.infer<
  typeof AllowanceProgramDetailResponseSchema
>;

export const AllowanceListResponseSchema = z.strictObject({
  programs: z.array(
    z.strictObject({
      id: UuidSchema,
      alias: z.string(),
      currency: CurrencySchema,
      visibility: AccountVisibilitySchema,
      cadence: AllowanceCadenceSchema,
      defaultGrantMinor: PositiveBigIntStringSchema.nullable(),
      nextOn: DaySchema.nullable(),
      totalBalanceMinor: DecimalBigIntStringSchema,
      jars: z.array(AllowanceJarDtoSchema),
      activeGuardianCount: z.number().int().min(0),
      revision: PositiveBigIntStringSchema,
    }),
  ),
  summary: z.strictObject({
    programCount: z.number().int().min(0),
    totalsByCurrency: z.array(
      z.strictObject({
        currency: CurrencySchema,
        totalMinor: DecimalBigIntStringSchema,
      }),
    ),
    activeScheduleCount: z.number().int().min(0),
  }),
});
export type AllowanceListResponseDto = z.infer<
  typeof AllowanceListResponseSchema
>;

export const AllowanceGrantResponseSchema = z.strictObject({
  programId: UuidSchema,
  occurrence: z.string(),
  replayed: z.boolean(),
  jars: z.array(AllowanceJarDtoSchema),
  entries: z.array(AllowanceEntryDtoSchema),
});
export type AllowanceGrantResponseDto = z.infer<
  typeof AllowanceGrantResponseSchema
>;

export const AllowanceEntryResponseSchema = z.strictObject({
  entry: AllowanceEntryDtoSchema,
  jars: z.array(AllowanceJarDtoSchema),
});
export type AllowanceEntryResponseDto = z.infer<
  typeof AllowanceEntryResponseSchema
>;

export const AllowanceGuardianResponseSchema = z.strictObject({
  guardian: AllowanceGuardianDtoSchema,
  cancelledSchedules: z.number().int().min(0),
});
export type AllowanceGuardianResponseDto = z.infer<
  typeof AllowanceGuardianResponseSchema
>;

export const BusinessTaxIdSchema = z
  .string()
  .trim()
  .min(1, "Tax ID cannot be blank")
  .max(64, "Tax ID must be at most 64 characters")
  .refine(
    (value) => !/[\x00-\x1f\x7f]/.test(value),
    "Tax ID cannot contain control characters",
  );

export const CreateBusinessWorkspaceBodySchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1, "Business workspace name is required")
    .max(120, "Business workspace name must be at most 120 characters"),
  country: WorkspaceCountryInputSchema.optional(),
  taxId: BusinessTaxIdSchema.nullable().optional(),
  baseCurrency: CurrencyInputSchema.optional(),
  timezone: TimezoneInputSchema.optional(),
});
export type CreateBusinessWorkspaceBodyDto = z.infer<
  typeof CreateBusinessWorkspaceBodySchema
>;

export const CreateBusinessWorkspaceResponseSchema = z.strictObject({
  workspace: WorkspaceSummaryDtoSchema,
  taxId: z.string().max(64).nullable(),
});
export type CreateBusinessWorkspaceResponseDto = z.infer<
  typeof CreateBusinessWorkspaceResponseSchema
>;

export const BusinessWorkspaceDetailDtoSchema = z.strictObject({
  id: UuidSchema,
  kind: z.literal("business"),
  name: z.string().max(120),
  taxId: z.string().max(64).nullable(),
  baseCurrency: CurrencySchema,
  timezone: z.string().min(1).max(120),
  country: WorkspaceCountryOutputSchema,
  enabledModules: z.array(ModuleKeySchema),
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type BusinessWorkspaceDetailDto = z.infer<
  typeof BusinessWorkspaceDetailDtoSchema
>;

export const BusinessWorkspaceResponseSchema = z.strictObject({
  workspace: BusinessWorkspaceDetailDtoSchema,
  ownerTransferSummary: z.strictObject({
    markedCount: z.number().int().min(0),
    currency: CurrencySchema,
    inflowMinor: DecimalBigIntStringSchema,
    outflowMinor: DecimalBigIntStringSchema,
    unconvertedCount: z.number().int().min(0),
    byCurrency: z.array(
      z.strictObject({
        currency: CurrencySchema,
        markedCount: z.number().int().min(0),
        inflowMinor: DecimalBigIntStringSchema,
        outflowMinor: DecimalBigIntStringSchema,
      }),
    ),
  }),
});
export type BusinessWorkspaceResponseDto = z.infer<
  typeof BusinessWorkspaceResponseSchema
>;

export const MarkOwnerTransferBodySchema = z.strictObject({
  confirmed: z.literal(true),
  revision: DecimalBigIntStringSchema,
  ownerTransfer: z.boolean().optional(),
});
export type MarkOwnerTransferBodyDto = z.infer<
  typeof MarkOwnerTransferBodySchema
>;

export const MarkOwnerTransferResponseSchema = z.strictObject({
  transaction: TransactionDtoSchema,
});
export type MarkOwnerTransferResponseDto = z.infer<
  typeof MarkOwnerTransferResponseSchema
>;

export const RESERVE_KIND_VALUES = ["zus", "pit", "vat"] as const;
export const ReserveKindSchema = z.enum(RESERVE_KIND_VALUES);
export type ReserveKindDto = z.infer<typeof ReserveKindSchema>;

export const BUSINESS_PROFILE_MODES = ["manual", "calculated"] as const;
export const BusinessProfileModeSchema = z.enum(BUSINESS_PROFILE_MODES);

export const BUSINESS_VAT_STATUSES = [
  "exempt",
  "monthly",
  "quarterly",
  "unknown",
] as const;
export const BusinessVatStatusSchema = z.enum(BUSINESS_VAT_STATUSES);

export const BUSINESS_INVOICE_DIRECTIONS = ["sale", "purchase"] as const;
export const BusinessInvoiceDirectionSchema = z.enum(
  BUSINESS_INVOICE_DIRECTIONS,
);
export type BusinessInvoiceDirectionDto = z.infer<
  typeof BusinessInvoiceDirectionSchema
>;

export const BusinessPeriodParamsSchema = z.strictObject({
  period: z
    .string()
    .trim()
    .regex(
      /^(?:\d{4}-(?:0[1-9]|1[0-2])|\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2})$/,
      "Expected YYYY-MM or YYYY-MM-DD..YYYY-MM-DD",
    ),
});
export type BusinessPeriodParamsDto = z.infer<typeof BusinessPeriodParamsSchema>;

export const BusinessReserveIdParamsSchema = z.strictObject({
  id: UuidSchema,
});

export const BusinessInvoiceDocumentIdParamsSchema = z.strictObject({
  id: UuidSchema,
});

export const BusinessReserveItemInputSchema = z.strictObject({
  kind: ReserveKindSchema,
  dueOn: DaySchema,
  amountMinor: NonNegativeBigIntStringSchema.optional(),
  rateBps: z.number().int().min(0).max(10000).optional(),
  baseMinor: NonNegativeBigIntStringSchema.optional(),
});

export const PutBusinessReservesBodySchema = z.strictObject({
  visibility: AccountVisibilitySchema.optional(),
  mode: BusinessProfileModeSchema.optional(),
  form: z.string().trim().min(1).max(64).nullable().optional(),
  vatStatus: BusinessVatStatusSchema.nullable().optional(),
  currency: CurrencyInputSchema.optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  confirmed: z.boolean().optional(),
  reserves: z.array(BusinessReserveItemInputSchema).max(30),
});
export type PutBusinessReservesBodyDto = z.infer<
  typeof PutBusinessReservesBodySchema
>;

export const GetBusinessReservesQuerySchema = z.strictObject({
  period: z
    .string()
    .trim()
    .regex(
      /^(?:\d{4}-(?:0[1-9]|1[0-2])|\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2})$/,
    )
    .optional(),
  from: DaySchema.optional(),
  to: DaySchema.optional(),
  view: ViewSchema.optional(),
});
export type GetBusinessReservesQueryDto = z.infer<
  typeof GetBusinessReservesQuerySchema
>;

export const BusinessReservePaymentBookTxSchema = z.strictObject({
  accountId: UuidSchema,
  bookedOn: DaySchema,
  payee: z.string().trim().min(1).max(240),
  title: z.string().trim().max(512).optional(),
  categoryId: UuidSchema.nullable().optional(),
});

export const CreateReservePaymentBodySchema = z
  .strictObject({
    transactionId: UuidSchema.optional(),
    allocatedMinor: PositiveBigIntStringSchema,
    bookTransaction: BusinessReservePaymentBookTxSchema.optional(),
  })
  .refine(
    (d) =>
      (d.transactionId !== undefined) !== (d.bookTransaction !== undefined),
    {
      message:
        "Provide exactly one of transactionId or bookTransaction to allocate a reserve payment",
    },
  );
export type CreateReservePaymentBodyDto = z.infer<
  typeof CreateReservePaymentBodySchema
>;

export const PutBusinessInvoiceBodySchema = z.strictObject({
  direction: BusinessInvoiceDirectionSchema,
  invoiceNumber: z.string().trim().min(1).max(120).nullable().optional(),
  issuedOn: DaySchema.nullable().optional(),
  correctsId: UuidSchema.nullable().optional(),
  confirmed: z.boolean().optional(),
  netMinor: PgBigIntDecimalInputSchema.nullable().optional(),
  vatMinor: PgBigIntDecimalInputSchema.nullable().optional(),
  vatRateBps: z.number().int().min(0).max(10000).nullable().optional(),
  totalMinor: PgBigIntDecimalInputSchema.nullable().optional(),
  counterpartyTaxId: BusinessTaxIdSchema.nullable().optional(),
  currency: CurrencyInputSchema.nullable().optional(),
});
export type PutBusinessInvoiceBodyDto = z.infer<
  typeof PutBusinessInvoiceBodySchema
>;

export const BusinessProfileDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  periodStart: DaySchema,
  periodEnd: DaySchema,
  mode: BusinessProfileModeSchema,
  form: z.string().nullable(),
  vatStatus: BusinessVatStatusSchema.nullable(),
  parameters: z.record(z.string(), z.unknown()),
  version: z.string(),
  confirmedAt: InstantSchema.nullable(),
  revision: DecimalBigIntStringSchema,
});
export type BusinessProfileDto = z.infer<typeof BusinessProfileDtoSchema>;

export const BusinessReserveDtoSchema = z.strictObject({
  id: UuidSchema,
  profileId: UuidSchema,
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  kind: ReserveKindSchema,
  dueOn: DaySchema,
  amountMinor: NonNegativeBigIntStringSchema,
  paidMinor: NonNegativeBigIntStringSchema,
  unpaidMinor: NonNegativeBigIntStringSchema,
  currency: CurrencySchema,
  source: BusinessProfileModeSchema,
  revision: DecimalBigIntStringSchema,
});
export type BusinessReserveDto = z.infer<typeof BusinessReserveDtoSchema>;

export const ReservePaymentDtoSchema = z.strictObject({
  id: UuidSchema,
  reserveId: UuidSchema,
  transactionId: UuidSchema,
  allocatedMinor: PositiveBigIntStringSchema,
  createdAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type ReservePaymentDto = z.infer<typeof ReservePaymentDtoSchema>;

export const BusinessInvoiceDtoSchema = z.strictObject({
  id: UuidSchema,
  documentId: UuidSchema,
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  direction: BusinessInvoiceDirectionSchema,
  invoiceNumber: z.string().nullable(),
  issuedOn: DaySchema.nullable(),
  correctsId: UuidSchema.nullable(),
  confirmedAt: InstantSchema.nullable(),
  originalFilename: z.string().nullable(),
  currency: CurrencySchema.nullable(),
  netMinor: DecimalBigIntStringSchema.nullable(),
  vatMinor: DecimalBigIntStringSchema.nullable(),
  totalMinor: DecimalBigIntStringSchema.nullable(),
  counterpartyTaxId: z.string().nullable(),
  revision: DecimalBigIntStringSchema,
});
export type BusinessInvoiceDto = z.infer<typeof BusinessInvoiceDtoSchema>;

export const PendingBusinessDocumentDtoSchema = z.strictObject({
  documentId: UuidSchema,
  docType: z.enum(["receipt", "invoice", "bill"]),
  originalFilename: z.string().nullable(),
  capturedOn: DaySchema.nullable(),
  currency: CurrencySchema.nullable(),
  totalMinor: DecimalBigIntStringSchema.nullable(),
});
export type PendingBusinessDocumentDto = z.infer<
  typeof PendingBusinessDocumentDtoSchema
>;

export const ReservesCalculationReportDtoSchema = z.strictObject({
  value: z
    .strictObject({
      balance: DecimalBigIntStringSchema,
      unpaid: z.strictObject({
        zus: NonNegativeBigIntStringSchema,
        pit: NonNegativeBigIntStringSchema,
        vat: NonNegativeBigIntStringSchema,
      }),
      known: NonNegativeBigIntStringSchema,
      available: DecimalBigIntStringSchema,
      pendingDocuments: z.number().int().min(0),
    })
    .nullable(),
  period: z.strictObject({
    from: DaySchema,
    to: DaySchema,
  }),
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string()),
  sources: z.array(
    z.strictObject({
      id: z.string(),
      day: DaySchema,
      version: z.string(),
    }),
  ),
  asOf: DaySchema,
  version: z.string(),
  assumptions: z.array(z.string()),
});
export type ReservesCalculationReportDto = z.infer<
  typeof ReservesCalculationReportDtoSchema
>;

export const BusinessReservesResponseSchema = z.strictObject({
  period: z.strictObject({
    from: DaySchema,
    to: DaySchema,
  }),
  profile: BusinessProfileDtoSchema.nullable(),
  reserves: z.array(BusinessReserveDtoSchema),
  payments: z.array(ReservePaymentDtoSchema),
  invoices: z.array(BusinessInvoiceDtoSchema),
  pendingDocuments: z.array(PendingBusinessDocumentDtoSchema),
  report: ReservesCalculationReportDtoSchema,
});
export type BusinessReservesResponseDto = z.infer<
  typeof BusinessReservesResponseSchema
>;

export const ReservePaymentResponseSchema = z.strictObject({
  payment: ReservePaymentDtoSchema,
  reserve: BusinessReserveDtoSchema,
  report: ReservesCalculationReportDtoSchema,
});
export type ReservePaymentResponseDto = z.infer<
  typeof ReservePaymentResponseSchema
>;

export const BusinessInvoiceResponseSchema = z.strictObject({
  invoice: BusinessInvoiceDtoSchema,
});
export type BusinessInvoiceResponseDto = z.infer<
  typeof BusinessInvoiceResponseSchema
>;

export const BusinessLegalSourceDtoSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  publishedOn: DaySchema,
  verifiedOn: DaySchema,
});
export type BusinessLegalSourceDto = z.infer<
  typeof BusinessLegalSourceDtoSchema
>;

export const BusinessProfileCatalogItemDtoSchema = z.strictObject({
  id: z.string(),
  version: z.string(),
  year: z.number().int(),
  form: z.string(),
  vatStatus: z.enum(["exempt", "monthly", "quarterly"]),
  periodicity: z.enum(["monthly", "quarterly"]),
  zusProfile: z.string(),
  currency: CurrencySchema,
  rateBps: z.number().int(),
  verified: z.boolean(),
  legalSources: z.array(BusinessLegalSourceDtoSchema),
});
export type BusinessProfileCatalogItemDto = z.infer<
  typeof BusinessProfileCatalogItemDtoSchema
>;

export const BusinessEstimateBreakdownDtoSchema = z.strictObject({
  profileId: z.string(),
  ruleVersion: z.string(),
  year: z.number().int(),
  form: z.string(),
  vatStatus: z.enum(["exempt", "monthly", "quarterly"]),
  zusProfile: z.string(),
  socialTotalMinor: NonNegativeBigIntStringSchema,
  deductibleSocialMinor: NonNegativeBigIntStringSchema,
  nonDeductibleFpFsMinor: NonNegativeBigIntStringSchema,
  healthMinor: NonNegativeBigIntStringSchema,
  deductibleHealthMinor: NonNegativeBigIntStringSchema,
  cumulativeRevenueMinor: NonNegativeBigIntStringSchema,
  taxableBaseRawMinor: NonNegativeBigIntStringSchema,
  taxableBaseMinor: NonNegativeBigIntStringSchema,
  cumulativePitMinor: NonNegativeBigIntStringSchema,
  priorAdvancesMinor: NonNegativeBigIntStringSchema,
  pitCorrectionMinor: DecimalBigIntStringSchema,
  outputVatMinor: NonNegativeBigIntStringSchema,
  inputVatMinor: NonNegativeBigIntStringSchema,
  vatCarryInMinor: NonNegativeBigIntStringSchema,
  vatCorrectionMinor: DecimalBigIntStringSchema,
  vatDueMinor: NonNegativeBigIntStringSchema,
  vatCarryForwardMinor: NonNegativeBigIntStringSchema,
  settledPayments: z.strictObject({
    zus: NonNegativeBigIntStringSchema,
    pit: NonNegativeBigIntStringSchema,
    vat: NonNegativeBigIntStringSchema,
  }),
  legalSources: z.array(BusinessLegalSourceDtoSchema),
});
export type BusinessEstimateBreakdownDto = z.infer<
  typeof BusinessEstimateBreakdownDtoSchema
>;

export const BusinessEstimateReportDtoSchema = z.strictObject({
  value: z
    .strictObject({
      zus: NonNegativeBigIntStringSchema,
      pit: NonNegativeBigIntStringSchema,
      vat: NonNegativeBigIntStringSchema,
    })
    .nullable(),
  period: z.strictObject({
    from: DaySchema,
    to: DaySchema,
  }),
  currency: CurrencySchema,
  complete: z.boolean(),
  missing: z.array(z.string()),
  sources: z.array(
    z.strictObject({
      id: z.string(),
      day: DaySchema,
      version: z.string(),
    }),
  ),
  asOf: DaySchema,
  version: z.string(),
  assumptions: z.array(z.string()),
});
export type BusinessEstimateReportDto = z.infer<
  typeof BusinessEstimateReportDtoSchema
>;

export const PutBusinessProfileBodySchema = z.strictObject({
  period: z
    .string()
    .trim()
    .regex(
      /^(?:\d{4}-(?:0[1-9]|1[0-2])|\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2})$/,
    ),
  visibility: AccountVisibilitySchema.optional(),
  mode: BusinessProfileModeSchema,
  confirmed: z.boolean(),
  profile: z.string().trim().min(1).max(120),
  version: z.string().trim().min(1).max(64),
  revenueMinor: NonNegativeBigIntStringSchema,
  costMinor: NonNegativeBigIntStringSchema.optional(),
  outputVatMinor: NonNegativeBigIntStringSchema.optional(),
  inputVatMinor: NonNegativeBigIntStringSchema.optional(),
  socialMinor: NonNegativeBigIntStringSchema.optional(),
  healthMinor: NonNegativeBigIntStringSchema.optional(),
  advancesMinor: NonNegativeBigIntStringSchema.optional(),
  ytdRevenueMinor: NonNegativeBigIntStringSchema.optional(),
  ytdSocialMinor: NonNegativeBigIntStringSchema.optional(),
  ytdHealthMinor: NonNegativeBigIntStringSchema.optional(),
  vatCarryInMinor: NonNegativeBigIntStringSchema.optional(),
  corrections: z
    .strictObject({
      zus: PgBigIntDecimalInputSchema,
      pit: PgBigIntDecimalInputSchema,
      vat: PgBigIntDecimalInputSchema,
    })
    .optional(),
  deriveZusFromProfile: z.boolean().optional(),
  includeSickness: z.boolean().optional(),
  accidentRateBps: z.number().int().min(0).max(10000).optional(),
  priorAnnualSocialBaseMinor: NonNegativeBigIntStringSchema.optional(),
  confirmedFpFsMinor: NonNegativeBigIntStringSchema.optional(),
  dueDates: z
    .strictObject({
      zus: DaySchema.optional(),
      pit: DaySchema.optional(),
      vat: DaySchema.optional(),
    })
    .optional(),
});
export type PutBusinessProfileBodyDto = z.infer<
  typeof PutBusinessProfileBodySchema
>;

export const BusinessProfileResponseSchema = z.strictObject({
  period: z.strictObject({
    from: DaySchema,
    to: DaySchema,
  }),
  profile: BusinessProfileDtoSchema.nullable(),
  reserves: z.array(BusinessReserveDtoSchema),
  payments: z.array(ReservePaymentDtoSchema),
  invoices: z.array(BusinessInvoiceDtoSchema),
  pendingDocuments: z.array(PendingBusinessDocumentDtoSchema),
  report: ReservesCalculationReportDtoSchema,
  calculation: z.strictObject({
    complete: z.boolean(),
    fallbackToManual: z.boolean(),
    report: BusinessEstimateReportDtoSchema,
    breakdown: BusinessEstimateBreakdownDtoSchema.nullable(),
  }),
  availableProfiles: z.array(BusinessProfileCatalogItemDtoSchema),
});
export type BusinessProfileResponseDto = z.infer<
  typeof BusinessProfileResponseSchema
>;

export const BusinessCostProfileModeSchema = z.enum([
  "pl_vehicle_mixed_50_75",
  "manual",
]);
export type BusinessCostProfileModeDto = z.infer<
  typeof BusinessCostProfileModeSchema
>;

export const MixedVehicleOwnershipSchema = z.enum([
  "business_asset_mixed",
  "exclusive_business_vat26",
  "private_vehicle",
  "leasing_agreement",
]);

export const MixedVehicleExpenseKindSchema = z.enum([
  "operating",
  "purchase",
  "leasing",
  "insurance",
  "other",
]);

export const MixedVehicleVatPayerStatusSchema = z.enum([
  "active_vat",
  "exempt",
  "unknown",
]);

export const MixedVehiclePitFormSchema = z.enum([
  "skala",
  "liniowy",
  "ryczalt",
  "other",
]);

export const CreateBusinessCostBodySchema = z.strictObject({
  documentId: UuidSchema.nullable().optional(),
  transactionId: UuidSchema,
  splitId: UuidSchema.nullable().optional(),
  assetId: UuidSchema.nullable().optional(),
  profileMode: BusinessCostProfileModeSchema,
  year: z.number().int().min(2000).max(2100).optional(),
  vehicleOwnership: MixedVehicleOwnershipSchema.optional(),
  expenseKind: MixedVehicleExpenseKindSchema.optional(),
  vatPayerStatus: MixedVehicleVatPayerStatusSchema.optional(),
  pitForm: MixedVehiclePitFormSchema.optional(),
  confirmed: z.boolean(),
  netMinor: NonNegativeBigIntStringSchema,
  vatMinor: NonNegativeBigIntStringSchema,
  deductibleVatMinor: NonNegativeBigIntStringSchema.optional(),
  kupMinor: NonNegativeBigIntStringSchema.optional(),
  costCenter: z.string().trim().min(1).max(64).nullable().optional(),
  taxDeductiblePctBps: z.number().int().min(0).max(10000).nullable().optional(),
});
export type CreateBusinessCostBodyDto = z.infer<
  typeof CreateBusinessCostBodySchema
>;

export const BusinessCostAllocationDtoSchema = z.strictObject({
  id: UuidSchema,
  scopeId: UuidSchema,
  visibility: AccountVisibilitySchema,
  documentId: UuidSchema.nullable(),
  transactionId: UuidSchema,
  splitId: UuidSchema.nullable(),
  assetId: UuidSchema.nullable(),
  profileVersion: z.string(),
  netMinor: NonNegativeBigIntStringSchema,
  vatMinor: NonNegativeBigIntStringSchema,
  deductibleVatMinor: NonNegativeBigIntStringSchema,
  kupMinor: NonNegativeBigIntStringSchema,
  confirmedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type BusinessCostAllocationDto = z.infer<
  typeof BusinessCostAllocationDtoSchema
>;

export const BusinessCostPerspectivesDtoSchema = z.strictObject({
  cashflowMinor: DecimalBigIntStringSchema,
  deductibleVatMinor: NonNegativeBigIntStringSchema,
  costBaseMinor: NonNegativeBigIntStringSchema,
  kupMinor: NonNegativeBigIntStringSchema,
  economicAfterRecoveredVatMinor: NonNegativeBigIntStringSchema,
});
export type BusinessCostPerspectivesDto = z.infer<
  typeof BusinessCostPerspectivesDtoSchema
>;

export const CreateBusinessCostResponseSchema = z.strictObject({
  allocation: BusinessCostAllocationDtoSchema,
  perspectives: BusinessCostPerspectivesDtoSchema,
  legalSources: z.array(BusinessLegalSourceDtoSchema),
});
export type CreateBusinessCostResponseDto = z.infer<
  typeof CreateBusinessCostResponseSchema
>;

export const AccountantPackSelectionSchema = z.strictObject({
  period: z
    .string()
    .trim()
    .regex(
      /^(?:\d{4}-(?:0[1-9]|1[0-2])|\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2})$/,
    ),
  view: ViewSchema.optional(),
  recipient: z.string().trim().min(1).max(4096).nullable().optional(),
});
export type AccountantPackSelectionDto = z.infer<
  typeof AccountantPackSelectionSchema
>;

export const PostAccountantPackBodySchema = z.strictObject({
  period: z
    .string()
    .trim()
    .regex(
      /^(?:\d{4}-(?:0[1-9]|1[0-2])|\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2})$/,
    ),
  view: ViewSchema.optional(),
  recipient: z.string().trim().min(1).max(4096).nullable().optional(),
  exportGrantNonce: z.string().trim().min(16).max(128),
});
export type PostAccountantPackBodyDto = z.infer<
  typeof PostAccountantPackBodySchema
>;

// =============================================================================
// Wave 5 · No-API Batch Manual Valuations, Free Refresh & BYOK Batch Refresh
// =============================================================================

export const VALUATION_ITEM_KINDS = ["equity", "crypto", "metal"] as const;
export const ValuationItemKindSchema = z.enum(VALUATION_ITEM_KINDS);
export type ValuationItemKindDto = z.infer<typeof ValuationItemKindSchema>;

export const VALUATION_PRICE_UNITS = ["unit", "troy_oz", "gram"] as const;
export const ValuationPriceUnitSchema = z.enum(VALUATION_PRICE_UNITS);
export type ValuationPriceUnitDto = z.infer<typeof ValuationPriceUnitSchema>;

export const VALUATION_REFRESH_SECTION_STATUSES = [
  "ok",
  "partial",
  "skipped",
  "error",
] as const;
export const ValuationRefreshSectionStatusSchema = z.enum(
  VALUATION_REFRESH_SECTION_STATUSES,
);
export type ValuationRefreshSectionStatusDto = z.infer<
  typeof ValuationRefreshSectionStatusSchema
>;

export const VALUATION_BYOK_ITEM_STATUSES = [
  "refreshed",
  "skipped_no_key",
  "entitlement_not_in_plan",
  "rate_limited",
  "failed",
  "missing_mic",
  "deadline_exceeded",
] as const;
export const ValuationByokItemStatusSchema = z.enum(
  VALUATION_BYOK_ITEM_STATUSES,
);
export type ValuationByokItemStatusDto = z.infer<
  typeof ValuationByokItemStatusSchema
>;

export const GetValuationItemsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
});
export type GetValuationItemsQueryDto = z.infer<
  typeof GetValuationItemsQuerySchema
>;

export const ValuationItemDtoSchema = z.strictObject({
  itemKey: z.string().min(1).max(160),
  visibility: AccountVisibilitySchema,
  kind: ValuationItemKindSchema,
  instrument: z.string().min(1).max(64),
  displayName: z.string().min(1).max(200),
  symbol: z.string().min(1).max(64),
  mic: z.string().max(16),
  missingMic: z.boolean(),
  currency: CurrencySchema,
  baseCurrency: CurrencySchema,
  unit: ValuationPriceUnitSchema,
  openQtyDecimal: z.string().min(1).max(160),
  latestPriceDecimal: z.string().min(1).max(160).nullable(),
  latestPriceDay: DaySchema.nullable(),
  latestSource: z.string().min(1).max(64).nullable(),
  daysSinceUpdate: z.number().int().nonnegative().nullable(),
  stale: z.boolean(),
  autoAvailable: z.boolean(),
});
export type ValuationItemDto = z.infer<typeof ValuationItemDtoSchema>;

export const ValuationFreeSourcesSummaryDtoSchema = z.strictObject({
  fxLatestDay: DaySchema.nullable(),
  fxForeignCurrencies: z.array(CurrencySchema),
  goldPlLatestDay: DaySchema.nullable(),
  goldPlPriceDecimal: z.string().min(1).max(160).nullable(),
  activeWalletCount: z.number().int().nonnegative(),
  activeBondCount: z.number().int().nonnegative(),
});
export type ValuationFreeSourcesSummaryDto = z.infer<
  typeof ValuationFreeSourcesSummaryDtoSchema
>;

export const GetValuationItemsResponseSchema = z.strictObject({
  view: ViewSchema,
  today: DaySchema,
  baseCurrency: CurrencySchema,
  items: z.array(ValuationItemDtoSchema),
  freeSourcesSummary: ValuationFreeSourcesSummaryDtoSchema,
  configuredByokProviders: z.array(MarketProviderIdSchema),
  skippedItemsCount: z.number().int().nonnegative(),
  canWrite: z.boolean(),
});
export type GetValuationItemsResponseDto = z.infer<
  typeof GetValuationItemsResponseSchema
>;

export const ValuationBatchEntryInputSchema = z.strictObject({
  visibility: AccountVisibilitySchema,
  kind: ValuationItemKindSchema,
  instrument: z.string().trim().min(1).max(64),
  mic: z.string().trim().max(16).optional(),
  currency: AccountCurrencyInputSchema,
  priceDecimal: z.string().trim().max(64),
});
export type ValuationBatchEntryInputDto = z.infer<
  typeof ValuationBatchEntryInputSchema
>;

export const PostValuationsBatchBodySchema = z.strictObject({
  valuationDay: DaySchema,
  entries: z.array(ValuationBatchEntryInputSchema),
});
export type PostValuationsBatchBodyDto = z.infer<
  typeof PostValuationsBatchBodySchema
>;

export const PostValuationsBatchResponseSchema = z.strictObject({
  valuationDay: DaySchema,
  savedCount: z.number().int().nonnegative(),
  unchangedCount: z.number().int().nonnegative(),
  supersededCount: z.number().int().nonnegative(),
  quotes: z.array(MarketQuoteDtoSchema),
});
export type PostValuationsBatchResponseDto = z.infer<
  typeof PostValuationsBatchResponseSchema
>;

export const PostRefreshFreeValuationsBodySchema = z.strictObject({});
export type PostRefreshFreeValuationsBodyDto = z.infer<
  typeof PostRefreshFreeValuationsBodySchema
>;

export const RefreshFreeFxResultDtoSchema = z.strictObject({
  status: ValuationRefreshSectionStatusSchema,
  currenciesAttempted: z.array(CurrencySchema),
  currenciesRefreshed: z.array(CurrencySchema),
  quotesSaved: z.number().int().nonnegative(),
  latestDay: DaySchema.nullable(),
  errorMessage: z.string().min(1).max(256).nullable(),
});
export type RefreshFreeFxResultDto = z.infer<
  typeof RefreshFreeFxResultDtoSchema
>;

export const RefreshFreeGoldPlResultDtoSchema = z.strictObject({
  status: z.enum(["ok", "skipped", "error"]),
  latestDay: DaySchema.nullable(),
  priceDecimal: z.string().min(1).max(160).nullable(),
  errorMessage: z.string().min(1).max(256).nullable(),
});
export type RefreshFreeGoldPlResultDto = z.infer<
  typeof RefreshFreeGoldPlResultDtoSchema
>;

export const RefreshFreeWalletItemResultDtoSchema = z.strictObject({
  addressId: UuidSchema,
  visibility: AccountVisibilitySchema,
  chain: CryptoChainSchema,
  coingeckoId: z.string().min(1).max(56),
  status: z.enum(["ok", "failed"]),
  observedAt: InstantSchema.nullable(),
  errorCode: z.string().min(1).max(64).nullable(),
  errorMessage: z.string().min(1).max(256).nullable(),
});
export type RefreshFreeWalletItemResultDto = z.infer<
  typeof RefreshFreeWalletItemResultDtoSchema
>;

export const RefreshFreeWalletsResultDtoSchema = z.strictObject({
  status: ValuationRefreshSectionStatusSchema,
  attemptedCount: z.number().int().nonnegative(),
  refreshedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  results: z.array(RefreshFreeWalletItemResultDtoSchema),
});
export type RefreshFreeWalletsResultDto = z.infer<
  typeof RefreshFreeWalletsResultDtoSchema
>;

export const RefreshFreeBondsResultDtoSchema = z.strictObject({
  status: z.literal("local_computed"),
  activeCount: z.number().int().nonnegative(),
});
export type RefreshFreeBondsResultDto = z.infer<
  typeof RefreshFreeBondsResultDtoSchema
>;

export const PostRefreshFreeValuationsResponseSchema = z.strictObject({
  refreshedAt: InstantSchema,
  overallStatus: z.enum(["ok", "partial", "error"]),
  fx: RefreshFreeFxResultDtoSchema,
  goldPl: RefreshFreeGoldPlResultDtoSchema,
  wallets: RefreshFreeWalletsResultDtoSchema,
  bonds: RefreshFreeBondsResultDtoSchema,
  recomputedScopes: z.number().int().nonnegative(),
});
export type PostRefreshFreeValuationsResponseDto = z.infer<
  typeof PostRefreshFreeValuationsResponseSchema
>;

export const RefreshByokTargetItemSchema = z.strictObject({
  visibility: AccountVisibilitySchema,
  instrument: z.string().trim().min(1).max(64),
});
export type RefreshByokTargetItemDto = z.infer<
  typeof RefreshByokTargetItemSchema
>;

export const PostRefreshByokValuationsBodySchema = z.strictObject({
  view: ViewSchema.optional(),
  items: z.array(RefreshByokTargetItemSchema).min(1).max(25).optional(),
});
export type PostRefreshByokValuationsBodyDto = z.infer<
  typeof PostRefreshByokValuationsBodySchema
>;

export const RefreshByokItemResultDtoSchema = z.strictObject({
  itemKey: z.string().min(1).max(160),
  visibility: AccountVisibilitySchema,
  kind: ValuationItemKindSchema,
  instrument: z.string().min(1).max(64),
  mic: z.string().max(16),
  currency: CurrencySchema,
  status: ValuationByokItemStatusSchema,
  latestPriceDecimal: z.string().min(1).max(160).nullable(),
  latestPriceDay: DaySchema.nullable(),
  source: z.string().min(1).max(64).nullable(),
  errorCode: z.string().min(1).max(64).nullable(),
  errorMessage: z.string().min(1).max(256).nullable(),
});
export type RefreshByokItemResultDto = z.infer<
  typeof RefreshByokItemResultDtoSchema
>;

export const PostRefreshByokValuationsResponseSchema = z.strictObject({
  refreshedAt: InstantSchema,
  refreshedCount: z.number().int().nonnegative(),
  skippedNoKeyCount: z.number().int().nonnegative(),
  entitlementLimitedCount: z.number().int().nonnegative(),
  rateLimitedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  recomputedScopes: z.number().int().nonnegative(),
  results: z.array(RefreshByokItemResultDtoSchema),
});
export type PostRefreshByokValuationsResponseDto = z.infer<
  typeof PostRefreshByokValuationsResponseSchema
>;

// =============================================================================
// Recurring Subscription Splits & Personal Loan Reminders
// =============================================================================

export const SubscriptionSplitModeSchema = z.enum(SUBSCRIPTION_SPLIT_MODES);
export type SubscriptionSplitModeDto = z.infer<
  typeof SubscriptionSplitModeSchema
>;

export const SubscriptionSplitTriggerSourceSchema = z.enum(
  SUBSCRIPTION_SPLIT_TRIGGER_SOURCES,
);
export type SubscriptionSplitTriggerSourceDto = z.infer<
  typeof SubscriptionSplitTriggerSourceSchema
>;

export const SubscriptionSplitParticipantDtoSchema = z.strictObject({
  id: UuidSchema,
  partyId: UuidSchema,
  partyAlias: z.string().min(1).max(120),
  exactMinor: DecimalBigIntStringSchema.nullable(),
  shareWeight: z
    .number()
    .int()
    .min(1)
    .max(MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT)
    .nullable(),
  computedShareMinor: DecimalBigIntStringSchema,
  sortOrder: z.number().int().nonnegative(),
});
export type SubscriptionSplitParticipantDto = z.infer<
  typeof SubscriptionSplitParticipantDtoSchema
>;

export const SubscriptionSplitAccrualItemDtoSchema = z.strictObject({
  personalLoanId: UuidSchema,
  partyId: UuidSchema,
  partyAlias: z.string().min(1).max(120),
  principalMinor: DecimalBigIntStringSchema,
});
export type SubscriptionSplitAccrualItemDto = z.infer<
  typeof SubscriptionSplitAccrualItemDtoSchema
>;

export const SubscriptionSplitAccrualDtoSchema = z.strictObject({
  id: UuidSchema,
  subscriptionId: UuidSchema,
  splitId: UuidSchema,
  periodKey: DaySchema,
  occurredOn: DaySchema,
  dueOn: DaySchema,
  totalMinor: DecimalBigIntStringSchema,
  ownMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  triggerSource: SubscriptionSplitTriggerSourceSchema,
  createdAt: InstantSchema,
  items: z.array(SubscriptionSplitAccrualItemDtoSchema),
});
export type SubscriptionSplitAccrualDto = z.infer<
  typeof SubscriptionSplitAccrualDtoSchema
>;

export const SubscriptionSplitDtoSchema = z.strictObject({
  id: UuidSchema,
  workspaceId: UuidSchema,
  scopeId: UuidSchema,
  ownerUserId: UuidSchema,
  visibility: AccountVisibilitySchema,
  subscriptionId: UuidSchema,
  splitMode: SubscriptionSplitModeSchema,
  ownerIncluded: z.boolean(),
  ownerShareWeight: z
    .number()
    .int()
    .min(1)
    .max(MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT)
    .nullable(),
  dueOffsetDays: z
    .number()
    .int()
    .min(0)
    .max(MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS),
  autoAccrue: z.boolean(),
  enabled: z.boolean(),
  totalMinor: DecimalBigIntStringSchema,
  ownMinor: DecimalBigIntStringSchema,
  receivableMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  participants: z.array(SubscriptionSplitParticipantDtoSchema),
  recentAccruals: z.array(SubscriptionSplitAccrualDtoSchema),
  createdAt: InstantSchema,
  updatedAt: InstantSchema,
  revision: DecimalBigIntStringSchema,
});
export type SubscriptionSplitDto = z.infer<typeof SubscriptionSplitDtoSchema>;

export const UpsertSubscriptionSplitParticipantInputSchema = z
  .strictObject({
    partyId: UuidSchema.optional(),
    partyAlias: z.string().trim().min(1).max(120).optional(),
    exactMinor: PositiveMinorAmountInputSchema.optional(),
    shareWeight: z
      .number()
      .int()
      .min(1)
      .max(MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT)
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.partyId && !data.partyAlias) {
      ctx.addIssue({
        code: "custom",
        path: ["partyAlias"],
        message: "Each participant requires either partyId or partyAlias",
      });
    }
    if (data.partyAlias && detectCardSecretInText(data.partyAlias) !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["partyAlias"],
        message: "Card secrets are forbidden",
        params: { errorCode: "CARD_SECRET_FORBIDDEN" },
      });
    }
  });
export type UpsertSubscriptionSplitParticipantInputDto = z.infer<
  typeof UpsertSubscriptionSplitParticipantInputSchema
>;

export const UpsertSubscriptionSplitBodySchema = z
  .strictObject({
    splitMode: SubscriptionSplitModeSchema,
    ownerIncluded: z.boolean().default(true),
    ownerShareWeight: z
      .number()
      .int()
      .min(1)
      .max(MAX_SUBSCRIPTION_SPLIT_SHARE_WEIGHT)
      .nullable()
      .optional(),
    dueOffsetDays: z
      .number()
      .int()
      .min(0)
      .max(MAX_SUBSCRIPTION_SPLIT_DUE_OFFSET_DAYS)
      .default(7),
    autoAccrue: z.boolean().default(true),
    enabled: z.boolean().default(true),
    expectedRevision: PositiveBigIntStringSchema.optional(),
    expectedSplitId: UuidSchema.nullable().optional(),
    participants: z
      .array(UpsertSubscriptionSplitParticipantInputSchema)
      .min(1)
      .max(MAX_SUBSCRIPTION_SPLIT_PARTICIPANTS),
  })
  .superRefine((data, ctx) => {
    if (data.splitMode === "shares") {
      if (
        data.ownerIncluded &&
        (data.ownerShareWeight === undefined || data.ownerShareWeight === null)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["ownerShareWeight"],
          message:
            'ownerShareWeight is required when splitMode is "shares" and ownerIncluded is true',
        });
      }
      data.participants.forEach((p, idx) => {
        if (p.shareWeight === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["participants", idx, "shareWeight"],
            message: 'shareWeight is required when splitMode is "shares"',
          });
        }
      });
    } else if (data.splitMode === "exact") {
      data.participants.forEach((p, idx) => {
        if (p.exactMinor === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["participants", idx, "exactMinor"],
            message: 'exactMinor is required when splitMode is "exact"',
          });
        }
      });
    }
  });
export type UpsertSubscriptionSplitBodyDto = z.infer<
  typeof UpsertSubscriptionSplitBodySchema
>;

export const SubscriptionSplitResponseSchema = z.strictObject({
  split: SubscriptionSplitDtoSchema.nullable(),
});
export type SubscriptionSplitResponseDto = z.infer<
  typeof SubscriptionSplitResponseSchema
>;

export const DeleteSubscriptionSplitQuerySchema = z.strictObject({
  expectedRevision: PositiveBigIntStringSchema.optional(),
  expectedSplitId: UuidSchema.optional(),
});
export type DeleteSubscriptionSplitQueryDto = z.infer<
  typeof DeleteSubscriptionSplitQuerySchema
>;

export const ListSubscriptionSplitsQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
});
export type ListSubscriptionSplitsQueryDto = z.infer<
  typeof ListSubscriptionSplitsQuerySchema
>;

export const ListSubscriptionSplitsResponseSchema = z.strictObject({
  view: ViewSchema,
  splits: z.array(SubscriptionSplitDtoSchema),
});
export type ListSubscriptionSplitsResponseDto = z.infer<
  typeof ListSubscriptionSplitsResponseSchema
>;

export const AccrueSubscriptionSplitBodySchema = z.strictObject({
  periodKey: DaySchema.optional(),
  periodDate: DaySchema.optional(),
  occurredOn: DaySchema.optional(),
});
export type AccrueSubscriptionSplitBodyDto = z.infer<
  typeof AccrueSubscriptionSplitBodySchema
>;

export const AccrueSubscriptionSplitResponseSchema = z.strictObject({
  created: z.boolean(),
  accrued: z.boolean(),
  alreadyAccrued: z.boolean(),
  accrual: SubscriptionSplitAccrualDtoSchema,
  claims: z.array(PersonalLoanDtoSchema),
});
export type AccrueSubscriptionSplitResponseDto = z.infer<
  typeof AccrueSubscriptionSplitResponseSchema
>;

export const PersonalLoanReminderItemDtoSchema = z.strictObject({
  claimId: UuidSchema,
  partyId: UuidSchema,
  partyAlias: z.string().min(1).max(120),
  openMinor: DecimalBigIntStringSchema,
  currency: CurrencySchema,
  dueOn: DaySchema.nullable(),
  overdueDays: z.number().int().nonnegative(),
  subscriptionId: UuidSchema.nullable(),
  label: z.string().min(1).max(240).nullable(),
  note: z.string().max(500).nullable(),
  subject: z.string().min(1).max(300),
  body: z.string().min(1).max(2000),
  whatsappUrl: z.string().min(1).max(4096).startsWith("https://wa.me/?text="),
  smsUrl: z.string().min(1).max(4096).startsWith("sms:?body="),
  mailtoUrl: z.string().min(1).max(4096).startsWith("mailto:?subject="),
});
export type PersonalLoanReminderItemDto = z.infer<
  typeof PersonalLoanReminderItemDtoSchema
>;

export const PersonalLoanRemindersQuerySchema = z.strictObject({
  view: ViewSchema.optional(),
  asOf: DaySchema.optional(),
  windowDays: z.coerce.number().int().min(0).max(90).optional(),
  partyId: UuidSchema.optional(),
});
export type PersonalLoanRemindersQueryDto = z.infer<
  typeof PersonalLoanRemindersQuerySchema
>;

export const PersonalLoanRemindersResponseSchema = z.strictObject({
  view: ViewSchema,
  asOf: DaySchema,
  windowDays: z.number().int().min(0).max(90).optional(),
  blikPhone: z.string().nullable(),
  items: z.array(PersonalLoanReminderItemDtoSchema),
  overdue: z.array(PersonalLoanReminderItemDtoSchema).optional(),
  upcoming: z.array(PersonalLoanReminderItemDtoSchema).optional(),
  overdueCount: z.number().int().nonnegative().optional(),
  upcomingCount: z.number().int().nonnegative().optional(),
});
export type PersonalLoanRemindersResponseDto = z.infer<
  typeof PersonalLoanRemindersResponseSchema
>;

export function validateOutput<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new ResponseValidationError(
      "Response payload failed strict output contract validation",
      {
        details: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message:
            issue.code === "unrecognized_keys"
              ? "Unrecognized field(s) in response"
              : issue.message,
        })),
        cause: parsed.error,
      },
    );
  }
  return parsed.data;
}
