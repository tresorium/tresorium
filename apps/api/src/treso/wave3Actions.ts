import type {
  CreateBusinessCostBodyDto,
  CreateManualCryptoPositionBodyDto,
  CreateMetalLotBodyDto,
  CreatePropertyBodyDto,
  CreateTradeBodyDto,
  UpdateGoalBodyDto,
  UpdateRuleBodyDto,
} from "@tresorium/contracts";
import {
  type AssetCostKind,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertNoCryptoSecretsInText,
  assertPgBigInt,
  assertPurityPerMille,
  assertReleasedModules,
  assertValidTradePayload,
  type BudgetPeriodKind,
  ConflictError,
  type Ctx,
  type Day,
  enabled,
  ForbiddenError,
  getDependentModules,
  getInstrument,
  getPortfolio,
  getRequiredModules,
  getWorkspaceModulesState,
  type GoalFundingMode,
  type Id,
  inferCryptoAssetDefaults,
  isModuleKey,
  isUuid,
  isWorkspaceKind,
  MODULE_KEYS,
  type ModuleKey,
  type MoneyTx,
  normalizeCryptoManualChain,
  normalizeCurrency,
  NotFoundError,
  parsePositiveDecimalToRatio,
  type PropertyAssetKind,
  type Quote,
  type Scope,
  type SupportedCurrency,
  type Trade,
  TRESO_EXCLUDED_SECURITY_MODULES,
  validateModules,
  ValidationError,
  type View,
  type Visibility,
  WAVE3_ACTION_METADATA,
  type Wave3ProposalKind,
} from "@tresorium/core";
import {
  deserializeRuleFilters,
  serializeRuleFilters,
  validateRuleFilters,
} from "@tresorium/core/rules";
import type { Tx } from "@tresorium/db";
import { fix } from "@tresorium/providers";
import { getTodayInTimeZone, resolveTargetScope } from "../accounts.js";
import { linkAssetParts } from "../assetCosts.js";
import {
  createPropertyAsset,
  resolvePropertyOrNotFound,
} from "../assets.js";
import { ensureAndPublishScopeWealth } from "../backfill.js";
import {
  createBondPosition,
  validateBondSeriesForWorkspace,
} from "../bonds.js";
import { updateBudgetApi } from "../budgets.js";
import { createManualCryptoPosition } from "../crypto.js";
import { archiveGoal, unarchiveGoal, updateGoal } from "../goals.js";
import { createMetalLot } from "../metals.js";
import {
  createPortfolioTrade,
  prepareTradeCashFx,
} from "../portfolios.js";
import { updateWorkspacePreferences } from "../preferences.js";
import {
  MANUAL_ENTRY_KEY_FINGERPRINT,
  MANUAL_ENTRY_QUOTE_SOURCE,
  upsertScopedManualQuotes,
} from "../quotes.js";
import { createBusinessCostAllocation } from "../reserves.js";
import { updateRuleApi } from "../rules.js";
import {
  createTransaction,
  prepareCreateTransactionFx,
} from "../transactions.js";
import {
  parseBatchPriceDecimalToRatio,
  resolveBatchEntryCanonicalKey,
} from "../valuations.js";
import type {
  ActionExecutionResult,
  ActionProposalDbRow,
  ApproveActionProposalOptions,
  NormalizedProposalInput,
  PrepareActionProposalApprovalOptions,
  PreparedApprovalContext,
  ServerActionDefinition,
  WorkspaceMeta,
} from "./actionRegistry.js";

export interface Wave3ActionRegistryHelpers {
  readonly resolveCreateStorageAndTargetScope: (
    tx: Tx,
    ctx: Ctx,
    callerView: View,
    metaAllowVisibilityOverride: boolean,
    requestedVisibility: Visibility | undefined,
    inferredVisibility?: Visibility,
  ) => Promise<{
    readonly storageScope: Scope;
    readonly targetScope: Scope;
    readonly allowVisibilityOverride: boolean;
  }>;
  readonly assertCategoryInScope: (
    tx: Tx,
    categoryId: Id,
    expectedScopeId: Id,
    options?: {
      readonly requireKind?: "expense" | "income";
      readonly notFoundCode?: string;
    },
  ) => Promise<{ readonly id: string; readonly scope_id: string; readonly kind: string }>;
  readonly loadVisibleAccount: (
    tx: Tx,
    accountId: Id,
    options?: { readonly forShare?: boolean },
  ) => Promise<{
    readonly id: string;
    readonly workspace_id: string;
    readonly scope_id: string;
    readonly owner_user_id: string;
    readonly visibility: Visibility;
    readonly currency: string;
    readonly archived_at: Date | string | null;
  }>;
  readonly getWorkspaceMeta: (tx: Tx) => Promise<WorkspaceMeta>;
}

const EXCLUDED_SECURITY_MODULE_SET: ReadonlySet<string> = new Set(
  TRESO_EXCLUDED_SECURITY_MODULES,
);

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function assertCallerViewMatchesVisibility(
  callerView: View,
  visibility: Visibility,
  entityLabel: string,
): void {
  if (callerView === "mine" && visibility !== "private") {
    throw new ValidationError(
      `${entityLabel} does not belong to the active private view`,
      { code: "SCOPE_MISMATCH" },
    );
  }
  if (callerView === "ours" && visibility !== "shared") {
    throw new ValidationError(
      `${entityLabel} does not belong to the active shared view`,
      { code: "SCOPE_MISMATCH" },
    );
  }
}

function normalizeIsoInstantInput(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${assertIsoDay(trimmed)}T12:00:00.000Z`;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError("Invalid ISO-8601 timestamp or date", {
      code: "INVALID_INSTANT",
    });
  }
  return parsed.toISOString();
}

function escapeRe2Literal(pattern: string): string {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildRuleFiltersFromPattern(
  pattern: string,
  matchField: "payee" | "title" | "both",
) {
  const trimmed = pattern.trim();
  if (matchField === "payee") {
    return { payee: trimmed };
  }
  if (matchField === "title") {
    return { title: trimmed };
  }
  return {
    regex: escapeRe2Literal(trimmed),
    regexField: "both" as const,
  };
}

function extractRuleTextFilterSnapshot(rawFilters: unknown): {
  readonly filters: ReturnType<typeof deserializeRuleFilters>;
  readonly pattern: string | null;
  readonly matchField: "payee" | "title" | "both" | null;
  readonly isRegex: boolean;
  readonly hasNonTextFilters: boolean;
} {
  const filters = deserializeRuleFilters(rawFilters);
  const isRegex =
    typeof filters.regex === "string" && filters.regex.length > 0;
  const hasNonTextFilters =
    filters.accountId !== undefined ||
    filters.minAmountMinor !== undefined ||
    filters.maxAmountMinor !== undefined;
  const matchField: "payee" | "title" | "both" | null = isRegex
    ? (filters.regexField ?? "both")
    : filters.payee !== undefined && filters.title !== undefined
      ? "both"
      : filters.payee !== undefined
        ? "payee"
        : filters.title !== undefined
          ? "title"
          : null;
  const pattern: string | null = isRegex
    ? filters.regex!
    : (filters.payee ?? filters.title ?? null);
  return {
    filters,
    pattern,
    matchField,
    isRegex,
    hasNonTextFilters,
  };
}

function mergeRuleFiltersPreservingNonText(
  existing: ReturnType<typeof deserializeRuleFilters>,
  pattern: string,
  matchField: "payee" | "title" | "both",
): ReturnType<typeof deserializeRuleFilters> {
  return {
    ...(existing.accountId !== undefined ? { accountId: existing.accountId } : {}),
    ...(existing.minAmountMinor !== undefined
      ? { minAmountMinor: existing.minAmountMinor }
      : {}),
    ...(existing.maxAmountMinor !== undefined
      ? { maxAmountMinor: existing.maxAmountMinor }
      : {}),
    ...buildRuleFiltersFromPattern(pattern, matchField),
  };
}

async function assertBusinessWorkspaceAndModule(tx: Tx): Promise<{
  readonly kind: string;
  readonly country: string;
  readonly baseCurrency: SupportedCurrency;
}> {
  const res = await tx.client.query<{
    kind: string;
    country: string;
    base_currency: string;
  }>(
    `SELECT kind, country, base_currency
     FROM public.workspaces
     WHERE id = app_rls.ctx_workspace_id()
     LIMIT 1`,
  );
  const ws = res.rows[0];
  if (!ws) {
    throw new NotFoundError("Workspace not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (ws.kind !== "business") {
    throw new ForbiddenError(
      "Business cost allocations are only available inside a business workspace",
      { code: "BUSINESS_WORKSPACE_REQUIRED" },
    );
  }
  if (!(await enabled(tx, "business"))) {
    throw new ForbiddenError(
      "Module 'business' is disabled for this workspace",
      { code: "MODULE_DISABLED" },
    );
  }
  return {
    kind: ws.kind,
    country: ws.country,
    baseCurrency: normalizeCurrency(ws.base_currency),
  };
}

interface OutflowTxLookupRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly amount_minor: string;
  readonly currency: string;
  readonly status: string;
  readonly voided_at: Date | string | null;
  readonly posting_kind: string;
  readonly owner_transfer: boolean;
  readonly booked_on: string;
  readonly revision: string;
}

async function loadPostedOrdinaryOutflowTx(
  tx: Tx,
  transactionId: Id,
): Promise<OutflowTxLookupRow> {
  if (!isUuid(transactionId)) {
    throw new ValidationError("Invalid transactionId: expected UUID", {
      code: "INVALID_TRANSACTION_ID",
    });
  }
  const res = await tx.client.query<OutflowTxLookupRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       amount_minor::text AS amount_minor,
       currency, status, voided_at, posting_kind, owner_transfer,
       booked_on::text AS booked_on,
       revision::text AS revision
     FROM public.transactions
     WHERE id = $1::uuid
     LIMIT 1`,
    [transactionId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Transaction not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (row.status !== "posted" || row.voided_at !== null) {
    throw new ConflictError("Transaction must be posted and not voided", {
      code: "TRANSACTION_VOIDED",
    });
  }
  if (row.posting_kind !== "ordinary" || row.owner_transfer) {
    throw new ValidationError(
      "Transaction must be an ordinary non-owner-transfer outflow",
      { code: "INVALID_COST_TRANSACTION" },
    );
  }
  if (BigInt(row.amount_minor) >= 0n) {
    throw new ValidationError("Cost allocation requires an outflow transaction", {
      code: "INVALID_COST_TRANSACTION",
    });
  }
  return row;
}

function buildCreateTradeBodyFromMerged(
  merged: Record<string, unknown>,
): CreateTradeBodyDto {
  const portfolioId = String(merged.portfolioId ?? "");
  const occurredAt = normalizeIsoInstantInput(String(merged.occurredAt ?? ""));
  const taxDay =
    typeof merged.taxDay === "string" && merged.taxDay.trim().length > 0
      ? assertIsoDay(merged.taxDay)
      : assertIsoDay(occurredAt.slice(0, 10));
  const kind = merged.kind as CreateTradeBodyDto["kind"];

  const instrumentId =
    typeof merged.instrumentId === "string" && isUuid(merged.instrumentId)
      ? merged.instrumentId
      : null;
  const rawInstrument = asPlainRecord(merged.instrument);
  const instrument =
    !instrumentId && rawInstrument
      ? {
          symbol: String(rawInstrument.symbol ?? "").trim(),
          name: String(rawInstrument.name ?? "").trim(),
          kind: rawInstrument.kind as NonNullable<
            CreateTradeBodyDto["instrument"]
          >["kind"],
          currency: normalizeCurrency(String(rawInstrument.currency ?? "")),
          ...(typeof rawInstrument.isin === "string"
            ? { isin: rawInstrument.isin }
            : {}),
          ...(typeof rawInstrument.mic === "string"
            ? { mic: rawInstrument.mic }
            : {}),
          ...(typeof rawInstrument.scale === "number"
            ? { scale: rawInstrument.scale }
            : {}),
        }
      : undefined;

  const quantity =
    typeof merged.quantityAtoms === "string" &&
    merged.quantityAtoms.trim().length > 0
      ? {
          atoms: merged.quantityAtoms.trim(),
          scale:
            typeof merged.quantityScale === "number"
              ? Math.trunc(merged.quantityScale)
              : 8,
        }
      : null;

  const gross =
    typeof merged.grossMinor === "string" &&
    merged.grossMinor.trim().length > 0 &&
    typeof merged.grossCurrency === "string"
      ? {
          minor: merged.grossMinor.trim(),
          currency: normalizeCurrency(merged.grossCurrency),
        }
      : null;

  const fee =
    typeof merged.feeMinor === "string" &&
    merged.feeMinor.trim().length > 0 &&
    typeof merged.feeCurrency === "string"
      ? {
          minor: merged.feeMinor.trim(),
          currency: normalizeCurrency(merged.feeCurrency),
        }
      : null;

  const splitRatio =
    typeof merged.splitRatioN === "string" &&
    typeof merged.splitRatioD === "string"
      ? { n: merged.splitRatioN.trim(), d: merged.splitRatioD.trim() }
      : null;

  return {
    portfolioId,
    ...(instrumentId ? { instrumentId } : {}),
    ...(instrument ? { instrument } : {}),
    kind,
    occurredAt,
    taxDay,
    ...(quantity ? { quantity } : {}),
    ...(gross ? { gross } : {}),
    ...(fee ? { fee } : {}),
    ...(splitRatio ? { splitRatio } : {}),
    ...(typeof merged.settlementAccountId === "string"
      ? { settlementAccountId: merged.settlementAccountId }
      : {}),
    ...(typeof merged.linkedTransactionId === "string"
      ? { linkedTransactionId: merged.linkedTransactionId }
      : {}),
    postCashMovement: merged.postCashMovement === true,
  };
}

function buildCoreTradeForValidation(body: CreateTradeBodyDto): Trade {
  return {
    portfolioId: body.portfolioId,
    instrument: body.instrumentId ?? body.instrument ?? null,
    kind: body.kind,
    occurredAt: body.occurredAt,
    taxDay: body.taxDay,
    quantity: body.quantity
      ? { atoms: BigInt(body.quantity.atoms), scale: body.quantity.scale }
      : null,
    gross: body.gross
      ? { minor: BigInt(body.gross.minor), currency: body.gross.currency }
      : null,
    fee: body.fee
      ? { minor: BigInt(body.fee.minor), currency: body.fee.currency }
      : null,
    splitRatio: body.splitRatio
      ? { n: BigInt(body.splitRatio.n), d: BigInt(body.splitRatio.d) }
      : null,
    ...(body.settlementAccountId !== undefined
      ? { settlementAccountId: body.settlementAccountId }
      : {}),
    ...(body.linkedTransactionId !== undefined
      ? { linkedTransactionId: body.linkedTransactionId }
      : {}),
    postCashMovement: body.postCashMovement ?? false,
  };
}

export async function computeAndValidateWorkspaceModulesTransition(
  tx: Tx,
  rawEnableModules: readonly ModuleKey[],
  rawDisableModules: readonly ModuleKey[],
  expectedRevision?: bigint,
  options: { readonly forUpdate?: boolean } = {},
): Promise<{
  readonly currentRevision: bigint;
  readonly currentEnabled: ModuleKey[];
  readonly enableModules: ModuleKey[];
  readonly disableModules: ModuleKey[];
  readonly autoAddedParentModules: ModuleKey[];
  readonly nextEnabled: ModuleKey[];
}> {
  let wsState: Awaited<ReturnType<typeof getWorkspaceModulesState>>;
  if (options.forUpdate) {
    const lockRes = await tx.client.query<{
      id: string;
      kind: string;
      enabled_modules: unknown;
      revision: string;
    }>(
      `SELECT id, kind, enabled_modules, revision::text AS revision
       FROM public.workspaces
       WHERE id = app_rls.ctx_workspace_id()
       FOR UPDATE`,
    );
    const locked = lockRes.rows[0];
    if (!locked || !isWorkspaceKind(locked.kind)) {
      throw new NotFoundError("Workspace not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    const normalizedEnabled: ModuleKey[] = [];
    const seen = new Set<ModuleKey>();
    if (Array.isArray(locked.enabled_modules)) {
      for (const item of locked.enabled_modules) {
        if (isModuleKey(item) && !seen.has(item)) {
          seen.add(item);
          normalizedEnabled.push(item);
        }
      }
    }
    wsState = {
      workspaceId: locked.id,
      workspaceKind: locked.kind,
      enabledModules: normalizedEnabled,
      revision: BigInt(locked.revision),
    };
  } else {
    wsState = await getWorkspaceModulesState(tx);
  }
  if (
    expectedRevision !== undefined &&
    wsState.revision !== expectedRevision
  ) {
    throw new ConflictError(
      "Workspace module preferences were modified concurrently",
      {
        code: "REVISION_CONFLICT",
        details: {
          expectedRevision: expectedRevision.toString(10),
          currentRevision: wsState.revision.toString(10),
        },
      },
    );
  }

  const enableModules = [...new Set(rawEnableModules)];
  const disableModules = [...new Set(rawDisableModules)];
  if (enableModules.length === 0 && disableModules.length === 0) {
    throw new ValidationError(
      "At least one module must be provided in enableModules or disableModules",
      { code: "VALIDATION_ERROR" },
    );
  }

  const disableSet = new Set<ModuleKey>(disableModules);
  for (const mod of enableModules) {
    if (disableSet.has(mod)) {
      throw new ValidationError(
        `Module '${mod}' cannot appear in both enableModules and disableModules`,
        { code: "VALIDATION_ERROR" },
      );
    }
  }

  // Hard security exclusion: ai_assistant, emergency_vault, broker_sync, inbox
  for (const mod of [...enableModules, ...disableModules]) {
    if (EXCLUDED_SECURITY_MODULE_SET.has(mod)) {
      throw new ValidationError(
        `Security-sensitive module '${mod}' cannot be toggled via Treso proposals; manage it directly in Settings`,
        { code: "FORBIDDEN_MODULE_TOGGLE", details: { module: mod } },
      );
    }
  }

  const currentSet = new Set<ModuleKey>(wsState.enabledModules);
  const enableSet = new Set<ModuleKey>(enableModules);
  const autoAddedSet = new Set<ModuleKey>();

  // Auto-add required parent dependencies on enable (explicitly disclosed!)
  for (const mod of enableModules) {
    const requiredParents = getRequiredModules(mod);
    for (const parent of requiredParents) {
      if (EXCLUDED_SECURITY_MODULE_SET.has(parent)) {
        throw new ValidationError(
          `Enabling '${mod}' would require security-excluded module '${parent}'`,
          { code: "FORBIDDEN_MODULE_TOGGLE", details: { module: parent } },
        );
      }
      if (disableSet.has(parent)) {
        throw new ValidationError(
          `Cannot disable '${parent}' while enabling dependent module '${mod}'`,
          {
            code: "MODULE_DEPENDENCY_CONFLICT",
            details: { module: parent, dependent: mod },
          },
        );
      }
      if (!currentSet.has(parent) && !enableSet.has(parent)) {
        autoAddedSet.add(parent);
      }
    }
  }

  const autoAddedParentModules = MODULE_KEYS.filter((k) => autoAddedSet.has(k));

  const nextSet = new Set<ModuleKey>(wsState.enabledModules);
  for (const mod of enableModules) nextSet.add(mod);
  for (const parent of autoAddedParentModules) nextSet.add(parent);
  for (const mod of disableModules) nextSet.delete(mod);

  const nextEnabled = MODULE_KEYS.filter((k) => nextSet.has(k));

  // Fail closed if disabling any parent module while an active dependent is NOT listed in disableModules!
  for (const disabledMod of disableModules) {
    const remainingDependents = getDependentModules(disabledMod, nextEnabled);
    if (remainingDependents.length > 0) {
      throw new ValidationError(
        `Cannot disable '${disabledMod}' while active dependent module(s) remain enabled: ${remainingDependents.join(", ")}`,
        {
          code: "MODULE_DEPENDENCY_CONFLICT",
          details: {
            module: disabledMod,
            activeDependents: remainingDependents,
          },
        },
      );
    }
  }

  // Enforce workspace kind (e.g. business only in business workspace) & release allowlist
  validateModules(nextEnabled, wsState.workspaceKind);
  assertReleasedModules(nextEnabled);

  return {
    currentRevision: wsState.revision,
    currentEnabled: [...wsState.enabledModules],
    enableModules,
    disableModules,
    autoAddedParentModules,
    nextEnabled,
  };
}

export function createWave3ServerRegistry(
  helpers: Wave3ActionRegistryHelpers,
): Readonly<Record<Wave3ProposalKind, ServerActionDefinition<Wave3ProposalKind>>> {
  return {
    // -------------------------------------------------------------------------
    // 1. propose_manual_valuation (upsertScopedManualQuotes + wealth_days recompute)
    // -------------------------------------------------------------------------
    propose_manual_valuation: {
      kind: "propose_manual_valuation",
      async validateAndNormalize(tx, ctx, callerView, rawParsed, { workspaceMeta }) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          kind: "equity" | "crypto" | "metal";
          instrument: string;
          mic?: string | null;
          currency: string;
          priceDecimal: string;
          valuationDay: Day;
          scopeVisibility?: Visibility;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.instrument, "instrument");

        const today = getTodayInTimeZone(workspaceMeta.timezone);
        const valuationDay = assertIsoDay(args.valuationDay);
        if (valuationDay > today) {
          throw new ValidationError(
            `valuationDay (${valuationDay}) cannot be in the future (today is ${today})`,
            { code: "FUTURE_VALUATION_DAY" },
          );
        }

        const currency = normalizeCurrency(args.currency);
        parseBatchPriceDecimalToRatio(args.priceDecimal);
        const canonical = resolveBatchEntryCanonicalKey({
          kind: args.kind,
          instrument: args.instrument,
          ...(args.mic ? { mic: args.mic } : {}),
          currency,
        });

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE3_ACTION_METADATA.propose_manual_valuation.allowVisibilityOverride,
            args.scopeVisibility,
            "shared",
          );

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            kind: args.kind,
            instrument: canonical.canonicalInstrument,
            mic: canonical.mic || null,
            basis: canonical.basis,
            currency,
            priceDecimal: args.priceDecimal.trim(),
            valuationDay,
            scopeVisibility: targetScope.visibility,
            targetVisibility: targetScope.visibility,
            allowVisibilityOverride,
          },
        };
      },

      async executeInTx(
        tx,
        ctx,
        _row,
        merged,
        _effectiveTitle,
        effectiveTargetVisibility,
      ) {
        const wsMeta = await helpers.getWorkspaceMeta(tx);
        const nowIso = new Date().toISOString();
        const today = getTodayInTimeZone(wsMeta.timezone, new Date(nowIso));
        const valuationDay = assertIsoDay(String(merged.valuationDay ?? ""));
        if (valuationDay > today) {
          throw new ValidationError(
            `valuationDay (${valuationDay}) cannot be in the future (today is ${today})`,
            { code: "FUTURE_VALUATION_DAY" },
          );
        }

        const kind = merged.kind as "equity" | "crypto" | "metal";
        const currency = normalizeCurrency(String(merged.currency ?? ""));
        const priceDecimal = String(merged.priceDecimal ?? "").trim();
        const ratio = parseBatchPriceDecimalToRatio(priceDecimal);
        const micRaw =
          typeof merged.mic === "string" && merged.mic.trim().length > 0
            ? merged.mic.trim()
            : undefined;
        const canonical = resolveBatchEntryCanonicalKey({
          kind,
          instrument: String(merged.instrument ?? ""),
          ...(micRaw !== undefined ? { mic: micRaw } : {}),
          currency,
        });

        const execScope = await resolveTargetScope(
          tx,
          ctx,
          effectiveTargetVisibility,
        );
        const persisted = await upsertScopedManualQuotes(
          tx,
          execScope,
          [
            {
              day: valuationDay,
              instrument: canonical.canonicalInstrument,
              mic: canonical.mic,
              currency,
              value: ratio,
              basis: canonical.basis,
              quotedAt: `${valuationDay}T17:00:00.000Z`,
            },
          ],
          {
            source: MANUAL_ENTRY_QUOTE_SOURCE,
            byokKeyFingerprint: MANUAL_ENTRY_KEY_FINGERPRINT,
            nowIso,
          },
        );

        await ensureAndPublishScopeWealth(
          tx,
          ctx,
          execScope,
          valuationDay,
          today,
        );

        return {
          appliedResourceId: null,
          appliedResourceKind: "valuation",
          appliedScopeId: execScope.scope_id,
          appliedSummary: {
            instrument: canonical.canonicalInstrument,
            mic: canonical.mic,
            currency,
            valuationDay,
            priceDecimal,
            savedCount: persisted.savedCount,
            unchangedCount: persisted.unchangedCount,
            supersededCount: persisted.supersededCount,
            wealthRecomputedFromDay: valuationDay,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 2. propose_crypto_holding
    // -------------------------------------------------------------------------
    propose_crypto_holding: {
      kind: "propose_crypto_holding",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          symbol: string;
          chain: CreateManualCryptoPositionBodyDto["chain"];
          coingeckoId?: string | null;
          tradeKind?: CreateManualCryptoPositionBodyDto["tradeKind"];
          quantityAtoms: string;
          quantityScale?: number;
          costBasisMinor?: string | null;
          costBasisCurrency?: string | null;
          feeMinor?: string | null;
          feeCurrency?: string | null;
          acquiredAt: string;
          taxDay?: Day;
          notes?: string | null;
          scopeVisibility?: Visibility;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCryptoSecretsInText(args.title, "title", "prose");
        assertNoCryptoSecretsInText(args.rationale, "rationale", "prose");
        if (args.notes) {
          assertNoCardSecretsInText(args.notes, "notes");
          assertNoCryptoSecretsInText(args.notes, "notes", "prose");
        }

        const assetMeta = inferCryptoAssetDefaults(
          args.symbol,
          normalizeCryptoManualChain(args.chain),
          args.coingeckoId ?? undefined,
        );
        const tradeKind = args.tradeKind ?? "buy";
        const atoms = BigInt(args.quantityAtoms);
        if (atoms < 0n || (tradeKind !== "fee" && atoms <= 0n)) {
          throw new ValidationError(
            "Quantity must be non-negative (strictly positive unless fee)",
            { code: "INVALID_QUANTITY" },
          );
        }
        const scale = args.quantityScale ?? assetMeta.scale;
        const acquiredAt = normalizeIsoInstantInput(args.acquiredAt);
        const taxDay = args.taxDay
          ? assertIsoDay(args.taxDay)
          : assertIsoDay(acquiredAt.slice(0, 10));

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE3_ACTION_METADATA.propose_crypto_holding.allowVisibilityOverride,
            args.scopeVisibility,
            "shared",
          );

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            symbol: assetMeta.symbol,
            chain: assetMeta.chain,
            coingeckoId: assetMeta.coingeckoId,
            tradeKind,
            quantityAtoms: atoms.toString(10),
            quantityScale: scale,
            costBasisMinor: args.costBasisMinor ?? null,
            costBasisCurrency: args.costBasisCurrency
              ? normalizeCurrency(args.costBasisCurrency)
              : null,
            feeMinor: args.feeMinor ?? null,
            feeCurrency: args.feeCurrency
              ? normalizeCurrency(args.feeCurrency)
              : null,
            acquiredAt,
            taxDay,
            notes: args.notes?.trim() || null,
            scopeVisibility: targetScope.visibility,
            targetVisibility: targetScope.visibility,
            allowVisibilityOverride,
          },
        };
      },

      async executeInTx(
        tx,
        ctx,
        _row,
        merged,
        _effectiveTitle,
        effectiveTargetVisibility,
        _prepared,
        options,
      ) {
        const acquiredAt = normalizeIsoInstantInput(
          String(merged.acquiredAt ?? ""),
        );
        const taxDay =
          typeof merged.taxDay === "string" && merged.taxDay.trim().length > 0
            ? assertIsoDay(merged.taxDay)
            : assertIsoDay(acquiredAt.slice(0, 10));
        const hasCostMinor =
          typeof merged.costBasisMinor === "string" &&
          merged.costBasisMinor.trim().length > 0;
        const hasCostCurrency =
          typeof merged.costBasisCurrency === "string" &&
          merged.costBasisCurrency.trim().length > 0;
        if (hasCostMinor !== hasCostCurrency) {
          throw new ValidationError(
            "costBasisMinor and costBasisCurrency must be provided together",
            { code: "INVALID_AMOUNT" },
          );
        }
        const hasFeeMinor =
          typeof merged.feeMinor === "string" &&
          merged.feeMinor.trim().length > 0;
        const hasFeeCurrency =
          typeof merged.feeCurrency === "string" &&
          merged.feeCurrency.trim().length > 0;
        if (hasFeeMinor !== hasFeeCurrency) {
          throw new ValidationError(
            "feeMinor and feeCurrency must be provided together",
            { code: "INVALID_AMOUNT" },
          );
        }

        const input: CreateManualCryptoPositionBodyDto = {
          symbol: String(merged.symbol ?? ""),
          chain: merged.chain as CreateManualCryptoPositionBodyDto["chain"],
          ...(typeof merged.coingeckoId === "string"
            ? { coingeckoId: merged.coingeckoId }
            : {}),
          tradeKind:
            (merged.tradeKind as CreateManualCryptoPositionBodyDto["tradeKind"]) ??
            "buy",
          quantity: {
            atoms: String(merged.quantityAtoms ?? "0"),
            scale: Number(merged.quantityScale ?? 8),
          },
          ...(hasCostMinor && hasCostCurrency
            ? {
                costBasis: {
                  minor: (merged.costBasisMinor as string).trim(),
                  currency: normalizeCurrency(merged.costBasisCurrency as string),
                },
              }
            : {}),
          ...(hasFeeMinor && hasFeeCurrency
            ? {
                fee: {
                  minor: (merged.feeMinor as string).trim(),
                  currency: normalizeCurrency(merged.feeCurrency as string),
                },
              }
            : {}),
          acquiredAt,
          taxDay,
          ...(typeof merged.notes === "string" ? { notes: merged.notes } : {}),
          visibility: effectiveTargetVisibility,
        };
        const created = await createManualCryptoPosition(tx, ctx, input, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        });
        return {
          appliedResourceId: created.id,
          appliedResourceKind: "holding",
          appliedScopeId: created.scopeId,
          appliedSummary: {
            positionId: created.id,
            symbol: created.symbol,
            chain: created.chain,
            atoms: created.quantity.atoms,
            scale: created.quantity.scale,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 3. propose_metal_holding
    // -------------------------------------------------------------------------
    propose_metal_holding: {
      kind: "propose_metal_holding",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          metalCode: CreateMetalLotBodyDto["metalCode"];
          name: string;
          form: CreateMetalLotBodyDto["form"];
          units?: number;
          grossWeight: string;
          grossUnit?: CreateMetalLotBodyDto["grossUnit"];
          purityPerMille?: string;
          acquiredOn: Day;
          costMinor: string;
          costCurrency: string;
          spreadBps?: number;
          notes?: string | null;
          scopeVisibility?: Visibility;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.name, "name");
        if (args.notes) assertNoCardSecretsInText(args.notes, "notes");

        const purityStr = (args.purityPerMille ?? "999.9").trim();
        parsePositiveDecimalToRatio(args.grossWeight, 12);
        assertPurityPerMille(parsePositiveDecimalToRatio(purityStr, 6));
        const acquiredOn = assertIsoDay(args.acquiredOn);
        const costCurrency = normalizeCurrency(args.costCurrency);
        const costMinor = assertPgBigInt(BigInt(args.costMinor), "costMinor");

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE3_ACTION_METADATA.propose_metal_holding.allowVisibilityOverride,
            args.scopeVisibility,
            "shared",
          );

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            metalCode: args.metalCode,
            name: args.name.trim(),
            form: args.form,
            units: args.units ?? 1,
            grossWeight: args.grossWeight.trim(),
            grossUnit: args.grossUnit ?? "g",
            purityPerMille: purityStr,
            acquiredOn,
            costMinor: costMinor.toString(10),
            costCurrency,
            spreadBps: args.spreadBps ?? 0,
            notes: args.notes?.trim() || null,
            scopeVisibility: targetScope.visibility,
            targetVisibility: targetScope.visibility,
            allowVisibilityOverride,
          },
        };
      },

      async executeInTx(
        tx,
        ctx,
        _row,
        merged,
        _effectiveTitle,
        effectiveTargetVisibility,
        _prepared,
        options,
      ) {
        const input: CreateMetalLotBodyDto = {
          metalCode: merged.metalCode as CreateMetalLotBodyDto["metalCode"],
          name: String(merged.name ?? "").trim(),
          form: merged.form as CreateMetalLotBodyDto["form"],
          units:
            typeof merged.units === "number" ? Math.trunc(merged.units) : 1,
          grossWeight: String(merged.grossWeight ?? ""),
          grossUnit: (merged.grossUnit as "g" | "oz") ?? "g",
          purityPerMille: String(merged.purityPerMille ?? "999.9"),
          acquiredOn: assertIsoDay(String(merged.acquiredOn ?? "")),
          cost: {
            minor: String(merged.costMinor ?? "0"),
            currency: normalizeCurrency(String(merged.costCurrency ?? "PLN")),
          },
          spreadBps:
            typeof merged.spreadBps === "number"
              ? Math.trunc(merged.spreadBps)
              : 0,
          ...(typeof merged.notes === "string" ? { notes: merged.notes } : {}),
          visibility: effectiveTargetVisibility,
        };
        const created = await createMetalLot(tx, ctx, input, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        });
        return {
          appliedResourceId: created.id,
          appliedResourceKind: "holding",
          appliedScopeId: created.scopeId,
          appliedSummary: {
            lotId: created.id,
            metalCode: created.metalCode,
            name: created.name,
            units: created.units,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 4. propose_bond_lot
    // -------------------------------------------------------------------------
    propose_bond_lot: {
      kind: "propose_bond_lot",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          series: string;
          units: number;
          boughtOn: Day;
          portfolioId?: Id | null;
          notes?: string | null;
          scopeVisibility?: Visibility;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.series, "series");
        if (args.notes) assertNoCardSecretsInText(args.notes, "notes");

        const boughtOn = assertIsoDay(args.boughtOn);
        const { normalizedSeries } = await validateBondSeriesForWorkspace(tx, {
          series: args.series,
          units: args.units,
          boughtOn,
        });

        let inferredVisibility: Visibility = "shared";
        let resolvedPortfolioId: Id | null = args.portfolioId ?? null;
        if (resolvedPortfolioId) {
          const pf = await getPortfolio(tx, resolvedPortfolioId);
          assertCallerViewMatchesVisibility(
            callerView,
            pf.visibility,
            "Portfolio",
          );
          inferredVisibility = pf.visibility;
        }

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE3_ACTION_METADATA.propose_bond_lot.allowVisibilityOverride,
            args.scopeVisibility,
            inferredVisibility,
          );

        if (resolvedPortfolioId) {
          const pf = await getPortfolio(tx, resolvedPortfolioId);
          if (pf.scopeId !== targetScope.scope_id) {
            throw new ValidationError(
              "Portfolio does not belong to the target scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
        }

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            series: normalizedSeries,
            units: args.units,
            boughtOn,
            portfolioId: resolvedPortfolioId,
            notes: args.notes?.trim() || null,
            scopeVisibility: targetScope.visibility,
            targetVisibility: targetScope.visibility,
            allowVisibilityOverride: resolvedPortfolioId
              ? false
              : allowVisibilityOverride,
          },
        };
      },

      async executeInTx(
        tx,
        ctx,
        _row,
        merged,
        _effectiveTitle,
        effectiveTargetVisibility,
        _prepared,
        options,
      ) {
        const portfolioId =
          typeof merged.portfolioId === "string" ? merged.portfolioId : null;
        const result = await createBondPosition(
          tx,
          ctx,
          {
            series: String(merged.series ?? ""),
            units: Number(merged.units ?? 1),
            boughtOn: assertIsoDay(String(merged.boughtOn ?? "")),
            ...(portfolioId ? { portfolioId } : {}),
            ...(typeof merged.notes === "string" ? { notes: merged.notes } : {}),
            visibility: effectiveTargetVisibility,
          },
          {
            ...(options.auditDb ? { auditDb: options.auditDb } : {}),
            ...(options.auditEnabled !== undefined
              ? { auditEnabled: options.auditEnabled }
              : {}),
            auditIp: options.auditIp ?? null,
            auditUserAgent: options.auditUserAgent ?? null,
          },
        );
        return {
          appliedResourceId: result.position.id,
          appliedResourceKind: "holding",
          appliedScopeId: result.position.scopeId,
          appliedSummary: {
            positionId: result.position.id,
            series: result.position.series,
            units: result.position.units,
            boughtOn: result.position.boughtOn,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 5. propose_portfolio_trade (FX outside tx via prepareTradeCashFx!)
    // -------------------------------------------------------------------------
    propose_portfolio_trade: {
      kind: "propose_portfolio_trade",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        const args = rawParsed as Record<string, unknown>;
        assertNoCardSecretsInText(String(args.title ?? ""), "title");
        assertNoCardSecretsInText(String(args.rationale ?? ""), "rationale");

        const portfolio = await getPortfolio(tx, String(args.portfolioId ?? ""));
        if (portfolio.archivedAt !== null) {
          throw new ConflictError(
            "Cannot record trade on an archived portfolio",
            { code: "PORTFOLIO_ARCHIVED" },
          );
        }
        assertCallerViewMatchesVisibility(
          callerView,
          portfolio.visibility,
          "Portfolio",
        );

        let instrumentSymbol: string | null = null;
        if (typeof args.instrumentId === "string") {
          const inst = await getInstrument(tx, args.instrumentId);
          instrumentSymbol = inst.symbol;
        } else if (asPlainRecord(args.instrument)) {
          instrumentSymbol = String(asPlainRecord(args.instrument)!.symbol ?? "");
        }

        if (typeof args.settlementAccountId === "string") {
          const acc = await helpers.loadVisibleAccount(
            tx,
            args.settlementAccountId,
          );
          if (acc.scope_id !== portfolio.scopeId) {
            throw new ValidationError(
              "Settlement account does not belong to the portfolio scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
        }
        if (typeof args.linkedTransactionId === "string") {
          const linkedTx = await tx.client.query<{
            id: string;
            scope_id: string;
          }>(
            `SELECT id, scope_id FROM public.transactions WHERE id = $1::uuid LIMIT 1`,
            [args.linkedTransactionId],
          );
          if (!linkedTx.rows[0]) {
            throw new NotFoundError(
              "Linked transaction not found in active scope",
              { code: "NOT_FOUND" },
            );
          }
          if (linkedTx.rows[0].scope_id !== portfolio.scopeId) {
            throw new ValidationError(
              "Linked transaction does not belong to the portfolio scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
        }

        const tradeBody = buildCreateTradeBodyFromMerged(args);
        assertValidTradePayload(buildCoreTradeForValidation(tradeBody));

        const storageScope: Scope = {
          workspace_id: portfolio.workspaceId,
          scope_id: portfolio.scopeId,
          owner_user_id: portfolio.ownerUserId,
          visibility: portfolio.visibility,
        };

        return {
          title: String(args.title ?? "").trim(),
          rationale: String(args.rationale ?? "").trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            portfolioId: portfolio.id,
            portfolioName: portfolio.name,
            instrumentId: tradeBody.instrumentId ?? null,
            instrument: tradeBody.instrument ?? null,
            instrumentSymbol,
            kind: tradeBody.kind,
            occurredAt: tradeBody.occurredAt,
            taxDay: tradeBody.taxDay,
            quantityAtoms: tradeBody.quantity?.atoms ?? null,
            quantityScale: tradeBody.quantity?.scale ?? null,
            grossMinor: tradeBody.gross?.minor ?? null,
            grossCurrency: tradeBody.gross?.currency ?? null,
            feeMinor: tradeBody.fee?.minor ?? null,
            feeCurrency: tradeBody.fee?.currency ?? null,
            splitRatioN: tradeBody.splitRatio?.n ?? null,
            splitRatioD: tradeBody.splitRatio?.d ?? null,
            settlementAccountId: tradeBody.settlementAccountId ?? null,
            linkedTransactionId: tradeBody.linkedTransactionId ?? null,
            postCashMovement: tradeBody.postCashMovement === true,
            scopeVisibility: portfolio.visibility,
            targetVisibility: portfolio.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async prepareOutsideTx(runScoped, _ctx, _row, merged, _vis, options) {
        const tradeBody = buildCreateTradeBodyFromMerged(merged);
        if (tradeBody.postCashMovement !== true || tradeBody.linkedTransactionId) {
          return { quotes: new Map() };
        }
        const tradeCashFx = await prepareTradeCashFx(
          runScoped,
          tradeBody,
          options.fxOptions,
        );
        return {
          quotes: new Map(),
          ...(tradeCashFx !== undefined ? { tradeCashFx } : {}),
        };
      },

      async executeInTx(
        tx,
        _ctx,
        _row,
        merged,
        _effectiveTitle,
        _vis,
        prepared,
        options,
      ) {
        const tradeBody = buildCreateTradeBodyFromMerged(merged);
        const created = await createPortfolioTrade(
          tx,
          tradeBody,
          prepared.tradeCashFx,
          {
            ...(options.auditDb ? { auditDb: options.auditDb } : {}),
            ...(options.auditEnabled !== undefined
              ? { auditEnabled: options.auditEnabled }
              : {}),
            auditIp: options.auditIp ?? null,
            auditUserAgent: options.auditUserAgent ?? null,
          },
        );
        return {
          appliedResourceId: created.id,
          appliedResourceKind: "holding",
          appliedScopeId: created.scopeId,
          appliedSummary: {
            tradeId: created.id,
            portfolioId: created.portfolioId,
            kind: created.kind,
            cashPosted: created.cashPosted,
            linkedTransactionId: created.linkedTransactionId,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 6. propose_property_asset
    // -------------------------------------------------------------------------
    propose_property_asset: {
      kind: "propose_property_asset",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          assetKind: PropertyAssetKind;
          name: string;
          currency: string;
          acquiredOn: Day;
          acquisitionCostMinor: string;
          disposedOn?: Day | null;
          disposalProceedsMinor?: string | null;
          notes?: string | null;
          scopeVisibility?: Visibility;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.name, "name");
        if (args.notes) assertNoCardSecretsInText(args.notes, "notes");

        const acquiredOn = assertIsoDay(args.acquiredOn);
        const disposedOn = args.disposedOn
          ? assertIsoDay(args.disposedOn)
          : null;
        if (disposedOn && disposedOn < acquiredOn) {
          throw new ValidationError(
            "Disposal date cannot precede acquisition date",
            { code: "INVALID_DISPOSAL_DATE" },
          );
        }
        if (args.disposalProceedsMinor && !disposedOn) {
          throw new ValidationError(
            "Disposal proceeds require a disposal date",
            { code: "INVALID_DISPOSAL_DATE" },
          );
        }

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE3_ACTION_METADATA.propose_property_asset.allowVisibilityOverride,
            args.scopeVisibility,
            "shared",
          );

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            assetKind: args.assetKind,
            name: args.name.trim(),
            currency: normalizeCurrency(args.currency),
            acquiredOn,
            acquisitionCostMinor: assertPgBigInt(
              BigInt(args.acquisitionCostMinor),
              "acquisitionCostMinor",
            ).toString(10),
            disposedOn,
            disposalProceedsMinor: args.disposalProceedsMinor ?? null,
            notes: args.notes?.trim() || null,
            scopeVisibility: targetScope.visibility,
            targetVisibility: targetScope.visibility,
            allowVisibilityOverride,
          },
        };
      },

      async executeInTx(
        tx,
        ctx,
        _row,
        merged,
        _effectiveTitle,
        effectiveTargetVisibility,
        _prepared,
        options,
      ) {
        const input: CreatePropertyBodyDto = {
          assetKind: merged.assetKind as PropertyAssetKind,
          name: String(merged.name ?? "").trim(),
          currency: normalizeCurrency(String(merged.currency ?? "PLN")),
          acquiredOn: assertIsoDay(String(merged.acquiredOn ?? "")),
          acquisitionCostMinor: String(merged.acquisitionCostMinor ?? "0"),
          ...(typeof merged.disposedOn === "string"
            ? { disposedOn: assertIsoDay(merged.disposedOn) }
            : {}),
          ...(typeof merged.disposalProceedsMinor === "string"
            ? { disposalProceedsMinor: merged.disposalProceedsMinor }
            : {}),
          ...(typeof merged.notes === "string" ? { notes: merged.notes } : {}),
          visibility: effectiveTargetVisibility,
        };
        const created = await createPropertyAsset(tx, ctx, input, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        });
        return {
          appliedResourceId: created.id,
          appliedResourceKind: "property",
          appliedScopeId: created.scopeId,
          appliedSummary: {
            propertyId: created.id,
            assetKind: created.assetKind,
            name: created.name,
            currency: created.currency,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 7. propose_asset_cost (DUAL MODE: link existing tx OR atomic new outflow + link!)
    // -------------------------------------------------------------------------
    propose_asset_cost: {
      kind: "propose_asset_cost",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          assetId: Id;
          kind: AssetCostKind;
          transactionId?: Id | null;
          splitId?: Id | null;
          expectedTransactionRevision?: string;
          accountId?: Id | null;
          bookedOn?: Day;
          amountMinor?: string;
          currency?: string;
          payee?: string | null;
          transactionTitle?: string | null;
          categoryId?: Id | null;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.payee) assertNoCardSecretsInText(args.payee, "payee");
        if (args.transactionTitle) {
          assertNoCardSecretsInText(args.transactionTitle, "transactionTitle");
        }

        const asset = await resolvePropertyOrNotFound(tx, args.assetId);
        if (asset.archived_at !== null) {
          throw new ConflictError("Cannot allocate cost to an archived asset", {
            code: "ASSET_ARCHIVED",
          });
        }
        assertCallerViewMatchesVisibility(callerView, asset.visibility, "Asset");

        const storageScope: Scope = {
          workspace_id: asset.workspace_id,
          scope_id: asset.scope_id,
          owner_user_id: asset.owner_user_id,
          visibility: asset.visibility,
        };

        if (args.transactionId) {
          const txRow = await loadPostedOrdinaryOutflowTx(tx, args.transactionId);
          if (txRow.scope_id !== asset.scope_id) {
            throw new ValidationError(
              "Transaction does not belong to the asset's scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
          if (
            args.expectedTransactionRevision !== undefined &&
            BigInt(args.expectedTransactionRevision) !== BigInt(txRow.revision)
          ) {
            throw new ConflictError("Transaction revision mismatch", {
              code: "REVISION_CONFLICT",
              details: {
                expectedRevision: args.expectedTransactionRevision,
                currentRevision: txRow.revision,
              },
            });
          }
          const absTxMinor = -BigInt(txRow.amount_minor);
          const partMinor = args.amountMinor
            ? assertPgBigInt(BigInt(args.amountMinor), "amountMinor")
            : absTxMinor;
          if (partMinor <= 0n || partMinor > absTxMinor) {
            throw new ValidationError(
              "Asset cost amountMinor must be positive and cannot exceed transaction outflow amount",
              { code: "ASSET_COST_OVER_ALLOCATION" },
            );
          }
          if (args.splitId) {
            const splitRes = await tx.client.query<{ id: string }>(
              `SELECT id FROM public.splits
               WHERE workspace_id = $1::uuid AND scope_id = $2::uuid
                 AND transaction_id = $3::uuid AND id = $4::uuid LIMIT 1`,
              [txRow.workspace_id, txRow.scope_id, txRow.id, args.splitId],
            );
            if (!splitRes.rows[0]) {
              throw new NotFoundError("Split not found on target transaction", {
                code: "NOT_FOUND",
              });
            }
          }

          return {
            title: args.title.trim(),
            rationale: args.rationale.trim(),
            storageScope,
            stagedDocumentId: null,
            payloadJson: {
              mode: "link_existing",
              assetId: asset.id,
              assetName: asset.name,
              kind: args.kind,
              transactionId: txRow.id,
              splitId: args.splitId ?? null,
              expectedTransactionRevision: txRow.revision,
              amountMinor: partMinor.toString(10),
              currency: normalizeCurrency(txRow.currency),
              scopeVisibility: asset.visibility,
              targetVisibility: asset.visibility,
              allowVisibilityOverride: false,
            },
          };
        }

        // Mode B: atomic new ordinary outflow + asset cost part
        const account = await helpers.loadVisibleAccount(tx, args.accountId!);
        if (account.scope_id !== asset.scope_id) {
          throw new ValidationError(
            "Account does not belong to the asset's scope",
            { code: "SCOPE_MISMATCH" },
          );
        }
        const accountCurrency = normalizeCurrency(account.currency);
        const currency = normalizeCurrency(args.currency!);
        if (currency !== accountCurrency) {
          throw new ValidationError(
            `Currency '${currency}' does not match account currency '${accountCurrency}'`,
            { code: "CURRENCY_MISMATCH" },
          );
        }
        if (args.categoryId) {
          await helpers.assertCategoryInScope(tx, args.categoryId, asset.scope_id, {
            requireKind: "expense",
          });
        }
        const bookedOn = assertIsoDay(args.bookedOn!);
        const amountMinor = assertPgBigInt(BigInt(args.amountMinor!), "amountMinor");

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            mode: "create_and_link",
            assetId: asset.id,
            assetName: asset.name,
            kind: args.kind,
            accountId: account.id,
            bookedOn,
            amountMinor: amountMinor.toString(10),
            currency,
            payee: args.payee?.trim() || null,
            transactionTitle: args.transactionTitle?.trim() || null,
            categoryId: args.categoryId ?? null,
            scopeVisibility: asset.visibility,
            targetVisibility: asset.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async prepareOutsideTx(runScoped, _ctx, _row, merged, _vis, options) {
        if (merged.transactionId) {
          return { quotes: new Map() };
        }
        const accountId = String(merged.accountId ?? "");
        const bookedOn = assertIsoDay(String(merged.bookedOn ?? ""));
        const amountMinor = assertPgBigInt(
          BigInt(String(merged.amountMinor ?? "0")),
          "amountMinor",
        );
        const primaryTxFx = await prepareCreateTransactionFx(
          runScoped,
          {
            accountId,
            bookedOn,
            amountMinor: (-amountMinor).toString(10),
            payee: typeof merged.payee === "string" ? merged.payee : "",
            title:
              typeof merged.transactionTitle === "string"
                ? merged.transactionTitle
                : "",
            ...(typeof merged.categoryId === "string"
              ? { categoryId: merged.categoryId }
              : {}),
          },
          options.fxOptions,
        );
        return {
          quotes: new Map(),
          primaryTxFx,
        };
      },

      async executeInTx(
        tx,
        ctx,
        row,
        merged,
        effectiveTitle,
        _vis,
        prepared,
      ) {
        const assetId = String(merged.assetId ?? "");
        const asset = await resolvePropertyOrNotFound(tx, assetId);
        if (asset.scope_id !== row.scope_id) {
          throw new ValidationError(
            "Asset does not belong to the proposal scope",
            { code: "SCOPE_MISMATCH" },
          );
        }
        if (asset.archived_at !== null) {
          throw new ValidationError(
            "Cannot allocate cost to an archived asset",
            { code: "ASSET_ARCHIVED" },
          );
        }
        const kind = merged.kind as AssetCostKind;
        const amountMinor = assertPgBigInt(
          BigInt(String(merged.amountMinor ?? "0")),
          "amountMinor",
        );
        if (amountMinor <= 0n) {
          throw new ValidationError("amountMinor must be strictly positive", {
            code: "INVALID_ASSET_COST_AMOUNT",
          });
        }

        if (typeof merged.transactionId === "string" && isUuid(merged.transactionId)) {
          const transactionId = merged.transactionId;
          const splitId =
            typeof merged.splitId === "string" ? merged.splitId : null;
          const expectedRev = assertPgBigInt(
            BigInt(String(merged.expectedTransactionRevision ?? "1")),
            "expectedTransactionRevision",
          );
          const existingPartsRes = await tx.client.query<{
            asset_id: string;
            split_id: string | null;
            minor: string;
            kind: AssetCostKind;
          }>(
            `SELECT asset_id, split_id, minor::text AS minor, kind
             FROM public.asset_cost_parts
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND transaction_id = $3::uuid
             ORDER BY created_at ASC, id ASC`,
            [row.workspace_id, row.scope_id, transactionId],
          );
          for (const prev of existingPartsRes.rows) {
            if (prev.asset_id === assetId && prev.split_id === splitId) {
              throw new ConflictError(
                "Transaction already has an asset cost allocation for this asset and split",
                { code: "ASSET_COST_DUPLICATE" },
              );
            }
          }
          const mergedParts = [
            ...existingPartsRes.rows.map((prev) => ({
              assetId: prev.asset_id,
              transactionId,
              splitId: prev.split_id,
              minor: BigInt(prev.minor),
              kind: prev.kind,
            })),
            {
              assetId,
              transactionId,
              splitId,
              minor: amountMinor,
              kind,
            },
          ];
          await linkAssetParts(
            tx,
            transactionId,
            mergedParts,
            expectedRev,
          );
          const partRes = await tx.client.query<{ id: string }>(
            `SELECT id FROM public.asset_cost_parts
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND transaction_id = $3::uuid
               AND asset_id = $4::uuid
               AND split_id IS NOT DISTINCT FROM $5::uuid
               AND kind = $6::text
               AND minor = $7::bigint
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [
              row.workspace_id,
              row.scope_id,
              transactionId,
              assetId,
              splitId,
              kind,
              amountMinor.toString(10),
            ],
          );
          return {
            appliedResourceId: partRes.rows[0]?.id ?? null,
            appliedResourceKind: "asset_cost",
            appliedScopeId: row.scope_id,
            appliedSummary: {
              mode: "link_existing",
              assetId,
              transactionId,
              kind,
              amountMinor: amountMinor.toString(10),
            },
          };
        }

        // Mode B: atomically post outflow + link asset cost part
        const accountId = String(merged.accountId ?? "");
        const account = await helpers.loadVisibleAccount(tx, accountId, {
          forShare: true,
        });
        if (account.scope_id !== row.scope_id) {
          throw new ValidationError(
            "Account does not belong to the proposal scope",
            { code: "SCOPE_MISMATCH" },
          );
        }
        if (
          typeof merged.currency === "string" &&
          normalizeCurrency(merged.currency) !== normalizeCurrency(account.currency)
        ) {
          throw new ValidationError(
            `Account currency '${normalizeCurrency(account.currency)}' does not match proposal currency '${normalizeCurrency(merged.currency)}'`,
            { code: "CURRENCY_MISMATCH" },
          );
        }
        const categoryId =
          typeof merged.categoryId === "string" ? merged.categoryId : undefined;
        if (categoryId) {
          await helpers.assertCategoryInScope(tx, categoryId, row.scope_id, {
            requireKind: "expense",
          });
        }
        const bookedOn = assertIsoDay(String(merged.bookedOn ?? ""));
        const createdTx = await createTransaction(
          tx,
          ctx,
          {
            accountId,
            bookedOn,
            amountMinor: (-amountMinor).toString(10),
            payee:
              typeof merged.payee === "string" && merged.payee.trim().length > 0
                ? merged.payee.trim()
                : asset.name,
            title:
              typeof merged.transactionTitle === "string" &&
              merged.transactionTitle.trim().length > 0
                ? merged.transactionTitle.trim()
                : effectiveTitle,
            ...(categoryId ? { categoryId } : {}),
          },
          prepared.primaryTxFx,
        );

        await linkAssetParts(
          tx,
          createdTx.id,
          [
            {
              assetId,
              transactionId: createdTx.id,
              splitId: null,
              minor: amountMinor,
              kind,
            },
          ],
          BigInt(createdTx.revision),
        );

        const partRes = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.asset_cost_parts
           WHERE workspace_id = $1::uuid AND scope_id = $2::uuid
             AND transaction_id = $3::uuid AND asset_id = $4::uuid
           ORDER BY created_at DESC LIMIT 1`,
          [row.workspace_id, row.scope_id, createdTx.id, assetId],
        );

        return {
          appliedResourceId: partRes.rows[0]?.id ?? null,
          appliedResourceKind: "asset_cost",
          appliedScopeId: row.scope_id,
          appliedSummary: {
            mode: "create_and_link",
            assetId,
            transactionId: createdTx.id,
            kind,
            amountMinor: amountMinor.toString(10),
            currency: createdTx.currency,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 8. propose_business_cost (business workspace + module gate + DUAL MODE + FX outside tx)
    // -------------------------------------------------------------------------
    propose_business_cost: {
      kind: "propose_business_cost",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        await assertBusinessWorkspaceAndModule(tx);

        const args = rawParsed as {
          title: string;
          rationale: string;
          transactionId?: Id | null;
          splitId?: Id | null;
          documentId?: Id | null;
          assetId?: Id | null;
          accountId?: Id | null;
          bookedOn?: Day;
          currency?: string;
          payee?: string | null;
          transactionTitle?: string | null;
          categoryId?: Id | null;
          profileMode: CreateBusinessCostBodyDto["profileMode"];
          year?: number;
          vehicleOwnership?: CreateBusinessCostBodyDto["vehicleOwnership"];
          expenseKind?: CreateBusinessCostBodyDto["expenseKind"];
          vatPayerStatus?: CreateBusinessCostBodyDto["vatPayerStatus"];
          pitForm?: CreateBusinessCostBodyDto["pitForm"];
          netMinor: string;
          vatMinor: string;
          deductibleVatMinor?: string;
          kupMinor?: string;
          costCenter?: string | null;
          taxDeductiblePctBps?: number | null;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.payee) assertNoCardSecretsInText(args.payee, "payee");
        if (args.transactionTitle) {
          assertNoCardSecretsInText(args.transactionTitle, "transactionTitle");
        }
        if (args.costCenter) {
          assertNoCardSecretsInText(args.costCenter, "costCenter");
        }

        const netMinor = assertPgBigInt(BigInt(args.netMinor), "netMinor");
        const vatMinor = assertPgBigInt(BigInt(args.vatMinor), "vatMinor");
        const grossMinor = assertPgBigInt(netMinor + vatMinor, "grossMinor");
        if (grossMinor <= 0n) {
          throw new ValidationError(
            "Gross cost amount (netMinor + vatMinor) must be positive",
            { code: "INVALID_COST_AMOUNT" },
          );
        }

        let storageScope: Scope;
        let resolvedCurrency: SupportedCurrency;
        if (args.transactionId) {
          const txRow = await loadPostedOrdinaryOutflowTx(tx, args.transactionId);
          assertCallerViewMatchesVisibility(
            callerView,
            txRow.visibility,
            "Transaction",
          );
          storageScope = {
            workspace_id: txRow.workspace_id,
            scope_id: txRow.scope_id,
            owner_user_id: txRow.owner_user_id,
            visibility: txRow.visibility,
          };
          resolvedCurrency = normalizeCurrency(txRow.currency);

          if (args.splitId) {
            const sp = await tx.client.query<{ id: string }>(
              `SELECT id FROM public.splits
               WHERE workspace_id = $1::uuid AND scope_id = $2::uuid
                 AND transaction_id = $3::uuid AND id = $4::uuid LIMIT 1`,
              [txRow.workspace_id, txRow.scope_id, txRow.id, args.splitId],
            );
            if (!sp.rows[0]) {
              throw new NotFoundError("Split not found on target transaction", {
                code: "NOT_FOUND",
              });
            }
          }
        } else {
          const account = await helpers.loadVisibleAccount(tx, args.accountId!);
          assertCallerViewMatchesVisibility(
            callerView,
            account.visibility,
            "Account",
          );
          const accountCurrency = normalizeCurrency(account.currency);
          resolvedCurrency = normalizeCurrency(args.currency!);
          if (resolvedCurrency !== accountCurrency) {
            throw new ValidationError(
              `Currency '${resolvedCurrency}' does not match account currency '${accountCurrency}'`,
              { code: "CURRENCY_MISMATCH" },
            );
          }
          storageScope = {
            workspace_id: account.workspace_id,
            scope_id: account.scope_id,
            owner_user_id: account.owner_user_id,
            visibility: account.visibility,
          };
          if (args.categoryId) {
            await helpers.assertCategoryInScope(
              tx,
              args.categoryId,
              storageScope.scope_id,
              { requireKind: "expense" },
            );
          }
        }

        // Validate optional same-scope FKs (documentId, assetId) at creation time!
        if (args.documentId) {
          const docRes = await tx.client.query<{ id: string; scope_id: string }>(
            `SELECT id, scope_id FROM public.documents WHERE id = $1::uuid LIMIT 1`,
            [args.documentId],
          );
          if (!docRes.rows[0]) {
            throw new NotFoundError("Document not found in active scope", {
              code: "NOT_FOUND",
            });
          }
          if (docRes.rows[0].scope_id !== storageScope.scope_id) {
            throw new ValidationError(
              "Document does not belong to the target scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
        }
        if (args.assetId) {
          const asset = await resolvePropertyOrNotFound(tx, args.assetId);
          if (asset.scope_id !== storageScope.scope_id) {
            throw new ValidationError(
              "Asset does not belong to the target scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
        }

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            mode: args.transactionId ? "link_existing" : "create_and_link",
            transactionId: args.transactionId ?? null,
            splitId: args.splitId ?? null,
            documentId: args.documentId ?? null,
            assetId: args.assetId ?? null,
            accountId: args.accountId ?? null,
            bookedOn: args.bookedOn ? assertIsoDay(args.bookedOn) : null,
            currency: resolvedCurrency,
            payee: args.payee?.trim() || null,
            transactionTitle: args.transactionTitle?.trim() || null,
            categoryId: args.categoryId ?? null,
            profileMode: args.profileMode,
            ...(args.year !== undefined ? { year: args.year } : {}),
            ...(args.vehicleOwnership !== undefined
              ? { vehicleOwnership: args.vehicleOwnership }
              : {}),
            ...(args.expenseKind !== undefined
              ? { expenseKind: args.expenseKind }
              : {}),
            ...(args.vatPayerStatus !== undefined
              ? { vatPayerStatus: args.vatPayerStatus }
              : {}),
            ...(args.pitForm !== undefined ? { pitForm: args.pitForm } : {}),
            netMinor: netMinor.toString(10),
            vatMinor: vatMinor.toString(10),
            ...(args.deductibleVatMinor !== undefined
              ? { deductibleVatMinor: args.deductibleVatMinor }
              : {}),
            ...(args.kupMinor !== undefined ? { kupMinor: args.kupMinor } : {}),
            costCenter: args.costCenter?.trim() || null,
            taxDeductiblePctBps: args.taxDeductiblePctBps ?? null,
            scopeVisibility: storageScope.visibility,
            targetVisibility: storageScope.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async prepareOutsideTx(runScoped, _ctx, _row, merged, _vis, options) {
        if (merged.transactionId) {
          return { quotes: new Map() };
        }
        const accountId = String(merged.accountId ?? "");
        const bookedOn = assertIsoDay(String(merged.bookedOn ?? ""));
        const netMinor = assertPgBigInt(
          BigInt(String(merged.netMinor ?? "0")),
          "netMinor",
        );
        const vatMinor = assertPgBigInt(
          BigInt(String(merged.vatMinor ?? "0")),
          "vatMinor",
        );
        const grossMinor = assertPgBigInt(netMinor + vatMinor, "grossMinor");
        const primaryTxFx = await prepareCreateTransactionFx(
          runScoped,
          {
            accountId,
            bookedOn,
            amountMinor: (-grossMinor).toString(10),
            payee: typeof merged.payee === "string" ? merged.payee : "",
            title:
              typeof merged.transactionTitle === "string"
                ? merged.transactionTitle
                : "",
            ...(typeof merged.categoryId === "string"
              ? { categoryId: merged.categoryId }
              : {}),
          },
          options.fxOptions,
        );
        return {
          quotes: new Map(),
          primaryTxFx,
        };
      },

      async executeInTx(
        tx,
        ctx,
        row,
        merged,
        effectiveTitle,
        _vis,
        prepared,
        options,
      ) {
        await assertBusinessWorkspaceAndModule(tx);

        const netMinor = assertPgBigInt(
          BigInt(String(merged.netMinor ?? "0")),
          "netMinor",
        );
        const vatMinor = assertPgBigInt(
          BigInt(String(merged.vatMinor ?? "0")),
          "vatMinor",
        );
        const grossMinor = assertPgBigInt(netMinor + vatMinor, "grossMinor");
        if (grossMinor <= 0n) {
          throw new ValidationError(
            "Gross cost amount (netMinor + vatMinor) must be positive",
            { code: "INVALID_COST_AMOUNT" },
          );
        }

        let targetTransactionId: Id;
        let createdNewTx = false;
        if (
          typeof merged.transactionId === "string" &&
          isUuid(merged.transactionId)
        ) {
          targetTransactionId = merged.transactionId;
        } else {
          const accountId = String(merged.accountId ?? "");
          const account = await helpers.loadVisibleAccount(tx, accountId, {
            forShare: true,
          });
          if (account.scope_id !== row.scope_id) {
            throw new ValidationError(
              "Account does not belong to the proposal scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
          if (
            typeof merged.currency === "string" &&
            normalizeCurrency(merged.currency) !==
              normalizeCurrency(account.currency)
          ) {
            throw new ValidationError(
              `Account currency '${normalizeCurrency(account.currency)}' does not match proposal currency '${normalizeCurrency(merged.currency)}'`,
              { code: "CURRENCY_MISMATCH" },
            );
          }
          const categoryId =
            typeof merged.categoryId === "string"
              ? merged.categoryId
              : undefined;
          if (categoryId) {
            await helpers.assertCategoryInScope(tx, categoryId, row.scope_id, {
              requireKind: "expense",
            });
          }
          const bookedOn = assertIsoDay(String(merged.bookedOn ?? ""));
          const createdTx = await createTransaction(
            tx,
            ctx,
            {
              accountId,
              bookedOn,
              amountMinor: (-grossMinor).toString(10),
              payee:
                typeof merged.payee === "string" &&
                merged.payee.trim().length > 0
                  ? merged.payee.trim()
                  : effectiveTitle,
              title:
                typeof merged.transactionTitle === "string" &&
                merged.transactionTitle.trim().length > 0
                  ? merged.transactionTitle.trim()
                  : effectiveTitle,
              ...(categoryId ? { categoryId } : {}),
            },
            prepared.primaryTxFx,
          );
          targetTransactionId = createdTx.id;
          createdNewTx = true;
        }

        const allocInput: CreateBusinessCostBodyDto = {
          transactionId: targetTransactionId,
          ...(typeof merged.documentId === "string"
            ? { documentId: merged.documentId }
            : { documentId: null }),
          ...(createdNewTx
            ? { splitId: null }
            : typeof merged.splitId === "string"
              ? { splitId: merged.splitId }
              : { splitId: null }),
          ...(typeof merged.assetId === "string"
            ? { assetId: merged.assetId }
            : { assetId: null }),
          profileMode:
            merged.profileMode as CreateBusinessCostBodyDto["profileMode"],
          ...(typeof merged.year === "number" ? { year: merged.year } : {}),
          ...(typeof merged.vehicleOwnership === "string"
            ? {
                vehicleOwnership:
                  merged.vehicleOwnership as CreateBusinessCostBodyDto["vehicleOwnership"],
              }
            : {}),
          ...(typeof merged.expenseKind === "string"
            ? {
                expenseKind:
                  merged.expenseKind as CreateBusinessCostBodyDto["expenseKind"],
              }
            : {}),
          ...(typeof merged.vatPayerStatus === "string"
            ? {
                vatPayerStatus:
                  merged.vatPayerStatus as CreateBusinessCostBodyDto["vatPayerStatus"],
              }
            : {}),
          ...(typeof merged.pitForm === "string"
            ? {
                pitForm:
                  merged.pitForm as CreateBusinessCostBodyDto["pitForm"],
              }
            : {}),
          confirmed: true,
          netMinor: netMinor.toString(10),
          vatMinor: vatMinor.toString(10),
          ...(typeof merged.deductibleVatMinor === "string"
            ? { deductibleVatMinor: merged.deductibleVatMinor }
            : {}),
          ...(typeof merged.kupMinor === "string"
            ? { kupMinor: merged.kupMinor }
            : {}),
          costCenter:
            typeof merged.costCenter === "string" ? merged.costCenter : null,
          taxDeductiblePctBps:
            typeof merged.taxDeductiblePctBps === "number"
              ? merged.taxDeductiblePctBps
              : null,
        };

        const res = await createBusinessCostAllocation(tx, allocInput, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        });

        return {
          appliedResourceId: res.allocation.id,
          appliedResourceKind: "business_cost",
          appliedScopeId: res.allocation.scopeId,
          appliedSummary: {
            mode: createdNewTx ? "create_and_link" : "link_existing",
            allocationId: res.allocation.id,
            transactionId: targetTransactionId,
            netMinor: res.allocation.netMinor,
            vatMinor: res.allocation.vatMinor,
            deductibleVatMinor: res.allocation.deductibleVatMinor,
            kupMinor: res.allocation.kupMinor,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 9. propose_budget_update (optimistic concurrency + diffRows)
    // -------------------------------------------------------------------------
    propose_budget_update: {
      kind: "propose_budget_update",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          budgetId: Id;
          expectedRevision?: string;
          name?: string;
          periodKind?: BudgetPeriodKind;
          limitMinor?: string;
          rollover?: boolean;
          startsOn?: Day;
          endsOn?: Day | null;
          thresholds?: number[];
          categoryIds?: Id[];
          archived?: boolean;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.name) assertNoCardSecretsInText(args.name, "name");

        const bRes = await tx.client.query<{
          id: string;
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: Visibility;
          name: string;
          period_kind: BudgetPeriodKind;
          limit_minor: string;
          rollover: boolean;
          starts_on: string;
          ends_on: string | null;
          thresholds: number[];
          archived_at: Date | string | null;
          revision: string;
        }>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  name, period_kind, limit_minor::text AS limit_minor,
                  rollover, starts_on::text AS starts_on,
                  ends_on::text AS ends_on, thresholds, archived_at,
                  revision::text AS revision
           FROM public.budgets
           WHERE id = $1::uuid
           LIMIT 1`,
          [args.budgetId],
        );
        const existing = bRes.rows[0];
        if (!existing) {
          throw new NotFoundError("Budget not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        assertCallerViewMatchesVisibility(
          callerView,
          existing.visibility,
          "Budget",
        );
        if (
          args.expectedRevision !== undefined &&
          BigInt(args.expectedRevision) !== BigInt(existing.revision)
        ) {
          throw new ConflictError("Budget was modified concurrently", {
            code: "REVISION_CONFLICT",
            details: {
              expectedRevision: args.expectedRevision,
              currentRevision: existing.revision,
            },
          });
        }

        if (args.categoryIds) {
          for (const catId of args.categoryIds) {
            await helpers.assertCategoryInScope(tx, catId, existing.scope_id, {
              requireKind: "expense",
            });
          }
        }

        const catRes = await tx.client.query<{ category_id: string }>(
          `SELECT category_id FROM public.budget_categories
           WHERE workspace_id = $1::uuid AND scope_id = $2::uuid AND budget_id = $3::uuid
           ORDER BY category_id ASC`,
          [existing.workspace_id, existing.scope_id, existing.id],
        );

        const storageScope: Scope = {
          workspace_id: existing.workspace_id,
          scope_id: existing.scope_id,
          owner_user_id: existing.owner_user_id,
          visibility: existing.visibility,
        };

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            budgetId: existing.id,
            expectedRevision: existing.revision,
            ...(args.name !== undefined ? { name: args.name.trim() } : {}),
            ...(args.periodKind !== undefined
              ? { periodKind: args.periodKind }
              : {}),
            ...(args.limitMinor !== undefined
              ? {
                  limitMinor: assertPgBigInt(
                    BigInt(args.limitMinor),
                    "limitMinor",
                  ).toString(10),
                }
              : {}),
            ...(args.rollover !== undefined ? { rollover: args.rollover } : {}),
            ...(args.startsOn !== undefined
              ? { startsOn: assertIsoDay(args.startsOn) }
              : {}),
            ...(args.endsOn !== undefined
              ? { endsOn: args.endsOn ? assertIsoDay(args.endsOn) : null }
              : {}),
            ...(args.thresholds !== undefined
              ? { thresholds: [...args.thresholds] }
              : {}),
            ...(args.categoryIds !== undefined
              ? { categoryIds: [...args.categoryIds] }
              : {}),
            ...(args.archived !== undefined ? { archived: args.archived } : {}),
            before: {
              name: existing.name,
              periodKind: existing.period_kind,
              limitMinor: existing.limit_minor,
              rollover: existing.rollover,
              startsOn: assertIsoDay(String(existing.starts_on).slice(0, 10)),
              endsOn: existing.ends_on
                ? assertIsoDay(String(existing.ends_on).slice(0, 10))
                : null,
              thresholds: existing.thresholds,
              categoryIds: catRes.rows.map((r) => r.category_id),
              archived: existing.archived_at !== null,
            },
            scopeVisibility: existing.visibility,
            targetVisibility: existing.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async executeInTx(tx, _ctx, _row, merged) {
        const budgetId = String(merged.budgetId ?? "");
        const expectedRevision = assertPgBigInt(
          BigInt(String(merged.expectedRevision ?? "0")),
          "expectedRevision",
        );
        const updated = await updateBudgetApi(tx, budgetId, {
          revision: expectedRevision,
          ...(typeof merged.name === "string" ? { name: merged.name } : {}),
          ...(typeof merged.periodKind === "string"
            ? { periodKind: merged.periodKind as BudgetPeriodKind }
            : {}),
          ...(typeof merged.limitMinor === "string"
            ? { limitMinor: merged.limitMinor }
            : {}),
          ...(typeof merged.rollover === "boolean"
            ? { rollover: merged.rollover }
            : {}),
          ...(typeof merged.startsOn === "string"
            ? { startsOn: assertIsoDay(merged.startsOn) }
            : {}),
          ...(merged.endsOn !== undefined
            ? {
                endsOn:
                  typeof merged.endsOn === "string"
                    ? assertIsoDay(merged.endsOn)
                    : null,
              }
            : {}),
          ...(Array.isArray(merged.thresholds)
            ? { thresholds: merged.thresholds as number[] }
            : {}),
          ...(Array.isArray(merged.categoryIds)
            ? { categoryIds: merged.categoryIds as Id[] }
            : {}),
          ...(typeof merged.archived === "boolean"
            ? { archived: merged.archived }
            : {}),
        });
        return {
          appliedResourceId: updated.id,
          appliedResourceKind: "budget",
          appliedScopeId: updated.scopeId,
          appliedSummary: {
            budgetId: updated.id,
            name: updated.name,
            limitMinor: updated.limitMinor,
            revision: updated.revision,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 10. propose_goal_update (optimistic concurrency + diffRows + archive support)
    // -------------------------------------------------------------------------
    propose_goal_update: {
      kind: "propose_goal_update",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          goalId: Id;
          expectedRevision?: string;
          name?: string;
          targetMinor?: string;
          currency?: string;
          targetOn?: Day | null;
          fundingMode?: GoalFundingMode;
          dedicatedAccountId?: Id | null;
          notes?: string | null;
          archived?: boolean;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.name) assertNoCardSecretsInText(args.name, "name");
        if (args.notes) assertNoCardSecretsInText(args.notes, "notes");

        const gRes = await tx.client.query<{
          id: string;
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: Visibility;
          name: string;
          target_minor: string;
          currency: string;
          target_on: string | null;
          funding_mode: GoalFundingMode;
          dedicated_account_id: string | null;
          notes: string | null;
          archived_at: Date | string | null;
          revision: string;
        }>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  name, target_minor::text AS target_minor, currency,
                  target_on::text AS target_on, funding_mode,
                  dedicated_account_id, notes, archived_at,
                  revision::text AS revision
           FROM public.goals
           WHERE id = $1::uuid
           LIMIT 1`,
          [args.goalId],
        );
        const existing = gRes.rows[0];
        if (!existing) {
          throw new NotFoundError("Goal not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        assertCallerViewMatchesVisibility(
          callerView,
          existing.visibility,
          "Goal",
        );
        if (
          args.expectedRevision !== undefined &&
          BigInt(args.expectedRevision) !== BigInt(existing.revision)
        ) {
          throw new ConflictError("Goal was modified concurrently", {
            code: "REVISION_CONFLICT",
            details: {
              expectedRevision: args.expectedRevision,
              currentRevision: existing.revision,
            },
          });
        }

        if (args.dedicatedAccountId) {
          const acc = await helpers.loadVisibleAccount(
            tx,
            args.dedicatedAccountId,
          );
          if (acc.scope_id !== existing.scope_id) {
            throw new ValidationError(
              "Dedicated account does not belong to the goal's scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
        }

        const storageScope: Scope = {
          workspace_id: existing.workspace_id,
          scope_id: existing.scope_id,
          owner_user_id: existing.owner_user_id,
          visibility: existing.visibility,
        };

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            goalId: existing.id,
            expectedRevision: existing.revision,
            ...(args.name !== undefined ? { name: args.name.trim() } : {}),
            ...(args.targetMinor !== undefined
              ? {
                  targetMinor: assertPgBigInt(
                    BigInt(args.targetMinor),
                    "targetMinor",
                  ).toString(10),
                }
              : {}),
            ...(args.currency !== undefined
              ? { currency: normalizeCurrency(args.currency) }
              : {}),
            ...(args.targetOn !== undefined
              ? {
                  targetOn: args.targetOn ? assertIsoDay(args.targetOn) : null,
                }
              : {}),
            ...(args.fundingMode !== undefined
              ? { fundingMode: args.fundingMode }
              : {}),
            ...(args.dedicatedAccountId !== undefined
              ? { dedicatedAccountId: args.dedicatedAccountId }
              : {}),
            ...(args.notes !== undefined
              ? { notes: args.notes ? args.notes.trim() : null }
              : {}),
            ...(args.archived !== undefined ? { archived: args.archived } : {}),
            before: {
              name: existing.name,
              targetMinor: existing.target_minor,
              currency: normalizeCurrency(existing.currency),
              targetOn: existing.target_on
                ? assertIsoDay(String(existing.target_on).slice(0, 10))
                : null,
              fundingMode: existing.funding_mode,
              dedicatedAccountId: existing.dedicated_account_id,
              notes: existing.notes,
              archived: existing.archived_at !== null,
            },
            scopeVisibility: existing.visibility,
            targetVisibility: existing.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async prepareOutsideTx(runScoped, _ctx, _row, merged, _vis, options) {
        const before = asPlainRecord(merged.before) ?? {};
        const pre = await runScoped(async (rtx) => {
          const meta = await helpers.getWorkspaceMeta(rtx);
          const rawCcy =
            typeof merged.currency === "string"
              ? normalizeCurrency(merged.currency)
              : typeof before.currency === "string"
                ? normalizeCurrency(before.currency)
                : meta.baseCurrency;
          if (rawCcy === meta.baseCurrency) {
            return null;
          }
          return {
            asOf: getTodayInTimeZone(meta.timezone),
            fromCcy: rawCcy,
            baseCurrency: meta.baseCurrency,
            country: meta.country,
          };
        });

        const quotes = new Map<SupportedCurrency, Quote>();
        if (pre) {
          const shortScopedDb: MoneyTx = {
            query: (sql, queryParams) =>
              runScoped((rtx) =>
                rtx.client.query(sql, queryParams as unknown[]),
              ),
          };
          const fxOpts = options.fxOptions ?? {};
          const resolved = await fix(
            pre.asOf,
            pre.fromCcy,
            pre.baseCurrency,
            "ledger",
            {
              country: pre.country,
              ...fxOpts,
              db: fxOpts.db ?? shortScopedDb,
              gapRecorder: async () => undefined,
            },
          );
          quotes.set(pre.fromCcy, resolved);
        }
        return { quotes };
      },

      async executeInTx(
        tx,
        _ctx,
        _row,
        merged,
        _effectiveTitle,
        _vis,
        prepared,
        options,
      ) {
        const goalId = String(merged.goalId ?? "");
        const expectedRevision = assertPgBigInt(
          BigInt(String(merged.expectedRevision ?? "0")),
          "expectedRevision",
        );
        const quotesToPass =
          prepared.quotes.size > 0 ? prepared.quotes : options.quotes;
        const goalOpts = {
          ...(quotesToPass ? { quotes: quotesToPass } : {}),
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        };

        const hasFieldEdits =
          merged.name !== undefined ||
          merged.targetMinor !== undefined ||
          merged.currency !== undefined ||
          merged.targetOn !== undefined ||
          merged.fundingMode !== undefined ||
          merged.dedicatedAccountId !== undefined ||
          merged.notes !== undefined;

        let latestGoal;
        let revisionAlreadyChecked = false;

        if (merged.archived === true && hasFieldEdits) {
          // Canonical lock order (accounts FOR UPDATE ORDER BY id ASC -> goals FOR UPDATE):
          // Acquire the scope accounts lock set BEFORE updateGoal locks public.goals FOR UPDATE
          // so the subsequent archiveGoal call never inverts lock order (prevents AB-BA deadlocks).
          const scopePeek = await tx.client.query<{
            workspace_id: string;
            scope_id: string;
          }>(
            `SELECT workspace_id, scope_id
             FROM public.goals
             WHERE id = $1::uuid
             LIMIT 1`,
            [goalId],
          );
          const peeked = scopePeek.rows[0];
          if (!peeked) {
            throw new NotFoundError("Goal not found in active scope", {
              code: "NOT_FOUND",
            });
          }
          await tx.client.query(
            `SELECT id
             FROM public.accounts
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
             ORDER BY id ASC
             FOR UPDATE`,
            [peeked.workspace_id, peeked.scope_id],
          );
        }

        if (merged.archived === false) {
          latestGoal = await unarchiveGoal(tx, goalId, {
            ...goalOpts,
            expectedRevision,
          });
          revisionAlreadyChecked = true;
        }

        if (hasFieldEdits) {
          const updateInput: UpdateGoalBodyDto = {
            revision: revisionAlreadyChecked
              ? latestGoal!.revision
              : expectedRevision.toString(10),
            ...(typeof merged.name === "string" ? { name: merged.name } : {}),
            ...(typeof merged.targetMinor === "string"
              ? { targetMinor: merged.targetMinor }
              : {}),
            ...(typeof merged.currency === "string"
              ? { currency: normalizeCurrency(merged.currency) }
              : {}),
            ...(merged.targetOn !== undefined
              ? {
                  targetOn:
                    typeof merged.targetOn === "string"
                      ? assertIsoDay(merged.targetOn)
                      : null,
                }
              : {}),
            ...(typeof merged.fundingMode === "string"
              ? { fundingMode: merged.fundingMode as GoalFundingMode }
              : {}),
            ...(merged.dedicatedAccountId !== undefined
              ? {
                  dedicatedAccountId:
                    typeof merged.dedicatedAccountId === "string"
                      ? merged.dedicatedAccountId
                      : null,
                }
              : {}),
            ...(merged.notes !== undefined
              ? {
                  notes:
                    typeof merged.notes === "string" ? merged.notes : null,
                }
              : {}),
          };
          latestGoal = await updateGoal(tx, goalId, updateInput, goalOpts);
          revisionAlreadyChecked = true;
        }

        if (merged.archived === true) {
          latestGoal = await archiveGoal(tx, goalId, {
            ...goalOpts,
            ...(revisionAlreadyChecked ? {} : { expectedRevision }),
          });
        }

        return {
          appliedResourceId: latestGoal!.id,
          appliedResourceKind: "goal",
          appliedScopeId: latestGoal!.scopeId,
          appliedSummary: {
            goalId: latestGoal!.id,
            name: latestGoal!.name,
            targetMinor: latestGoal!.targetMinor,
            archivedAt: latestGoal!.archivedAt,
            revision: latestGoal!.revision,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 11. propose_rule_update (optimistic concurrency + diffRows)
    // -------------------------------------------------------------------------
    propose_rule_update: {
      kind: "propose_rule_update",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          ruleId: Id;
          expectedRevision?: string;
          name?: string;
          priority?: number;
          pattern?: string;
          matchField?: "payee" | "title" | "both";
          categoryId?: Id;
          enabled?: boolean;
          detachFromPack?: boolean;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.name) assertNoCardSecretsInText(args.name, "name");
        if (args.pattern) assertNoCardSecretsInText(args.pattern, "pattern");

        const rRes = await tx.client.query<{
          id: string;
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: Visibility;
          name: string;
          priority: number;
          filters: Record<string, unknown>;
          category_id: string;
          enabled: boolean;
          revision: string;
        }>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  name, priority, filters, category_id, enabled,
                  revision::text AS revision
           FROM public.rules
           WHERE id = $1::uuid
           LIMIT 1`,
          [args.ruleId],
        );
        const existing = rRes.rows[0];
        if (!existing) {
          throw new NotFoundError("Rule not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        assertCallerViewMatchesVisibility(
          callerView,
          existing.visibility,
          "Rule",
        );
        if (
          args.expectedRevision !== undefined &&
          BigInt(args.expectedRevision) !== BigInt(existing.revision)
        ) {
          throw new ConflictError("Rule was modified concurrently", {
            code: "REVISION_CONFLICT",
            details: {
              expectedRevision: args.expectedRevision,
              currentRevision: existing.revision,
            },
          });
        }

        if (args.categoryId) {
          await helpers.assertCategoryInScope(
            tx,
            args.categoryId,
            existing.scope_id,
          );
        }

        const snapshot = extractRuleTextFilterSnapshot(existing.filters);
        const wantsTextFilterUpdate =
          args.pattern !== undefined || args.matchField !== undefined;
        const effectivePattern =
          args.pattern !== undefined
            ? args.pattern.trim()
            : args.matchField !== undefined
              ? snapshot.pattern
              : undefined;
        const effectiveMatchField: "payee" | "title" | "both" =
          args.matchField ?? snapshot.matchField ?? "both";
        if (args.matchField !== undefined && !effectivePattern) {
          throw new ValidationError(
            "pattern is required when changing matchField on a rule without an existing text pattern",
            { code: "INVALID_RULE_FILTERS" },
          );
        }
        if (
          wantsTextFilterUpdate &&
          effectivePattern !== undefined &&
          effectivePattern !== null
        ) {
          validateRuleFilters(
            mergeRuleFiltersPreservingNonText(
              snapshot.filters,
              effectivePattern,
              effectiveMatchField,
            ),
          );
        }

        const storageScope: Scope = {
          workspace_id: existing.workspace_id,
          scope_id: existing.scope_id,
          owner_user_id: existing.owner_user_id,
          visibility: existing.visibility,
        };

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            ruleId: existing.id,
            expectedRevision: existing.revision,
            ...(args.name !== undefined ? { name: args.name.trim() } : {}),
            ...(args.priority !== undefined ? { priority: args.priority } : {}),
            ...(wantsTextFilterUpdate &&
            effectivePattern !== undefined &&
            effectivePattern !== null
              ? {
                  pattern: effectivePattern,
                  matchField: effectiveMatchField,
                }
              : {}),
            ...(args.categoryId !== undefined
              ? { categoryId: args.categoryId }
              : {}),
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
            ...(args.detachFromPack !== undefined
              ? { detachFromPack: args.detachFromPack }
              : {}),
            before: {
              name: existing.name,
              priority: existing.priority,
              categoryId: existing.category_id,
              enabled: existing.enabled,
              pattern: snapshot.pattern,
              matchField: snapshot.matchField,
              isRegex: snapshot.isRegex,
              hasNonTextFilters: snapshot.hasNonTextFilters,
            },
            scopeVisibility: existing.visibility,
            targetVisibility: existing.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async executeInTx(tx, _ctx, _row, merged) {
        const ruleId = String(merged.ruleId ?? "");
        const expectedRevision = assertPgBigInt(
          BigInt(String(merged.expectedRevision ?? "0")),
          "expectedRevision",
        );

        const wantsTextFilterUpdate =
          merged.pattern !== undefined || merged.matchField !== undefined;

        let nextSerializedFilters: UpdateRuleBodyDto["filters"] | undefined;
        if (wantsTextFilterUpdate) {
          const curRes = await tx.client.query<{ filters: unknown }>(
            `SELECT filters
             FROM public.rules
             WHERE id = $1::uuid
             FOR UPDATE`,
            [ruleId],
          );
          const curRow = curRes.rows[0];
          if (!curRow) {
            throw new NotFoundError("Rule not found in active scope", {
              code: "NOT_FOUND",
            });
          }
          const curSnapshot = extractRuleTextFilterSnapshot(curRow.filters);
          const effectiveRulePattern =
            typeof merged.pattern === "string" &&
            merged.pattern.trim().length > 0
              ? merged.pattern.trim()
              : curSnapshot.pattern;
          if (!effectiveRulePattern) {
            throw new ValidationError(
              "pattern is required when changing matchField on a rule without an existing text pattern",
              { code: "INVALID_RULE_FILTERS" },
            );
          }
          const effectiveMatchField: "payee" | "title" | "both" =
            merged.matchField === "payee" ||
            merged.matchField === "title" ||
            merged.matchField === "both"
              ? merged.matchField
              : (curSnapshot.matchField ?? "both");

          const mergedFilters = mergeRuleFiltersPreservingNonText(
            curSnapshot.filters,
            effectiveRulePattern,
            effectiveMatchField,
          );
          nextSerializedFilters = serializeRuleFilters(mergedFilters);
        }

        const updateInput: UpdateRuleBodyDto = {
          revision: expectedRevision.toString(10),
          ...(typeof merged.name === "string" ? { name: merged.name } : {}),
          ...(typeof merged.priority === "number"
            ? { priority: Math.trunc(merged.priority) }
            : {}),
          ...(nextSerializedFilters !== undefined
            ? { filters: nextSerializedFilters }
            : {}),
          ...(typeof merged.categoryId === "string"
            ? { categoryId: merged.categoryId }
            : {}),
          ...(typeof merged.enabled === "boolean"
            ? { enabled: merged.enabled }
            : {}),
          ...(merged.detachFromPack === true ? { detachFromPack: true } : {}),
        };

        const updated = await updateRuleApi(tx, ruleId, updateInput);
        return {
          appliedResourceId: updated.id,
          appliedResourceKind: "rule",
          appliedScopeId: updated.scopeId,
          appliedSummary: {
            ruleId: updated.id,
            name: updated.name,
            priority: updated.priority,
            categoryId: updated.categoryId,
            enabled: updated.enabled,
            revision: updated.revision,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 12. propose_workspace_modules (Owner-only, security-excluded, dependency-checked)
    // -------------------------------------------------------------------------
    propose_workspace_modules: {
      kind: "propose_workspace_modules",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as {
          title: string;
          rationale: string;
          enableModules?: ModuleKey[];
          disableModules?: ModuleKey[];
          expectedRevision?: string;
        };
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");

        const transition = await computeAndValidateWorkspaceModulesTransition(
          tx,
          args.enableModules ?? [],
          args.disableModules ?? [],
          args.expectedRevision !== undefined
            ? BigInt(args.expectedRevision)
            : undefined,
        );

        const { storageScope, targetScope } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            false,
            undefined,
            "shared",
          );

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            expectedRevision: transition.currentRevision.toString(10),
            enableModules: transition.enableModules,
            disableModules: transition.disableModules,
            autoAddedParentModules: transition.autoAddedParentModules,
            beforeEnabledModules: transition.currentEnabled,
            nextEnabledModules: transition.nextEnabled,
            scopeVisibility: targetScope.visibility,
            targetVisibility: targetScope.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async executeInTx(tx, _ctx, row, merged) {
        const enableModules = Array.isArray(merged.enableModules)
          ? (merged.enableModules as ModuleKey[])
          : [];
        const disableModules = Array.isArray(merged.disableModules)
          ? (merged.disableModules as ModuleKey[])
          : [];
        const expectedRevision =
          typeof merged.expectedRevision === "string"
            ? assertPgBigInt(BigInt(merged.expectedRevision), "expectedRevision")
            : undefined;

        const transition = await computeAndValidateWorkspaceModulesTransition(
          tx,
          enableModules,
          disableModules,
          expectedRevision,
          { forUpdate: true },
        );

        const prefs = await updateWorkspacePreferences(tx, {
          preset: "custom",
          enabledModules: transition.nextEnabled,
        });

        return {
          appliedResourceId: prefs.workspaceId,
          appliedResourceKind: "workspace_modules",
          appliedScopeId: row.scope_id,
          appliedSummary: {
            workspaceId: prefs.workspaceId,
            enabledModules: [...prefs.enabledModules],
            autoAddedParentModules: transition.autoAddedParentModules,
            revision: prefs.revision,
          },
        };
      },
    },
  };
}
