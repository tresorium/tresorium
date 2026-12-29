import type {
  AiProposalBudgetPayloadDto,
  AiProposalDto,
  AiProposalGoalPayloadDto,
  AiProposalKindDto,
  AiProposalRulePayloadDto,
  AiProposalStatusDto,
  ApproveAiProposalBodyDto,
  ApproveAiProposalResponseDto,
} from "@tresorium/contracts";
import {
  addMonthsToIsoDay,
  type AppliedResourceKind,
  assertIsoDay,
  assertNoCardSecretsInText,
  assertNoForbiddenCardKeys,
  assertPgBigInt,
  buildDeterministicImpactSummary,
  ConflictError,
  type Ctx,
  type Day,
  DomainError,
  enabled,
  ForbiddenError,
  type Id,
  type Instant,
  isRegisteredProposalKind,
  isUuid,
  type MoneyTx,
  normalizeCurrency,
  NotFoundError,
  pairDetailed,
  type ProposeBudgetArgs,
  type ProposeGoalArgs,
  type ProposeReceiptCommitArgs,
  type ProposeRefreshFreeQuotesArgs,
  type ProposeRuleArgs,
  type ProposeTransactionArgs,
  type ProposeTransactionUpdateArgs,
  type Quote,
  REGISTERED_ACTION_METADATA,
  type RegisteredProposalKind,
  type Scope,
  type SupportedCurrency,
  type TresoProposalSourceMode,
  ValidationError,
  type View,
  type Visibility,
  WAVE1_ACTION_METADATA,
  type Wave1ProposalKind,
} from "@tresorium/core";
import { createBudgetCore } from "@tresorium/core/budgets";
import { normalizeFingerprintText } from "@tresorium/core/reconcile";
import {
  compileRuleRegex,
  createRuleCore,
  type RuleFilters,
  validateRuleFilters,
} from "@tresorium/core/rules";
import {
  registerAfterCommit,
  type ScopeDb,
  type Tx,
  withScope,
} from "@tresorium/db";
import { type FixOptions, fix } from "@tresorium/providers";
import type pg from "pg";
import type { Dispatcher } from "undici";
import { getTodayInTimeZone, resolveTargetScope } from "../accounts.js";
import {
  AUDIT_ACTIONS,
  type AuditDb,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "../audit.js";
import {
  applyItems,
  createTransactionForDocument,
  prepareCreateDocumentTransactionFx,
  type ReceiptItemSaveInput,
  replaceDocumentLinks,
  saveReceiptItems,
  updateDocumentMetadata,
} from "../documents/match.js";
import {
  commitStagedDocumentInTx,
  type DocumentStorageBackend,
  loadReadyDocumentRow,
  revokeAndDeleteDocument,
} from "../documents/store.js";
import { createGoal } from "../goals.js";
import type { MarketProvidersMap } from "../quotes.js";
import type { ScopedRunner } from "../routes.js";
import { setTransactionTagsApi } from "../rules.js";
import {
  createTransaction,
  loadTransactionDtoById,
  type PreparedFxQuote,
  prepareCreateTransactionFx,
  prepareUpdateTransactionFx,
  resolveFxOutsideTx,
  updateTransaction,
} from "../transactions.js";
import { executeFreeValuationsRefresh } from "../valuations.js";
import type { KekKeyring } from "../vault.js";
import { readActiveMembershipEpoch } from "../visibility.js";
import { createWave2ServerRegistry } from "./wave2Actions.js";
import { createWave3ServerRegistry } from "./wave3Actions.js";

export const DEFAULT_ACTION_PROPOSAL_TTL_SECONDS = 24 * 60 * 60; // 24h (DB CHECK <= 7 days)
export const MAX_ACTION_PROPOSAL_TTL_SECONDS = 7 * 24 * 60 * 60 - 60;
export const MAX_ACTIVE_PENDING_PROPOSALS_PER_SCOPE = 50;
export const DEFAULT_STALE_APPLYING_SECONDS = 60;
const RULE_AFFECTED_COUNT_MAX_SCAN_ROWS = 20_000;

export const AI_PROPOSAL_SELECT_COLUMNS = `
  id,
  workspace_id,
  scope_id,
  owner_user_id,
  visibility,
  proposal_kind,
  status,
  source_mode,
  title,
  rationale,
  payload_json,
  approved_overrides_json,
  created_by_user_id,
  decided_by_user_id,
  decided_at,
  expires_at,
  applied_resource_id,
  applied_resource_kind,
  applied_scope_id,
  applied_summary_json,
  staged_document_id,
  applying_started_at,
  created_at,
  updated_at,
  revision::text AS revision
` as const;

export interface ActionProposalDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly proposal_kind: AiProposalKindDto;
  readonly status: AiProposalStatusDto;
  readonly source_mode: TresoProposalSourceMode;
  readonly title: string;
  readonly rationale: string;
  readonly payload_json: unknown;
  readonly approved_overrides_json: unknown;
  readonly created_by_user_id: string;
  readonly decided_by_user_id: string | null;
  readonly decided_at: Date | string | null;
  readonly expires_at: Date | string;
  readonly applied_resource_id: string | null;
  readonly applied_resource_kind: AppliedResourceKind | null;
  readonly applied_scope_id: string | null;
  readonly applied_summary_json: unknown;
  readonly staged_document_id: string | null;
  readonly applying_started_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
  readonly is_expired?: boolean;
  readonly is_applying_stale?: boolean;
}

export interface ActionProposalAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface ActionProposalCreateOptions extends ActionProposalAuditOptions {
  readonly proposalTtlSeconds?: number;
  readonly locale?: string;
}

export interface CreatePendingActionProposalParams {
  readonly pool?: ScopeDb;
  readonly tx?: Tx;
  readonly ctx: Ctx;
  readonly callerView: View;
  readonly expectedEpoch?: bigint;
  readonly proposalKind: RegisteredProposalKind;
  readonly sourceMode: TresoProposalSourceMode;
  readonly rawArgs: unknown;
  readonly stagedDocumentId?: Id | null;
  readonly options?: ActionProposalCreateOptions;
}

export interface PrepareActionProposalApprovalOptions {
  readonly fxOptions?: FixOptions;
}

export interface PreparedApprovalContext {
  readonly quotes: ReadonlyMap<SupportedCurrency, Quote>;
  readonly primaryTxFx?: PreparedFxQuote;
  readonly counterTxFx?: PreparedFxQuote;
  readonly updateTxFx?: PreparedFxQuote | null;
  readonly documentTxFx?: PreparedFxQuote;
  readonly inboxBookingFx?: PreparedFxQuote | null;
  readonly tradeCashFx?: Quote;
}

export interface ApproveActionProposalOptions extends ActionProposalAuditOptions {
  readonly quotes?: ReadonlyMap<SupportedCurrency, Quote>;
  readonly locale?: string;
  readonly keyring?: KekKeyring;
  readonly storage?: DocumentStorageBackend;
  readonly bufferDir?: string;
  readonly approvalView?: View;
}

export interface RejectActionProposalOptions extends ActionProposalAuditOptions {
  readonly storage?: DocumentStorageBackend;
  readonly staleApplyingSeconds?: number;
  readonly locale?: string;
}

export interface ApplyThreePhaseRefreshProposalParams
  extends ActionProposalAuditOptions {
  readonly ctx: Ctx;
  readonly runScoped: ScopedRunner;
  readonly proposalId: Id;
  readonly scopePool?: ScopeDb;
  readonly workerPool?: pg.Pool;
  readonly fxOptions?: FixOptions;
  readonly quoteProviders?: MarketProvidersMap;
  readonly marketDispatcher?: Dispatcher;
  readonly now?: () => Instant;
  readonly staleApplyingSeconds?: number;
  readonly locale?: string;
}

export interface WorkspaceMeta {
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
  readonly country: string;
}

export interface NormalizedProposalInput {
  readonly title: string;
  readonly rationale: string;
  readonly storageScope: Scope;
  readonly payloadJson: Record<string, unknown>;
  readonly stagedDocumentId: Id | null;
}

export interface ActionExecutionResult {
  readonly appliedResourceId: Id | null;
  readonly appliedResourceKind: AppliedResourceKind;
  readonly appliedScopeId: Id;
  readonly appliedSummary: Record<string, unknown> | null;
}

interface ScopedTransactionMatchRow {
  readonly payee: string;
  readonly title: string;
}

// =============================================================================
// Shared Validation, Scope, Audit & Serialization Helpers
// =============================================================================

function canCtxWrite(ctx: Ctx): boolean {
  return ctx.role === "owner" || ctx.role === "member";
}

function assertRoleForAction(
  ctx: Ctx,
  requiredRole: "writer" | "owner",
  actionDescription: string,
): void {
  if (requiredRole === "owner") {
    if (ctx.role !== "owner") {
      throw new ForbiddenError(`Only workspace owners can ${actionDescription}`, {
        code: "FORBIDDEN",
      });
    }
    return;
  }
  if (!canCtxWrite(ctx)) {
    throw new ForbiddenError(`Viewers cannot ${actionDescription}`, {
      code: "FORBIDDEN",
    });
  }
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function assertNoCardSecretsDeep(
  value: unknown,
  fieldPath = "overrides",
  depth = 0,
): void {
  if (depth > 8 || value === null || value === undefined) {
    return;
  }
  if (typeof value === "string") {
    assertNoCardSecretsInText(value, fieldPath);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoCardSecretsDeep(value[i], `${fieldPath}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Pure integer crypto/trade atom counts (e.g. 18-decimal ETH wei = 10^18)
      // can be 16-19 digits and must not false-positive as Luhn card PANs.
      if (
        k === "quantityAtoms" &&
        typeof v === "string" &&
        /^\d{1,30}$/.test(v.trim())
      ) {
        continue;
      }
      assertNoCardSecretsDeep(v, `${fieldPath}.${k}`, depth + 1);
    }
  }
}

function escapeRe2Literal(pattern: string): string {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildProposedRuleFilters(
  pattern: string,
  matchField: "payee" | "title" | "both",
): RuleFilters {
  const trimmed = pattern.trim();
  if (matchField === "payee") {
    return { payee: trimmed };
  }
  if (matchField === "title") {
    return { title: trimmed };
  }
  return {
    regex: escapeRe2Literal(trimmed),
    regexField: "both",
  };
}

async function getWorkspaceMeta(tx: Tx): Promise<WorkspaceMeta> {
  const res = await tx.client.query<{
    base_currency: string;
    timezone: string;
    country: string;
  }>(
    `SELECT base_currency, timezone, country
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
    baseCurrency: normalizeCurrency(row.base_currency),
    timezone: row.timezone,
    country: row.country,
  };
}

function resolveDefaultLocaleForWorkspace(
  country: string,
  explicitLocale?: string,
): string {
  if (explicitLocale && explicitLocale.trim().length > 0) {
    return explicitLocale.trim();
  }
  return country.trim().toUpperCase() === "PL" ? "pl-PL" : "en-US";
}

async function assertProposalModulesEnabled(
  tx: Tx,
  sourceMode: TresoProposalSourceMode,
  proposalKind: RegisteredProposalKind,
): Promise<void> {
  if (sourceMode === "assistant_llm" || sourceMode === "mcp_external") {
    if (!(await enabled(tx, "ai_assistant"))) {
      throw new ForbiddenError(
        "Module 'ai_assistant' is disabled for this workspace",
        { code: "MODULE_DISABLED" },
      );
    }
  }
  const meta = REGISTERED_ACTION_METADATA[proposalKind];
  for (const mod of meta.requiredModules) {
    if (!(await enabled(tx, mod))) {
      throw new ForbiddenError(
        `Module '${mod}' is disabled for this workspace`,
        { code: "MODULE_DISABLED" },
      );
    }
  }
}

function schedulePostCommitProposalAudit(
  tx: Tx,
  params: {
    readonly actor: Id;
    readonly action: string;
    readonly scope: Scope | null;
    readonly auditDb?: AuditDb;
    readonly auditEnabled?: boolean;
    readonly ip?: string | null;
    readonly userAgent?: string | null;
  },
): void {
  if (!params.auditDb && !params.auditEnabled) return;
  const ip = sanitizeAuditIp(params.ip ?? null);
  const userAgent = sanitizeAuditUserAgent(params.userAgent ?? null);
  const emit = async () => {
    try {
      await audit(
        {
          actor: params.actor,
          action: params.action,
          result: "success",
          ip,
          userAgent,
          at: new Date().toISOString(),
          scope: params.scope,
        },
        params.auditDb ? { db: params.auditDb } : {},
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

function parseQuantityMilli(raw: string | undefined): number {
  if (!raw || raw.trim().length === 0) {
    return 1000;
  }
  const normalized = raw.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,6})?$/.test(normalized)) {
    return 1000;
  }
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 1000;
  }
  return Math.max(1, Math.min(1_000_000_000, Math.round(parsed * 1000)));
}

function throwZodValidationError(
  issues: readonly {
    readonly message: string;
    readonly params?: Record<string, unknown>;
  }[],
  defaultCode: string,
): never {
  for (const issue of issues) {
    const issueCode =
      issue.params && typeof issue.params.errorCode === "string"
        ? issue.params.errorCode
        : null;
    if (issueCode === "CARD_SECRET_FORBIDDEN") {
      throw new ValidationError(issue.message, {
        code: "CARD_SECRET_FORBIDDEN",
      });
    }
  }
  throw new ValidationError(
    issues[0]?.message ?? "Proposal payload validation failed",
    { code: defaultCode },
  );
}

/**
 * Resolves the storage scope and initial target scope for a new proposal.
 *
 * Security invariant (No Cross-Scope Leak):
 * - `view=all` + `allowVisibilityOverride: true` -> ALWAYS stores the proposal row
 *   in the caller's PRIVATE scope, recording `targetVisibility` in `payload_json`.
 * - `view=ours` -> stores in SHARED scope with `allowVisibilityOverride = false`.
 * - `view=mine` -> stores in PRIVATE scope with `allowVisibilityOverride = false`.
 */
async function resolveCreateStorageAndTargetScope(
  tx: Tx,
  ctx: Ctx,
  callerView: View,
  metaAllowVisibilityOverride: boolean,
  requestedVisibility: Visibility | undefined,
  inferredVisibility: Visibility = "shared",
): Promise<{
  readonly storageScope: Scope;
  readonly targetScope: Scope;
  readonly allowVisibilityOverride: boolean;
}> {
  if (callerView === "mine") {
    const priv = await resolveTargetScope(tx, ctx, "private");
    return {
      storageScope: priv,
      targetScope: priv,
      allowVisibilityOverride: false,
    };
  }
  if (callerView === "ours") {
    const shared = await resolveTargetScope(tx, ctx, "shared");
    return {
      storageScope: shared,
      targetScope: shared,
      allowVisibilityOverride: false,
    };
  }

  // callerView === "all"
  const effectiveTargetVis: Visibility =
    requestedVisibility ?? inferredVisibility;
  const targetScope = await resolveTargetScope(tx, ctx, effectiveTargetVis);
  if (metaAllowVisibilityOverride) {
    const storageScope =
      effectiveTargetVis === "private"
        ? targetScope
        : await resolveTargetScope(tx, ctx, "private");
    return {
      storageScope,
      targetScope,
      allowVisibilityOverride: true,
    };
  }
  return {
    storageScope: targetScope,
    targetScope,
    allowVisibilityOverride: false,
  };
}

function getRowEffectiveAllowVisibilityOverride(
  row: ActionProposalDbRow,
  payload: Record<string, unknown>,
): boolean {
  if (!isRegisteredProposalKind(row.proposal_kind)) return false;
  const meta = REGISTERED_ACTION_METADATA[row.proposal_kind];
  if (!meta.allowVisibilityOverride) return false;
  // Shared proposal rows NEVER permit visibility override (shared -> private forbidden!)
  if (row.visibility === "shared") return false;
  return payload.allowVisibilityOverride === true;
}

function getRowStoredTargetVisibility(
  row: ActionProposalDbRow,
  payload: Record<string, unknown>,
): Visibility {
  if (
    payload.targetVisibility === "private" ||
    payload.targetVisibility === "shared"
  ) {
    return payload.targetVisibility;
  }
  if (
    payload.scopeVisibility === "private" ||
    payload.scopeVisibility === "shared"
  ) {
    return payload.scopeVisibility;
  }
  return row.visibility;
}

interface ValidatedOverrideOutcome {
  readonly normalizedOverrides: Record<string, unknown> | null;
  readonly mergedPayload: Record<string, unknown>;
  readonly effectiveTitle: string;
  readonly effectiveTargetVisibility: Visibility;
}

/**
 * Strictly validates `body.overrides` against card-secret guards, `def.overrideSchema`,
 * cross-scope privacy invariants (`shared -> private` forbidden, `allowVisibilityOverride`,
 * `body.view` pinning), and produces the merged payload ready for domain invariant checks.
 */
function validateAndMergeApprovalOverrides(
  row: ActionProposalDbRow,
  kind: RegisteredProposalKind,
  body: ApproveAiProposalBodyDto,
): ValidatedOverrideOutcome {
  const meta = REGISTERED_ACTION_METADATA[kind];
  const basePayload = asPlainRecord(row.payload_json) ?? {};
  const rowAllowsVisOverride = getRowEffectiveAllowVisibilityOverride(
    row,
    basePayload,
  );
  const storedTargetVis = getRowStoredTargetVisibility(row, basePayload);

  const rawOverrides = body.overrides;
  if (rawOverrides === undefined || Object.keys(rawOverrides).length === 0) {
    if (body.view === "mine" && storedTargetVis !== "private") {
      throw new ForbiddenError(
        "Approval view 'mine' restricts target visibility to private",
        { code: "SCOPE_OVERRIDE_FORBIDDEN" },
      );
    }
    if (body.view === "ours" && storedTargetVis !== "shared") {
      throw new ForbiddenError(
        "Approval view 'ours' restricts target visibility to shared",
        { code: "SCOPE_OVERRIDE_FORBIDDEN" },
      );
    }
    return {
      normalizedOverrides: null,
      mergedPayload: { ...basePayload },
      effectiveTitle: row.title,
      effectiveTargetVisibility: storedTargetVis,
    };
  }

  assertNoForbiddenCardKeys(rawOverrides);
  assertNoCardSecretsDeep(rawOverrides, "overrides");

  // Support both `targetVisibility` and `scopeVisibility` alias ONLY on actions that declare allowVisibilityOverride
  const candidateForSchema: Record<string, unknown> = { ...rawOverrides };
  const hasTargetVisKey = Object.prototype.hasOwnProperty.call(
    rawOverrides,
    "targetVisibility",
  );
  const hasScopeVisKey = Object.prototype.hasOwnProperty.call(
    rawOverrides,
    "scopeVisibility",
  );
  if (meta.allowVisibilityOverride && hasTargetVisKey) {
    if (
      hasScopeVisKey &&
      rawOverrides.targetVisibility !== rawOverrides.scopeVisibility
    ) {
      throw new ValidationError(
        "Conflicting targetVisibility and scopeVisibility in overrides",
        { code: "INVALID_PROPOSAL_OVERRIDES" },
      );
    }
    candidateForSchema.scopeVisibility = rawOverrides.targetVisibility;
    delete candidateForSchema.targetVisibility;
  }

  const parsed = meta.overrideSchema.safeParse(candidateForSchema);
  if (!parsed.success) {
    throwZodValidationError(
      parsed.error.issues as Array<{
        message: string;
        params?: Record<string, unknown>;
      }>,
      "INVALID_PROPOSAL_OVERRIDES",
    );
  }

  const validatedRaw = asPlainRecord(parsed.data) ?? {};
  const validated: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(validatedRaw)) {
    if (v !== undefined) {
      validated[k] = v;
    }
  }
  const hasDefinedOverride = (key: string): boolean =>
    Object.prototype.hasOwnProperty.call(validated, key) &&
    validated[key] !== undefined;
  const requestedVis =
    validated.scopeVisibility === "private" ||
    validated.scopeVisibility === "shared"
      ? (validated.scopeVisibility as Visibility)
      : undefined;

  if (requestedVis !== undefined) {
    // Hard cross-scope privacy invariant: NEVER allow shared -> private!
    if (row.visibility === "shared" && requestedVis === "private") {
      throw new ForbiddenError(
        "Cannot override a shared proposal to private scope",
        { code: "SCOPE_OVERRIDE_FORBIDDEN" },
      );
    }
    if (!rowAllowsVisOverride && requestedVis !== storedTargetVis) {
      throw new ForbiddenError(
        "Visibility override is not permitted for this proposal",
        { code: "SCOPE_OVERRIDE_FORBIDDEN" },
      );
    }
  }

  const effectiveTargetVisibility: Visibility = requestedVis ?? storedTargetVis;
  if (body.view === "mine" && effectiveTargetVisibility !== "private") {
    throw new ForbiddenError(
      "Approval view 'mine' restricts target visibility to private",
      { code: "SCOPE_OVERRIDE_FORBIDDEN" },
    );
  }
  if (body.view === "ours" && effectiveTargetVisibility !== "shared") {
    throw new ForbiddenError(
      "Approval view 'ours' restricts target visibility to shared",
      { code: "SCOPE_OVERRIDE_FORBIDDEN" },
    );
  }

  const mergedPayload: Record<string, unknown> = {
    ...basePayload,
    ...validated,
  };
  if (requestedVis !== undefined) {
    mergedPayload.targetVisibility = effectiveTargetVisibility;
    mergedPayload.scopeVisibility = effectiveTargetVisibility;
  }
  if (kind === "propose_transaction") {
    const hasAmountMinorOverride = hasDefinedOverride("amountMinor");
    const hasAccountIdOverride = hasDefinedOverride("accountId");
    const hasCounterAccountIdOverride = hasDefinedOverride("counterAccountId");
    const hasCounterAmountMinorOverride =
      hasDefinedOverride("counterAmountMinor");
    const baseCounterEqualsAmount =
      basePayload.counterAmountMinor !== undefined &&
      basePayload.counterAmountMinor !== null &&
      basePayload.amountMinor !== undefined &&
      basePayload.amountMinor !== null &&
      String(basePayload.counterAmountMinor) === String(basePayload.amountMinor);
    if (
      !hasCounterAmountMinorOverride &&
      (hasAmountMinorOverride ||
        hasAccountIdOverride ||
        hasCounterAccountIdOverride) &&
      baseCounterEqualsAmount
    ) {
      mergedPayload.counterAmountMinor = null;
    }
  }
  if (kind === "propose_receipt_commit") {
    const hasWarrantyMonthsOverride = hasDefinedOverride("warrantyMonths");
    const hasWarrantyUntilOverride = hasDefinedOverride("warrantyUntil");
    if (hasWarrantyMonthsOverride && !hasWarrantyUntilOverride) {
      delete mergedPayload.warrantyUntil;
    } else if (hasWarrantyUntilOverride && !hasWarrantyMonthsOverride) {
      delete mergedPayload.warrantyMonths;
    }
  }
  if (kind === "propose_subscription") {
    if (hasDefinedOverride("accountId")) {
      mergedPayload.autoStandingOrderLabel = null;
      if (!hasDefinedOverride("paymentMethodId")) {
        mergedPayload.paymentMethodId = null;
      }
    }
  }
  if (kind === "propose_personal_loan") {
    const hasPartyIdOverride = hasDefinedOverride("partyId");
    const hasPartyAliasOverride = hasDefinedOverride("partyAlias");
    if (hasPartyIdOverride) {
      if (validated.partyId === null) {
        delete mergedPayload.partyId;
      } else if (!hasPartyAliasOverride) {
        // Clear stale base partyAlias so executeInTx & summary resolve canonical DB alias for the new partyId
        delete mergedPayload.partyAlias;
      }
    } else if (hasPartyAliasOverride) {
      // Overriding partyAlias without partyId switches counterparty cleanly away from stale base partyId
      delete mergedPayload.partyId;
    }
  }
  const effectiveTitle =
    typeof validated.title === "string" && validated.title.trim().length > 0
      ? validated.title.trim()
      : row.title;

  const storedOverrides: Record<string, unknown> = { ...validated };
  if (requestedVis !== undefined) {
    storedOverrides.targetVisibility = effectiveTargetVisibility;
  }

  return {
    normalizedOverrides:
      Object.keys(storedOverrides).length > 0 ? storedOverrides : null,
    mergedPayload,
    effectiveTitle,
    effectiveTargetVisibility,
  };
}

// =============================================================================
// Rule Affected Count & Human Name Resolution for Deterministic Impact Summary
// =============================================================================

function countRuleMatchesInRows(
  rows: readonly ScopedTransactionMatchRow[],
  rule: Pick<AiProposalRulePayloadDto, "pattern" | "matchField">,
): number {
  const trimmed = rule.pattern.trim();
  if (trimmed.length === 0 || rows.length === 0) {
    return 0;
  }
  if (rule.matchField === "payee") {
    const expected = normalizeFingerprintText(trimmed);
    if (expected.length === 0) return 0;
    let count = 0;
    for (const row of rows) {
      if (normalizeFingerprintText(row.payee).includes(expected)) {
        count += 1;
      }
    }
    return count;
  }
  if (rule.matchField === "title") {
    const expected = normalizeFingerprintText(trimmed);
    if (expected.length === 0) return 0;
    let count = 0;
    for (const row of rows) {
      if (normalizeFingerprintText(row.title).includes(expected)) {
        count += 1;
      }
    }
    return count;
  }
  const compiled = compileRuleRegex(escapeRe2Literal(trimmed));
  let count = 0;
  for (const row of rows) {
    const payee = row.payee.trim();
    const title = row.title.trim();
    const both = payee && title ? `${payee} ${title}` : payee || title;
    if (compiled.test(payee) || compiled.test(title) || compiled.test(both)) {
      count += 1;
    }
  }
  return count;
}

async function loadPostedScopeTransactionsForRuleCount(
  tx: Tx,
  scopeId: Id,
): Promise<readonly ScopedTransactionMatchRow[]> {
  const res = await tx.client.query<ScopedTransactionMatchRow>(
    `SELECT payee, title
     FROM public.transactions
     WHERE workspace_id = app_rls.ctx_workspace_id()
       AND scope_id = $1::uuid
       AND status = 'posted'
     ORDER BY booked_on DESC, id DESC
     LIMIT $2::integer`,
    [scopeId, RULE_AFFECTED_COUNT_MAX_SCAN_ROWS],
  );
  return res.rows;
}

async function resolveRuleTargetScopeIdForCount(
  tx: Tx,
  row: ActionProposalDbRow,
  payload: Record<string, unknown>,
  sharedScopeIdCache: { value?: Id | null },
): Promise<Id> {
  if (row.applied_scope_id) {
    return row.applied_scope_id;
  }
  const targetVis = getRowStoredTargetVisibility(row, payload);
  if (targetVis === row.visibility) {
    return row.scope_id;
  }
  if (targetVis === "shared") {
    if (sharedScopeIdCache.value === undefined) {
      const res = await tx.client.query<{ id: string }>(
        `SELECT id
         FROM public.scopes
         WHERE workspace_id = app_rls.ctx_workspace_id()
           AND visibility = 'shared'
         LIMIT 1`,
      );
      sharedScopeIdCache.value = res.rows[0]?.id ?? null;
    }
    if (sharedScopeIdCache.value) {
      return sharedScopeIdCache.value;
    }
  }
  return row.scope_id;
}

async function computeProposalAffectedCount(
  tx: Tx,
  row: ActionProposalDbRow,
  scopeRowsCache: Map<string, readonly ScopedTransactionMatchRow[]>,
  sharedScopeIdCache: { value?: Id | null },
): Promise<number | null> {
  if (row.proposal_kind !== "propose_rule") {
    return null;
  }
  const basePayload = asPlainRecord(row.payload_json) ?? {};
  const overrides = asPlainRecord(row.approved_overrides_json);
  const effectivePayload = overrides
    ? { ...basePayload, ...overrides }
    : basePayload;
  const pattern =
    typeof effectivePayload.pattern === "string"
      ? effectivePayload.pattern
      : "";
  const rawMatchField = effectivePayload.matchField;
  const matchField: "payee" | "title" | "both" =
    rawMatchField === "payee" ||
    rawMatchField === "title" ||
    rawMatchField === "both"
      ? rawMatchField
      : "both";
  if (pattern.trim().length === 0) {
    return 0;
  }
  const targetScopeId = await resolveRuleTargetScopeIdForCount(
    tx,
    row,
    effectivePayload,
    sharedScopeIdCache,
  );
  const cacheKey = targetScopeId.toLowerCase();
  let rows = scopeRowsCache.get(cacheKey);
  if (!rows) {
    rows = await loadPostedScopeTransactionsForRuleCount(tx, targetScopeId);
    scopeRowsCache.set(cacheKey, rows);
  }
  return countRuleMatchesInRows(rows, { pattern, matchField });
}

interface ResolvedEntityNameMaps {
  readonly accountNames: Map<string, string>;
  readonly accountCurrencies: Map<string, string>;
  readonly accountVisibilities: Map<string, Visibility>;
  readonly categoryNames: Map<string, string>;
  readonly tagNames: Map<string, string>;
  readonly paymentMethodNames: Map<string, string>;
  readonly partyNames: Map<string, string>;
  readonly subscriptionNames: Map<string, string>;
  readonly contractNames: Map<string, string>;
  readonly inboxEventLabels: Map<string, string>;
  readonly portfolioNames: Map<string, string>;
  readonly instrumentNames: Map<string, string>;
  readonly assetNames: Map<string, string>;
  readonly budgetNames: Map<string, string>;
  readonly goalNames: Map<string, string>;
  readonly ruleNames: Map<string, string>;
}

function collectUuid(target: Set<string>, value: unknown): void {
  if (typeof value === "string" && isUuid(value)) {
    target.add(value);
  }
}

function collectUuidArray(target: Set<string>, value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    collectUuid(target, item);
  }
}

async function loadEntityNamesForProposals(
  tx: Tx,
  rows: readonly ActionProposalDbRow[],
): Promise<ResolvedEntityNameMaps> {
  const accountIds = new Set<string>();
  const categoryIds = new Set<string>();
  const tagIds = new Set<string>();
  const paymentMethodIds = new Set<string>();
  const partyIds = new Set<string>();
  const subscriptionIds = new Set<string>();
  const contractIds = new Set<string>();
  const inboxEventIds = new Set<string>();
  const portfolioIds = new Set<string>();
  const instrumentIds = new Set<string>();
  const assetIds = new Set<string>();
  const budgetIds = new Set<string>();
  const goalIds = new Set<string>();
  const ruleIds = new Set<string>();

  for (const row of rows) {
    const basePayload = asPlainRecord(row.payload_json) ?? {};
    const overrides = asPlainRecord(row.approved_overrides_json);
    const payloads = overrides ? [basePayload, overrides] : [basePayload];
    for (const p of payloads) {
      collectUuid(accountIds, p.accountId);
      collectUuid(accountIds, p.counterAccountId);
      collectUuid(accountIds, p.parentAccountId);
      collectUuid(accountIds, p.settlementAccountId);
      collectUuid(accountIds, p.dedicatedAccountId);
      collectUuid(categoryIds, p.categoryId);
      collectUuid(categoryIds, p.parentCategoryId);
      collectUuidArray(categoryIds, p.categoryIds);
      collectUuidArray(tagIds, p.tagIds);
      collectUuid(paymentMethodIds, p.paymentMethodId);
      collectUuid(partyIds, p.partyId);
      collectUuid(subscriptionIds, p.subscriptionId);
      collectUuid(contractIds, p.contractId);
      collectUuid(inboxEventIds, p.eventId);
      collectUuid(portfolioIds, p.portfolioId);
      collectUuid(instrumentIds, p.instrumentId);
      collectUuid(assetIds, p.assetId);
      collectUuid(budgetIds, p.budgetId);
      collectUuid(goalIds, p.goalId);
      collectUuid(ruleIds, p.ruleId);
      if (Array.isArray(p.participants)) {
        for (const item of p.participants) {
          const rec = asPlainRecord(item);
          if (rec) collectUuid(partyIds, rec.partyId);
        }
      }
      const split = asPlainRecord(p.split);
      if (split && Array.isArray(split.participants)) {
        for (const item of split.participants) {
          const rec = asPlainRecord(item);
          if (rec) collectUuid(partyIds, rec.partyId);
        }
      }
      const before = asPlainRecord(p.before);
      if (before) {
        collectUuid(accountIds, before.accountId);
        collectUuid(accountIds, before.dedicatedAccountId);
        collectUuid(categoryIds, before.categoryId);
        collectUuidArray(categoryIds, before.categoryIds);
        collectUuidArray(tagIds, before.tagIds);
        collectUuid(paymentMethodIds, before.paymentMethodId);
      }
    }
  }

  const accountNames = new Map<string, string>();
  const accountCurrencies = new Map<string, string>();
  const accountVisibilities = new Map<string, Visibility>();
  const categoryNames = new Map<string, string>();
  const tagNames = new Map<string, string>();
  const paymentMethodNames = new Map<string, string>();
  const partyNames = new Map<string, string>();
  const subscriptionNames = new Map<string, string>();
  const contractNames = new Map<string, string>();
  const inboxEventLabels = new Map<string, string>();
  const portfolioNames = new Map<string, string>();
  const instrumentNames = new Map<string, string>();
  const assetNames = new Map<string, string>();
  const budgetNames = new Map<string, string>();
  const goalNames = new Map<string, string>();
  const ruleNames = new Map<string, string>();

  if (accountIds.size > 0) {
    const res = await tx.client.query<{
      id: string;
      name: string;
      currency: string;
      visibility: Visibility;
    }>(
      `SELECT id, name, currency, visibility
       FROM public.accounts
       WHERE id = ANY($1::uuid[])`,
      [[...accountIds]],
    );
    for (const r of res.rows) {
      accountNames.set(r.id, r.name);
      accountCurrencies.set(r.id, normalizeCurrency(r.currency));
      accountVisibilities.set(r.id, r.visibility);
    }
  }

  if (categoryIds.size > 0) {
    const res = await tx.client.query<{ id: string; name: string }>(
      `SELECT id, name
       FROM public.categories
       WHERE id = ANY($1::uuid[])`,
      [[...categoryIds]],
    );
    for (const r of res.rows) {
      categoryNames.set(r.id, r.name);
    }
  }

  if (tagIds.size > 0) {
    const res = await tx.client.query<{ id: string; name: string }>(
      `SELECT id, name
       FROM public.tags
       WHERE id = ANY($1::uuid[])`,
      [[...tagIds]],
    );
    for (const r of res.rows) {
      tagNames.set(r.id, r.name);
    }
  }

  if (paymentMethodIds.size > 0) {
    const res = await tx.client.query<{ id: string; label: string }>(
      `SELECT id, label
       FROM public.payment_methods
       WHERE id = ANY($1::uuid[])`,
      [[...paymentMethodIds]],
    );
    for (const r of res.rows) {
      paymentMethodNames.set(r.id, r.label);
    }
  }

  if (partyIds.size > 0) {
    const res = await tx.client.query<{ id: string; alias: string }>(
      `SELECT id, alias
       FROM public.local_parties
       WHERE id = ANY($1::uuid[])`,
      [[...partyIds]],
    );
    for (const r of res.rows) {
      partyNames.set(r.id, r.alias);
    }
  }

  if (subscriptionIds.size > 0) {
    const res = await tx.client.query<{
      id: string;
      label: string;
      payee: string;
    }>(
      `SELECT id, label, payee
       FROM public.subscriptions
       WHERE id = ANY($1::uuid[])`,
      [[...subscriptionIds]],
    );
    for (const r of res.rows) {
      subscriptionNames.set(r.id, r.label || r.payee);
    }
  }

  if (contractIds.size > 0) {
    const res = await tx.client.query<{ id: string; name: string }>(
      `SELECT id, name
       FROM public.contracts
       WHERE id = ANY($1::uuid[])`,
      [[...contractIds]],
    );
    for (const r of res.rows) {
      contractNames.set(r.id, r.name);
    }
  }

  if (inboxEventIds.size > 0) {
    const res = await tx.client.query<{ id: string; merchant: string }>(
      `SELECT id, merchant
       FROM public.inbox_events
       WHERE id = ANY($1::uuid[])`,
      [[...inboxEventIds]],
    );
    for (const r of res.rows) {
      inboxEventLabels.set(r.id, r.merchant);
    }
  }

  if (portfolioIds.size > 0) {
    const res = await tx.client.query<{ id: string; name: string }>(
      `SELECT id, name FROM public.portfolios WHERE id = ANY($1::uuid[])`,
      [[...portfolioIds]],
    );
    for (const r of res.rows) {
      portfolioNames.set(r.id, r.name);
    }
  }

  if (instrumentIds.size > 0) {
    const res = await tx.client.query<{ id: string; symbol: string }>(
      `SELECT id, symbol FROM public.instruments WHERE id = ANY($1::uuid[])`,
      [[...instrumentIds]],
    );
    for (const r of res.rows) {
      instrumentNames.set(r.id, r.symbol);
    }
  }

  if (assetIds.size > 0) {
    const res = await tx.client.query<{ id: string; name: string }>(
      `SELECT id, name FROM public.properties WHERE id = ANY($1::uuid[])`,
      [[...assetIds]],
    );
    for (const r of res.rows) {
      assetNames.set(r.id, r.name);
    }
  }

  if (budgetIds.size > 0) {
    const res = await tx.client.query<{ id: string; name: string }>(
      `SELECT id, name FROM public.budgets WHERE id = ANY($1::uuid[])`,
      [[...budgetIds]],
    );
    for (const r of res.rows) {
      budgetNames.set(r.id, r.name);
    }
  }

  if (goalIds.size > 0) {
    const res = await tx.client.query<{ id: string; name: string }>(
      `SELECT id, name FROM public.goals WHERE id = ANY($1::uuid[])`,
      [[...goalIds]],
    );
    for (const r of res.rows) {
      goalNames.set(r.id, r.name);
    }
  }

  if (ruleIds.size > 0) {
    const res = await tx.client.query<{ id: string; name: string }>(
      `SELECT id, name FROM public.rules WHERE id = ANY($1::uuid[])`,
      [[...ruleIds]],
    );
    for (const r of res.rows) {
      ruleNames.set(r.id, r.name);
    }
  }

  return {
    accountNames,
    accountCurrencies,
    accountVisibilities,
    categoryNames,
    tagNames,
    paymentMethodNames,
    partyNames,
    subscriptionNames,
    contractNames,
    inboxEventLabels,
    portfolioNames,
    instrumentNames,
    assetNames,
    budgetNames,
    goalNames,
    ruleNames,
  };
}

function mapActionProposalRowToDto(
  row: ActionProposalDbRow,
  context: {
    readonly affectedCount: number | null;
    readonly baseCurrency: SupportedCurrency;
    readonly locale: string;
    readonly entityNames: ResolvedEntityNameMaps;
  },
): AiProposalDto {
  const payload = asPlainRecord(row.payload_json) ?? {};
  const approvedOverrides = asPlainRecord(row.approved_overrides_json);
  const appliedSummary = asPlainRecord(row.applied_summary_json);
  const effectivePayload = approvedOverrides
    ? { ...payload, ...approvedOverrides }
    : payload;

  let ruleProposal: AiProposalRulePayloadDto | null = null;
  let budgetProposal: AiProposalBudgetPayloadDto | null = null;
  let goalProposal: AiProposalGoalPayloadDto | null = null;

  const targetVis = getRowStoredTargetVisibility(row, effectivePayload);

  if (row.proposal_kind === "propose_rule") {
    const rawMatchField = effectivePayload.matchField;
    const matchField: "payee" | "title" | "both" =
      rawMatchField === "payee" ||
      rawMatchField === "title" ||
      rawMatchField === "both"
        ? rawMatchField
        : "both";
    ruleProposal = {
      pattern: String(effectivePayload.pattern ?? ""),
      matchField,
      categoryId: String(effectivePayload.categoryId ?? ""),
      priority: Number(effectivePayload.priority ?? 100),
      scopeVisibility: targetVis,
    };
  } else if (row.proposal_kind === "propose_budget") {
    budgetProposal = {
      categoryId: String(effectivePayload.categoryId ?? ""),
      limitMinor: String(effectivePayload.limitMinor ?? "0"),
      currency: String(effectivePayload.currency ?? context.baseCurrency),
      month:
        typeof effectivePayload.month === "string"
          ? effectivePayload.month
          : null,
      scopeVisibility: targetVis,
    };
  } else if (row.proposal_kind === "propose_goal") {
    goalProposal = {
      name: String(effectivePayload.name ?? row.title),
      targetMinor: String(effectivePayload.targetMinor ?? "0"),
      currency: String(effectivePayload.currency ?? context.baseCurrency),
      targetOn:
        typeof effectivePayload.targetOn === "string"
          ? effectivePayload.targetOn
          : null,
      scopeVisibility: targetVis,
      notes:
        typeof effectivePayload.notes === "string"
          ? effectivePayload.notes
          : null,
    };
  }

  const isRegistered = isRegisteredProposalKind(row.proposal_kind);
  const meta = isRegistered ? REGISTERED_ACTION_METADATA[row.proposal_kind] : null;
  const rawSummary = isRegistered
    ? buildDeterministicImpactSummary(row.proposal_kind, effectivePayload, {
        locale: context.locale,
        baseCurrency: context.baseCurrency,
        accountNames: context.entityNames.accountNames,
        accountCurrencies: context.entityNames.accountCurrencies,
        accountVisibilities: context.entityNames.accountVisibilities,
        categoryNames: context.entityNames.categoryNames,
        tagNames: context.entityNames.tagNames,
        paymentMethodNames: context.entityNames.paymentMethodNames,
        partyNames: context.entityNames.partyNames,
        subscriptionNames: context.entityNames.subscriptionNames,
        contractNames: context.entityNames.contractNames,
        inboxEventLabels: context.entityNames.inboxEventLabels,
        portfolioNames: context.entityNames.portfolioNames,
        instrumentNames: context.entityNames.instrumentNames,
        assetNames: context.entityNames.assetNames,
        budgetNames: context.entityNames.budgetNames,
        goalNames: context.entityNames.goalNames,
        ruleNames: context.entityNames.ruleNames,
      })
    : null;
  const deterministicSummary = rawSummary
    ? {
        headline: rawSummary.headline,
        chips: [...rawSummary.chips],
        ...(rawSummary.chipItems !== undefined
          ? { chipItems: rawSummary.chipItems.map((c) => ({ ...c })) }
          : {}),
        ...(rawSummary.diffRows !== undefined
          ? { diffRows: rawSummary.diffRows.map((r) => ({ ...r })) }
          : {}),
        cautionLevel: rawSummary.cautionLevel,
      }
    : null;

  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    proposalKind: row.proposal_kind,
    status: row.status,
    title: row.title,
    rationale: row.rationale,
    affectedCount:
      row.proposal_kind === "propose_rule" ? context.affectedCount : null,
    ruleProposal,
    budgetProposal,
    goalProposal,
    createdByUserId: row.created_by_user_id,
    decidedByUserId: row.decided_by_user_id,
    decidedAt: row.decided_at ? toIsoInstant(row.decided_at) : null,
    expiresAt: toIsoInstant(row.expires_at),
    appliedResourceId: row.applied_resource_id,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
    sourceMode: row.source_mode,
    actionPayload: payload,
    approvedOverrides,
    appliedResourceKind: row.applied_resource_kind,
    appliedScopeId: row.applied_scope_id,
    appliedSummary,
    stagedDocumentId: row.staged_document_id,
    deterministicSummary,
    ...(meta
      ? {
          reviewPath: meta.reviewPath,
          allowVisibilityOverride: getRowEffectiveAllowVisibilityOverride(
            row,
            payload,
          ),
          destructiveHint:
            row.proposal_kind === "propose_workspace_modules"
              ? Array.isArray(effectivePayload.disableModules) &&
                effectivePayload.disableModules.length > 0
              : meta.destructiveHint,
          highImpact: meta.highImpact,
        }
      : {}),
  };
}

export async function serializeActionProposalRows(
  tx: Tx,
  rows: readonly ActionProposalDbRow[],
  options: { readonly locale?: string } = {},
): Promise<AiProposalDto[]> {
  if (rows.length === 0) return [];
  const meta = await getWorkspaceMeta(tx);
  const locale = resolveDefaultLocaleForWorkspace(meta.country, options.locale);
  const entityNames = await loadEntityNamesForProposals(tx, rows);
  const scopeRowsCache = new Map<string, readonly ScopedTransactionMatchRow[]>();
  const sharedScopeIdCache: { value?: Id | null } = {};

  const out: AiProposalDto[] = [];
  for (const row of rows) {
    const affectedCount = await computeProposalAffectedCount(
      tx,
      row,
      scopeRowsCache,
      sharedScopeIdCache,
    );
    out.push(
      mapActionProposalRowToDto(row, {
        affectedCount,
        baseCurrency: meta.baseCurrency,
        locale,
        entityNames,
      }),
    );
  }
  return out;
}

export async function serializeActionProposalRow(
  tx: Tx,
  row: ActionProposalDbRow,
  options: { readonly locale?: string } = {},
): Promise<AiProposalDto> {
  const list = await serializeActionProposalRows(tx, [row], options);
  return list[0]!;
}

// =============================================================================
// Scoped FK Validation Helpers
// =============================================================================

interface AccountLookupRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly currency: string;
  readonly archived_at: Date | string | null;
}

async function loadVisibleAccount(
  tx: Tx,
  accountId: Id,
  options: { readonly forShare?: boolean } = {},
): Promise<AccountLookupRow> {
  if (!isUuid(accountId)) {
    throw new ValidationError("Invalid accountId: expected UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }
  const lockClause = options.forShare ? "FOR SHARE" : "";
  const res = await tx.client.query<AccountLookupRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility, currency, archived_at
     FROM public.accounts
     WHERE id = $1::uuid
     LIMIT 1
     ${lockClause}`,
    [accountId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Account not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (row.archived_at !== null) {
    throw new ConflictError("Cannot use an archived account", {
      code: "ACCOUNT_ARCHIVED",
    });
  }
  return row;
}

async function assertCategoryInScope(
  tx: Tx,
  categoryId: Id,
  expectedScopeId: Id,
  options: { readonly requireKind?: "expense" | "income"; readonly notFoundCode?: string } = {},
): Promise<{ readonly id: string; readonly scope_id: string; readonly kind: string }> {
  if (!isUuid(categoryId)) {
    throw new ValidationError("Invalid categoryId: expected UUID", {
      code: options.notFoundCode ?? "INVALID_CATEGORY",
    });
  }
  const res = await tx.client.query<{
    id: string;
    scope_id: string;
    kind: string;
    archived_at: Date | string | null;
  }>(
    `SELECT id, scope_id, kind, archived_at
     FROM public.categories
     WHERE id = $1::uuid
     LIMIT 1`,
    [categoryId],
  );
  const cat = res.rows[0];
  if (!cat) {
    throw new ValidationError("Category not found in active scope", {
      code: options.notFoundCode ?? "INVALID_CATEGORY",
    });
  }
  if (cat.scope_id !== expectedScopeId) {
    throw new ValidationError(
      "Category does not belong to the target scope",
      { code: "SCOPE_MISMATCH" },
    );
  }
  if (cat.archived_at !== null) {
    throw new ValidationError("Archived categories cannot be used", {
      code: "CATEGORY_ARCHIVED",
    });
  }
  if (options.requireKind && cat.kind !== options.requireKind) {
    throw new ValidationError(
      `Category must have kind '${options.requireKind}'`,
      { code: options.notFoundCode ?? "AI_PROPOSAL_INVALID" },
    );
  }
  return cat;
}

async function assertTagsInScope(
  tx: Tx,
  tagIds: readonly Id[],
  expectedScopeId: Id,
): Promise<Id[]> {
  if (tagIds.length === 0) return [];
  const uniqueIds = [...new Set(tagIds)];
  for (const id of uniqueIds) {
    if (!isUuid(id)) {
      throw new ValidationError("Invalid tagId: expected UUID", {
        code: "INVALID_TAG",
      });
    }
  }
  const res = await tx.client.query<{ id: string; scope_id: string }>(
    `SELECT id, scope_id
     FROM public.tags
     WHERE id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  if (res.rows.length !== uniqueIds.length) {
    throw new ValidationError("One or more tags were not found in active scope", {
      code: "INVALID_TAG",
    });
  }
  for (const row of res.rows) {
    if (row.scope_id !== expectedScopeId) {
      throw new ValidationError(
        "One or more tags do not belong to the target scope",
        { code: "SCOPE_MISMATCH" },
      );
    }
  }
  return uniqueIds;
}

// =============================================================================
// Merged Transaction / Receipt Payload Validators (Shared by prepare & approve)
// =============================================================================

interface ResolvedTransactionPlan {
  readonly kind: "expense" | "income" | "transfer";
  readonly execScope: Scope;
  readonly account: AccountLookupRow;
  readonly counterAccount: AccountLookupRow | null;
  readonly amountMinor: bigint;
  readonly counterAmountMinor: bigint | null;
  readonly feeMinor: bigint | null;
  readonly currency: SupportedCurrency;
  readonly bookedOn: Day;
  readonly payee: string;
  readonly ledgerTitle: string;
  readonly categoryId: Id | null | undefined;
  readonly tagIds: readonly Id[];
}

async function validateMergedTransactionPayload(
  tx: Tx,
  ctx: Ctx,
  merged: Record<string, unknown>,
  effectiveTargetVisibility: Visibility,
  options: { readonly lockAccountsForShare?: boolean } = {},
): Promise<ResolvedTransactionPlan> {
  const kind = merged.kind;
  if (kind !== "expense" && kind !== "income" && kind !== "transfer") {
    throw new ValidationError("Invalid transaction proposal kind", {
      code: "AI_PROPOSAL_INVALID",
    });
  }
  const execScope = await resolveTargetScope(tx, ctx, effectiveTargetVisibility);

  const accountId =
    typeof merged.accountId === "string" ? merged.accountId : "";
  if (!isUuid(accountId)) {
    throw new ValidationError("accountId must be a valid UUID", {
      code: "INVALID_ACCOUNT_ID",
    });
  }

  let counterAccountId: Id | null = null;
  if (kind === "transfer") {
    if (
      typeof merged.counterAccountId !== "string" ||
      !isUuid(merged.counterAccountId)
    ) {
      throw new ValidationError(
        "counterAccountId is required for transfer proposals",
        { code: "INVALID_TRANSFER" },
      );
    }
    if (merged.counterAccountId === accountId) {
      throw new ValidationError(
        "Transfer source and destination accounts must differ",
        { code: "SAME_ACCOUNT_TRANSFER" },
      );
    }
    counterAccountId = merged.counterAccountId;
  }

  // Lock both accounts in deterministic UUID order to prevent opposing-transfer deadlocks
  let account: AccountLookupRow;
  let counterAccount: AccountLookupRow | null = null;
  if (counterAccountId !== null && options.lockAccountsForShare) {
    const orderedIds = [accountId, counterAccountId].sort();
    const res = await tx.client.query<AccountLookupRow>(
      `SELECT id, workspace_id, scope_id, owner_user_id, visibility, currency, archived_at
       FROM public.accounts
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR SHARE`,
      [orderedIds],
    );
    const byId = new Map(res.rows.map((r) => [r.id, r]));
    const foundAcc = byId.get(accountId);
    const foundCounter = byId.get(counterAccountId);
    if (!foundAcc || !foundCounter) {
      throw new NotFoundError("Account not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (foundAcc.archived_at !== null || foundCounter.archived_at !== null) {
      throw new ConflictError("Cannot post transaction on an archived account", {
        code: "ACCOUNT_ARCHIVED",
      });
    }
    account = foundAcc;
    counterAccount = foundCounter;
  } else {
    account = await loadVisibleAccount(tx, accountId, {
      forShare: options.lockAccountsForShare === true,
    });
    if (counterAccountId !== null) {
      counterAccount = await loadVisibleAccount(tx, counterAccountId, {
        forShare: options.lockAccountsForShare === true,
      });
    }
  }

  if (account.scope_id !== execScope.scope_id) {
    throw new ValidationError(
      "Account does not belong to the target proposal scope",
      { code: "SCOPE_MISMATCH" },
    );
  }
  if (
    counterAccount !== null &&
    (counterAccount.workspace_id !== account.workspace_id ||
      counterAccount.scope_id !== account.scope_id ||
      counterAccount.scope_id !== execScope.scope_id)
  ) {
    throw new ValidationError(
      "Transfer accounts must belong to the exact same scope",
      { code: "SCOPE_MISMATCH" },
    );
  }

  const accountCurrency = normalizeCurrency(account.currency);
  const requestedCurrency =
    typeof merged.currency === "string"
      ? normalizeCurrency(merged.currency)
      : accountCurrency;
  if (requestedCurrency !== accountCurrency) {
    throw new ValidationError(
      `Currency '${requestedCurrency}' does not match account currency '${accountCurrency}'`,
      { code: "CURRENCY_MISMATCH" },
    );
  }

  if (
    typeof merged.amountMinor !== "string" ||
    !/^[1-9]\d*$/.test(merged.amountMinor.trim())
  ) {
    throw new ValidationError("amountMinor must be a strictly positive integer", {
      code: "AI_PROPOSAL_INVALID",
    });
  }
  const amountMinor = assertPgBigInt(
    BigInt(merged.amountMinor.trim()),
    "amountMinor",
  );
  if (amountMinor <= 0n) {
    throw new ValidationError("amountMinor must be strictly positive", {
      code: "AI_PROPOSAL_INVALID",
    });
  }

  let counterAmountMinor: bigint | null = null;
  let feeMinor: bigint | null = null;
  if (kind === "transfer" && counterAccount !== null) {
    const counterCurrency = normalizeCurrency(counterAccount.currency);
    if (
      merged.counterAmountMinor !== undefined &&
      merged.counterAmountMinor !== null
    ) {
      if (
        typeof merged.counterAmountMinor !== "string" ||
        !/^[1-9]\d*$/.test(merged.counterAmountMinor.trim())
      ) {
        throw new ValidationError(
          "counterAmountMinor must be a strictly positive integer",
          { code: "AI_PROPOSAL_INVALID" },
        );
      }
      counterAmountMinor = assertPgBigInt(
        BigInt(merged.counterAmountMinor.trim()),
        "counterAmountMinor",
      );
      if (
        counterCurrency === accountCurrency &&
        counterAmountMinor > amountMinor
      ) {
        throw new ValidationError(
          "Destination counterAmountMinor cannot exceed source amountMinor for same-currency transfers",
          { code: "INVALID_TRANSFER_AMOUNT" },
        );
      }
    } else if (counterCurrency === accountCurrency) {
      counterAmountMinor = amountMinor;
    } else {
      throw new ValidationError(
        "counterAmountMinor is required for cross-currency transfers",
        { code: "COUNTER_AMOUNT_REQUIRED" },
      );
    }

    if (merged.feeMinor !== undefined && merged.feeMinor !== null) {
      if (
        typeof merged.feeMinor !== "string" ||
        !/^(?:0|[1-9]\d*)$/.test(merged.feeMinor.trim())
      ) {
        throw new ValidationError(
          "feeMinor must be a non-negative integer string",
          { code: "INVALID_FEE_MINOR" },
        );
      }
      feeMinor = assertPgBigInt(BigInt(merged.feeMinor.trim()), "feeMinor");
    }
  }

  if (typeof merged.bookedOn !== "string") {
    throw new ValidationError("bookedOn must be a valid YYYY-MM-DD date", {
      code: "AI_PROPOSAL_INVALID",
    });
  }
  const bookedOn = assertIsoDay(merged.bookedOn);

  const payee =
    typeof merged.payee === "string" ? merged.payee.trim() : "";
  const transactionTitle =
    typeof merged.transactionTitle === "string"
      ? merged.transactionTitle.trim()
      : "";
  const memo = typeof merged.memo === "string" ? merged.memo.trim() : "";
  const ledgerTitle = transactionTitle.length > 0 ? transactionTitle : memo;
  assertNoCardSecretsInText(payee, "payee");
  assertNoCardSecretsInText(ledgerTitle, "transactionTitle");

  // Validate categoryId & tagIds belong strictly to execScope (fail closed on stale private IDs!)
  let categoryId: Id | null | undefined = undefined;
  if (merged.categoryId !== undefined) {
    if (merged.categoryId === null) {
      categoryId = null;
    } else if (typeof merged.categoryId === "string") {
      await assertCategoryInScope(tx, merged.categoryId, execScope.scope_id);
      categoryId = merged.categoryId;
    } else {
      throw new ValidationError("Invalid categoryId", {
        code: "INVALID_CATEGORY",
      });
    }
  }

  let tagIds: Id[] = [];
  if (Array.isArray(merged.tagIds) && merged.tagIds.length > 0) {
    tagIds = await assertTagsInScope(
      tx,
      merged.tagIds as string[],
      execScope.scope_id,
    );
  }

  return {
    kind,
    execScope,
    account,
    counterAccount,
    amountMinor,
    counterAmountMinor,
    feeMinor,
    currency: accountCurrency,
    bookedOn,
    payee,
    ledgerTitle,
    categoryId: kind === "transfer" ? null : categoryId,
    tagIds,
  };
}

interface NormalizedReceiptLineItem {
  readonly label: string;
  readonly quantity?: string;
  readonly unitPriceMinor?: string | null;
  readonly totalMinor: string;
  readonly categoryId?: Id | null;
}

function resolveReceiptWarrantyUntil(
  merged: Record<string, unknown>,
  anchorDay: Day | null,
  fallbackToday: Day,
): Day | null | undefined {
  if (typeof merged.warrantyUntil === "string") {
    return assertIsoDay(merged.warrantyUntil);
  }
  if (typeof merged.warrantyMonths === "number") {
    if (merged.warrantyMonths === 0) {
      return null;
    }
    return addMonthsToIsoDay(anchorDay ?? fallbackToday, merged.warrantyMonths);
  }
  if (merged.warrantyUntil === null || merged.warrantyMonths === null) {
    return null;
  }
  return undefined;
}

// =============================================================================
// Wave 1 & Wave 2 Server Action Registry Definitions (19 Actions)
// =============================================================================

export interface ServerActionDefinition<
  K extends RegisteredProposalKind = RegisteredProposalKind,
> {
  readonly kind: K;
  validateAndNormalize(
    tx: Tx,
    ctx: Ctx,
    callerView: View,
    args: unknown,
    meta: {
      readonly workspaceMeta: WorkspaceMeta;
      readonly stagedDocumentId: Id | null;
      readonly sourceMode: TresoProposalSourceMode;
    },
  ): Promise<NormalizedProposalInput>;
  prepareOutsideTx?(
    runScoped: ScopedRunner,
    ctx: Ctx,
    row: ActionProposalDbRow,
    merged: Record<string, unknown>,
    effectiveTargetVisibility: Visibility,
    options: PrepareActionProposalApprovalOptions,
  ): Promise<PreparedApprovalContext>;
  executeInTx?(
    tx: Tx,
    ctx: Ctx,
    row: ActionProposalDbRow,
    merged: Record<string, unknown>,
    effectiveTitle: string,
    effectiveTargetVisibility: Visibility,
    prepared: PreparedApprovalContext,
    options: ApproveActionProposalOptions,
  ): Promise<ActionExecutionResult>;
}

const WAVE1_SERVER_REGISTRY: Readonly<
  Record<Wave1ProposalKind, ServerActionDefinition<Wave1ProposalKind>>
> = {
  propose_rule: {
    kind: "propose_rule",
    async validateAndNormalize(tx, ctx, callerView, rawParsed) {
      const args = rawParsed as ProposeRuleArgs;
      assertNoCardSecretsInText(args.title, "title");
      assertNoCardSecretsInText(args.rationale, "rationale");
      assertNoCardSecretsInText(args.pattern, "pattern");

      let inferredVis: Visibility = "shared";
      if (!args.scopeVisibility && callerView === "all" && isUuid(args.categoryId)) {
        const catHint = await tx.client.query<{ visibility: Visibility }>(
          `SELECT visibility FROM public.categories WHERE id = $1::uuid LIMIT 1`,
          [args.categoryId],
        );
        if (catHint.rows[0]) {
          inferredVis = catHint.rows[0].visibility;
        }
      }

      const { storageScope, targetScope, allowVisibilityOverride } =
        await resolveCreateStorageAndTargetScope(
          tx,
          ctx,
          callerView,
          WAVE1_ACTION_METADATA.propose_rule.allowVisibilityOverride,
          args.scopeVisibility,
          inferredVis,
        );

      await assertCategoryInScope(tx, args.categoryId, targetScope.scope_id, {
        notFoundCode: "AI_PROPOSAL_INVALID",
      });

      const trimmedPattern = args.pattern.trim();
      validateRuleFilters(
        buildProposedRuleFilters(trimmedPattern, args.matchField),
      );

      return {
        title: args.title.trim(),
        rationale: args.rationale.trim(),
        storageScope,
        stagedDocumentId: null,
        payloadJson: {
          pattern: trimmedPattern,
          matchField: args.matchField,
          categoryId: args.categoryId,
          priority: args.priority ?? 100,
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
      effectiveTitle,
      effectiveTargetVisibility,
    ) {
      const pattern =
        typeof merged.pattern === "string" ? merged.pattern.trim() : "";
      const rawMatchField = merged.matchField;
      const matchField: "payee" | "title" | "both" =
        rawMatchField === "payee" ||
        rawMatchField === "title" ||
        rawMatchField === "both"
          ? rawMatchField
          : "both";
      const categoryId =
        typeof merged.categoryId === "string" ? merged.categoryId : "";
      const priority = Number(merged.priority ?? 100);

      if (pattern.length === 0 || !isUuid(categoryId)) {
        throw new ValidationError("Stored rule proposal payload is invalid", {
          code: "AI_PROPOSAL_INVALID",
        });
      }
      assertNoCardSecretsInText(pattern, "pattern");

      const execScope = await resolveTargetScope(
        tx,
        ctx,
        effectiveTargetVisibility,
      );
      await assertCategoryInScope(tx, categoryId, execScope.scope_id, {
        notFoundCode: "AI_PROPOSAL_INVALID",
      });

      const filters = buildProposedRuleFilters(pattern, matchField);
      validateRuleFilters(filters);

      const createdRule = await createRuleCore(tx, execScope, {
        name: effectiveTitle.trim().slice(0, 120),
        priority,
        filters,
        categoryId,
        enabled: true,
      });

      return {
        appliedResourceId: createdRule.id,
        appliedResourceKind: "rule",
        appliedScopeId: execScope.scope_id,
        appliedSummary: {
          ruleId: createdRule.id,
          categoryId,
          pattern,
          matchField,
          visibility: execScope.visibility,
        },
      };
    },
  },

  propose_budget: {
    kind: "propose_budget",
    async validateAndNormalize(tx, ctx, callerView, rawParsed, { workspaceMeta }) {
      const args = rawParsed as ProposeBudgetArgs;
      assertNoCardSecretsInText(args.title, "title");
      assertNoCardSecretsInText(args.rationale, "rationale");

      const currency = normalizeCurrency(args.currency);
      if (currency !== workspaceMeta.baseCurrency) {
        throw new ValidationError(
          `Budget currency '${currency}' must match workspace base currency '${workspaceMeta.baseCurrency}'`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      const limitMinor = assertPgBigInt(BigInt(args.limitMinor), "limitMinor");
      if (limitMinor <= 0n) {
        throw new ValidationError("Budget limitMinor must be strictly positive", {
          code: "AI_PROPOSAL_INVALID",
        });
      }

      let inferredVis: Visibility = "shared";
      if (!args.scopeVisibility && callerView === "all" && isUuid(args.categoryId)) {
        const catHint = await tx.client.query<{ visibility: Visibility }>(
          `SELECT visibility FROM public.categories WHERE id = $1::uuid LIMIT 1`,
          [args.categoryId],
        );
        if (catHint.rows[0]) {
          inferredVis = catHint.rows[0].visibility;
        }
      }

      const { storageScope, targetScope, allowVisibilityOverride } =
        await resolveCreateStorageAndTargetScope(
          tx,
          ctx,
          callerView,
          WAVE1_ACTION_METADATA.propose_budget.allowVisibilityOverride,
          args.scopeVisibility,
          inferredVis,
        );

      await assertCategoryInScope(tx, args.categoryId, targetScope.scope_id, {
        requireKind: "expense",
        notFoundCode: "AI_PROPOSAL_INVALID",
      });

      return {
        title: args.title.trim(),
        rationale: args.rationale.trim(),
        storageScope,
        stagedDocumentId: null,
        payloadJson: {
          categoryId: args.categoryId,
          limitMinor: limitMinor.toString(10),
          currency,
          month: args.month ?? null,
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
      effectiveTitle,
      effectiveTargetVisibility,
    ) {
      const meta = await getWorkspaceMeta(tx);
      const categoryId =
        typeof merged.categoryId === "string" ? merged.categoryId : "";
      if (!isUuid(categoryId)) {
        throw new ValidationError("Stored budget proposal payload is invalid", {
          code: "AI_PROPOSAL_INVALID",
        });
      }
      const currency = normalizeCurrency(
        typeof merged.currency === "string"
          ? merged.currency
          : meta.baseCurrency,
      );
      if (currency !== meta.baseCurrency) {
        throw new ValidationError(
          `Budget currency '${currency}' must match workspace base currency '${meta.baseCurrency}'`,
          { code: "CURRENCY_MISMATCH" },
        );
      }
      const limitMinor = assertPgBigInt(
        BigInt(String(merged.limitMinor ?? "0")),
        "limitMinor",
      );
      if (limitMinor <= 0n) {
        throw new ValidationError("Budget limitMinor must be strictly positive", {
          code: "AI_PROPOSAL_INVALID",
        });
      }

      const execScope = await resolveTargetScope(
        tx,
        ctx,
        effectiveTargetVisibility,
      );
      await assertCategoryInScope(tx, categoryId, execScope.scope_id, {
        requireKind: "expense",
        notFoundCode: "AI_PROPOSAL_INVALID",
      });

      const today = getTodayInTimeZone(meta.timezone);
      const month =
        typeof merged.month === "string" ? merged.month : null;
      const startsOn: Day = month
        ? assertIsoDay(`${month}-01`)
        : `${today.slice(0, 7)}-01`;

      const createdBudget = await createBudgetCore(tx, execScope, {
        name: effectiveTitle.trim().slice(0, 120),
        periodKind: "monthly",
        limitMinor,
        startsOn,
        categoryIds: [categoryId],
      });

      return {
        appliedResourceId: createdBudget.id,
        appliedResourceKind: "budget",
        appliedScopeId: execScope.scope_id,
        appliedSummary: {
          budgetId: createdBudget.id,
          categoryId,
          limitMinor: limitMinor.toString(10),
          currency,
          startsOn,
          visibility: execScope.visibility,
        },
      };
    },
  },

  propose_goal: {
    kind: "propose_goal",
    async validateAndNormalize(tx, ctx, callerView, rawParsed) {
      const args = rawParsed as ProposeGoalArgs;
      assertNoCardSecretsInText(args.title, "title");
      assertNoCardSecretsInText(args.rationale, "rationale");
      assertNoCardSecretsInText(args.name, "name");
      assertNoCardSecretsInText(args.notes, "notes");

      const currency = normalizeCurrency(args.currency);
      const targetMinor = assertPgBigInt(
        BigInt(args.targetMinor),
        "targetMinor",
      );
      if (targetMinor <= 0n) {
        throw new ValidationError("Goal targetMinor must be strictly positive", {
          code: "AI_PROPOSAL_INVALID",
        });
      }

      const { storageScope, targetScope, allowVisibilityOverride } =
        await resolveCreateStorageAndTargetScope(
          tx,
          ctx,
          callerView,
          WAVE1_ACTION_METADATA.propose_goal.allowVisibilityOverride,
          args.scopeVisibility,
          "shared",
        );

      return {
        title: args.title.trim(),
        rationale: args.rationale.trim(),
        storageScope,
        stagedDocumentId: null,
        payloadJson: {
          name: args.name.trim(),
          targetMinor: targetMinor.toString(10),
          currency,
          targetOn: args.targetOn ? assertIsoDay(args.targetOn) : null,
          scopeVisibility: targetScope.visibility,
          targetVisibility: targetScope.visibility,
          allowVisibilityOverride,
          notes:
            args.notes !== undefined &&
            args.notes !== null &&
            args.notes.trim().length > 0
              ? args.notes.trim()
              : null,
        },
      };
    },
    async prepareOutsideTx(runScoped, _ctx, _row, merged, _vis, options) {
      const pre = await runScoped(async (rtx) => {
        const meta = await getWorkspaceMeta(rtx);
        const rawCcy =
          typeof merged.currency === "string"
            ? normalizeCurrency(merged.currency)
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
            runScoped((rtx) => rtx.client.query(sql, queryParams as unknown[])),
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
      ctx,
      _row,
      merged,
      _effectiveTitle,
      effectiveTargetVisibility,
      prepared,
      options,
    ) {
      const name = typeof merged.name === "string" ? merged.name.trim() : "";
      if (name.length === 0) {
        throw new ValidationError("Stored goal proposal payload is invalid", {
          code: "AI_PROPOSAL_INVALID",
        });
      }
      const notes =
        typeof merged.notes === "string" && merged.notes.trim().length > 0
          ? merged.notes.trim()
          : null;
      assertNoCardSecretsInText(name, "name");
      assertNoCardSecretsInText(notes, "notes");

      const currency = normalizeCurrency(String(merged.currency ?? "PLN"));
      const targetMinor = assertPgBigInt(
        BigInt(String(merged.targetMinor ?? "0")),
        "targetMinor",
      );
      if (targetMinor <= 0n) {
        throw new ValidationError("Goal targetMinor must be strictly positive", {
          code: "AI_PROPOSAL_INVALID",
        });
      }
      const targetOn =
        typeof merged.targetOn === "string"
          ? assertIsoDay(merged.targetOn)
          : null;

      const execScope = await resolveTargetScope(
        tx,
        ctx,
        effectiveTargetVisibility,
      );
      const quotesToPass = prepared.quotes.size > 0 ? prepared.quotes : options.quotes;

      const createdGoal = await createGoal(
        tx,
        ctx,
        {
          name,
          targetMinor: targetMinor.toString(10),
          currency,
          targetOn,
          fundingMode: "envelope",
          visibility: execScope.visibility,
          notes,
        },
        {
          ...(quotesToPass ? { quotes: quotesToPass } : {}),
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          ...(options.auditIp !== undefined ? { auditIp: options.auditIp } : {}),
          ...(options.auditUserAgent !== undefined
            ? { auditUserAgent: options.auditUserAgent }
            : {}),
        },
      );

      return {
        appliedResourceId: createdGoal.id,
        appliedResourceKind: "goal",
        appliedScopeId: execScope.scope_id,
        appliedSummary: {
          goalId: createdGoal.id,
          name: createdGoal.name,
          targetMinor: createdGoal.targetMinor,
          currency: createdGoal.currency,
          visibility: execScope.visibility,
        },
      };
    },
  },

  propose_transaction: {
    kind: "propose_transaction",
    async validateAndNormalize(tx, ctx, callerView, rawParsed) {
      const args = rawParsed as ProposeTransactionArgs;
      assertNoCardSecretsInText(args.title, "title");
      assertNoCardSecretsInText(args.rationale, "rationale");
      assertNoCardSecretsInText(args.payee ?? null, "payee");
      assertNoCardSecretsInText(args.transactionTitle ?? null, "transactionTitle");
      assertNoCardSecretsInText(args.memo ?? null, "memo");

      const account = await loadVisibleAccount(tx, args.accountId);

      const { storageScope, targetScope, allowVisibilityOverride } =
        await resolveCreateStorageAndTargetScope(
          tx,
          ctx,
          callerView,
          WAVE1_ACTION_METADATA.propose_transaction.allowVisibilityOverride,
          args.scopeVisibility,
          account.visibility,
        );

      const plan = await validateMergedTransactionPayload(
        tx,
        ctx,
        {
          kind: args.kind,
          accountId: args.accountId,
          counterAccountId: args.counterAccountId ?? null,
          amountMinor: args.amountMinor,
          currency: args.currency,
          counterAmountMinor: args.counterAmountMinor ?? null,
          feeMinor: args.feeMinor ?? null,
          bookedOn: args.bookedOn,
          payee: args.payee ?? null,
          transactionTitle: args.transactionTitle ?? null,
          memo: args.memo ?? null,
          ...(args.categoryId !== undefined ? { categoryId: args.categoryId } : {}),
          ...(args.tagIds !== undefined ? { tagIds: args.tagIds } : {}),
        },
        targetScope.visibility,
      );

      return {
        title: args.title.trim(),
        rationale: args.rationale.trim(),
        storageScope,
        stagedDocumentId: null,
        payloadJson: {
          kind: plan.kind,
          accountId: plan.account.id,
          counterAccountId: plan.counterAccount?.id ?? null,
          amountMinor: plan.amountMinor.toString(10),
          currency: plan.currency,
          counterAmountMinor:
            args.counterAmountMinor !== undefined &&
            args.counterAmountMinor !== null &&
            plan.counterAmountMinor !== null
              ? plan.counterAmountMinor.toString(10)
              : null,
          feeMinor:
            plan.feeMinor !== null ? plan.feeMinor.toString(10) : null,
          bookedOn: plan.bookedOn,
          payee: plan.payee.length > 0 ? plan.payee : null,
          transactionTitle:
            typeof args.transactionTitle === "string" &&
            args.transactionTitle.trim().length > 0
              ? args.transactionTitle.trim()
              : null,
          memo:
            typeof args.memo === "string" && args.memo.trim().length > 0
              ? args.memo.trim()
              : null,
          ...(plan.categoryId !== undefined ? { categoryId: plan.categoryId } : {}),
          ...(plan.tagIds.length > 0 ? { tagIds: [...plan.tagIds] } : {}),
          scopeVisibility: targetScope.visibility,
          targetVisibility: targetScope.visibility,
          allowVisibilityOverride,
        },
      };
    },
    async prepareOutsideTx(
      runScoped,
      ctx,
      _row,
      merged,
      effectiveTargetVisibility,
      options,
    ) {
      const pre = await runScoped(async (rtx) => {
        const meta = await getWorkspaceMeta(rtx);
        const plan = await validateMergedTransactionPayload(
          rtx,
          ctx,
          merged,
          effectiveTargetVisibility,
        );
        return {
          bookedOn: plan.bookedOn,
          baseCurrency: meta.baseCurrency,
          country: meta.country,
          primaryCurrency: plan.currency,
          counterCurrency: plan.counterAccount
            ? normalizeCurrency(plan.counterAccount.currency)
            : null,
        };
      });

      const primaryTxFx = await resolveFxOutsideTx(
        runScoped,
        {
          bookedOn: pre.bookedOn,
          fromCurrency: pre.primaryCurrency,
          toCurrency: pre.baseCurrency,
          country: pre.country,
        },
        options.fxOptions,
      );

      let counterTxFx: PreparedFxQuote | undefined;
      if (pre.counterCurrency !== null) {
        counterTxFx =
          pre.counterCurrency === pre.primaryCurrency
            ? primaryTxFx
            : await resolveFxOutsideTx(
                runScoped,
                {
                  bookedOn: pre.bookedOn,
                  fromCurrency: pre.counterCurrency,
                  toCurrency: pre.baseCurrency,
                  country: pre.country,
                },
                options.fxOptions,
              );
      }

      return {
        quotes: new Map(),
        primaryTxFx,
        ...(counterTxFx ? { counterTxFx } : {}),
      };
    },
    async executeInTx(
      tx,
      ctx,
      _row,
      merged,
      _effectiveTitle,
      effectiveTargetVisibility,
      prepared,
    ) {
      const plan = await validateMergedTransactionPayload(
        tx,
        ctx,
        merged,
        effectiveTargetVisibility,
        { lockAccountsForShare: true },
      );

      if (plan.kind === "transfer") {
        const counterAccount = plan.counterAccount!;
        const destAmountMinor = plan.counterAmountMinor!;

        const outTx = await createTransaction(
          tx,
          ctx,
          {
            accountId: plan.account.id,
            bookedOn: plan.bookedOn,
            amountMinor: (-plan.amountMinor).toString(10),
            payee: plan.payee,
            title: plan.ledgerTitle,
            categoryId: null,
            source: "manual",
          },
          prepared.primaryTxFx,
        );

        const inTx = await createTransaction(
          tx,
          ctx,
          {
            accountId: counterAccount.id,
            bookedOn: plan.bookedOn,
            amountMinor: destAmountMinor.toString(10),
            payee: plan.payee,
            title: plan.ledgerTitle,
            categoryId: null,
            source: "manual",
          },
          prepared.counterTxFx,
        );

        if (plan.tagIds.length > 0) {
          await setTransactionTagsApi(tx, outTx.id, { tagIds: [...plan.tagIds] });
          await setTransactionTagsApi(tx, inTx.id, { tagIds: [...plan.tagIds] });
        }

        const transferPair = await pairDetailed(tx, outTx.id, inTx.id, {
          ...(plan.feeMinor !== null ? { feeMinor: plan.feeMinor } : {}),
        });

        return {
          appliedResourceId: transferPair.id,
          appliedResourceKind: "transfer",
          appliedScopeId: plan.execScope.scope_id,
          appliedSummary: {
            transferPairId: transferPair.id,
            outTransactionId: outTx.id,
            inTransactionId: inTx.id,
            accountId: outTx.accountId,
            counterAccountId: inTx.accountId,
            amountMinor: plan.amountMinor.toString(10),
            currency: outTx.currency,
            counterAmountMinor: destAmountMinor.toString(10),
            counterCurrency: inTx.currency,
            feeMinor:
              transferPair.feeMinor !== null
                ? transferPair.feeMinor.toString(10)
                : null,
            bookedOn: plan.bookedOn,
            visibility: plan.execScope.visibility,
          },
        };
      }

      const signedMinor =
        plan.kind === "income" ? plan.amountMinor : -plan.amountMinor;
      const createdTx = await createTransaction(
        tx,
        ctx,
        {
          accountId: plan.account.id,
          bookedOn: plan.bookedOn,
          amountMinor: signedMinor.toString(10),
          payee: plan.payee,
          title: plan.ledgerTitle,
          ...(plan.categoryId !== undefined ? { categoryId: plan.categoryId } : {}),
          source: "manual",
        },
        prepared.primaryTxFx,
      );

      if (plan.tagIds.length > 0) {
        await setTransactionTagsApi(tx, createdTx.id, {
          tagIds: [...plan.tagIds],
        });
      }

      return {
        appliedResourceId: createdTx.id,
        appliedResourceKind: "transaction",
        appliedScopeId: plan.execScope.scope_id,
        appliedSummary: {
          transactionId: createdTx.id,
          accountId: createdTx.accountId,
          kind: plan.kind,
          amountMinor: createdTx.amountMinor,
          currency: createdTx.currency,
          bookedOn: createdTx.bookedOn,
          visibility: plan.execScope.visibility,
        },
      };
    },
  },

  propose_transaction_update: {
    kind: "propose_transaction_update",
    async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
      const args = rawParsed as ProposeTransactionUpdateArgs;
      assertNoCardSecretsInText(args.title, "title");
      assertNoCardSecretsInText(args.rationale, "rationale");
      assertNoCardSecretsInText(args.payee ?? null, "payee");
      assertNoCardSecretsInText(args.transactionTitle ?? null, "transactionTitle");

      const existing = await loadTransactionDtoById(tx, args.transactionId);
      if (existing.status === "voided") {
        throw new ConflictError("Cannot propose update for a voided transaction", {
          code: "TRANSACTION_VOIDED",
        });
      }
      if (existing.postingKind === "balance_adjustment") {
        throw new ValidationError(
          "Balance adjustment transactions cannot be modified",
          { code: "BALANCE_ADJUSTMENT_IMMUTABLE" },
        );
      }
      if (callerView === "mine" && existing.visibility !== "private") {
        throw new ValidationError(
          "Transaction does not belong to the active private view",
          { code: "SCOPE_MISMATCH" },
        );
      }
      if (callerView === "ours" && existing.visibility !== "shared") {
        throw new ValidationError(
          "Transaction does not belong to the active shared view",
          { code: "SCOPE_MISMATCH" },
        );
      }
      if (
        args.expectedRevision !== undefined &&
        BigInt(args.expectedRevision) !== BigInt(existing.revision)
      ) {
        throw new ConflictError("Transaction was modified concurrently", {
          code: "REVISION_CONFLICT",
          details: {
            expectedRevision: args.expectedRevision,
            currentRevision: existing.revision,
          },
        });
      }

      if (args.categoryId !== undefined && args.categoryId !== null) {
        await assertCategoryInScope(tx, args.categoryId, existing.scopeId);
      }
      let normalizedTagIds: Id[] | undefined;
      if (args.tagIds !== undefined) {
        normalizedTagIds = await assertTagsInScope(
          tx,
          args.tagIds,
          existing.scopeId,
        );
      }

      const storageScope: Scope = {
        workspace_id: existing.workspaceId,
        scope_id: existing.scopeId,
        owner_user_id: existing.ownerUserId,
        visibility: existing.visibility,
      };

      const before = {
        payee: existing.payee,
        transactionTitle: existing.title,
        categoryId: existing.categoryId,
        bookedOn: existing.bookedOn,
        tagIds: existing.tags.map((t) => t.id).sort(),
        amountMinor: existing.amountMinor,
        currency: existing.currency,
        accountId: existing.accountId,
      };

      return {
        title: args.title.trim(),
        rationale: args.rationale.trim(),
        storageScope,
        stagedDocumentId: null,
        payloadJson: {
          transactionId: existing.id,
          expectedRevision: existing.revision,
          before,
          ...(args.payee !== undefined ? { payee: args.payee } : {}),
          ...(args.transactionTitle !== undefined
            ? { transactionTitle: args.transactionTitle }
            : {}),
          ...(args.categoryId !== undefined ? { categoryId: args.categoryId } : {}),
          ...(args.bookedOn !== undefined
            ? { bookedOn: assertIsoDay(args.bookedOn) }
            : {}),
          ...(normalizedTagIds !== undefined ? { tagIds: normalizedTagIds } : {}),
          scopeVisibility: existing.visibility,
          targetVisibility: existing.visibility,
          allowVisibilityOverride: false,
        },
      };
    },
    async prepareOutsideTx(runScoped, _ctx, _row, merged, _vis, options) {
      const transactionId =
        typeof merged.transactionId === "string" ? merged.transactionId : "";
      const expectedRevision =
        typeof merged.expectedRevision === "string"
          ? merged.expectedRevision
          : "";
      if (!isUuid(transactionId) || !/^[1-9]\d*$/.test(expectedRevision)) {
        throw new ValidationError(
          "Stored transaction update proposal payload is invalid",
          { code: "AI_PROPOSAL_INVALID" },
        );
      }
      const hasScalarPatch =
        merged.payee !== undefined ||
        merged.transactionTitle !== undefined ||
        merged.categoryId !== undefined ||
        merged.bookedOn !== undefined;
      if (!hasScalarPatch) {
        return { quotes: new Map(), updateTxFx: null };
      }
      const updateTxFx = await prepareUpdateTransactionFx(
        runScoped,
        transactionId,
        {
          revision: expectedRevision,
          ...(typeof merged.bookedOn === "string"
            ? { bookedOn: assertIsoDay(merged.bookedOn) }
            : {}),
          ...(merged.payee !== undefined
            ? { payee: typeof merged.payee === "string" ? merged.payee : "" }
            : {}),
          ...(merged.transactionTitle !== undefined
            ? {
                title:
                  typeof merged.transactionTitle === "string"
                    ? merged.transactionTitle
                    : "",
              }
            : {}),
          ...(merged.categoryId !== undefined
            ? {
                categoryId:
                  typeof merged.categoryId === "string" ? merged.categoryId : null,
              }
            : {}),
        },
        options.fxOptions,
      );
      return { quotes: new Map(), updateTxFx };
    },
    async executeInTx(tx, _ctx, row, merged, _effectiveTitle, _vis, prepared) {
      const transactionId =
        typeof merged.transactionId === "string" ? merged.transactionId : "";
      const expectedRevision =
        typeof merged.expectedRevision === "string"
          ? merged.expectedRevision
          : "";
      if (!isUuid(transactionId) || !/^[1-9]\d*$/.test(expectedRevision)) {
        throw new ValidationError(
          "Stored transaction update proposal payload is invalid",
          { code: "AI_PROPOSAL_INVALID" },
        );
      }

      const hasScalarPatch =
        merged.payee !== undefined ||
        merged.transactionTitle !== undefined ||
        merged.categoryId !== undefined ||
        merged.bookedOn !== undefined;
      const hasTagsPatch = merged.tagIds !== undefined;
      if (!hasScalarPatch && !hasTagsPatch) {
        throw new ValidationError(
          "At least one transaction field to update must be supplied",
          { code: "AI_PROPOSAL_INVALID" },
        );
      }

      if (merged.categoryId !== undefined && merged.categoryId !== null) {
        if (typeof merged.categoryId !== "string") {
          throw new ValidationError("Invalid categoryId", {
            code: "INVALID_CATEGORY",
          });
        }
        await assertCategoryInScope(tx, merged.categoryId, row.scope_id);
      }

      let normalizedTagIds: Id[] | undefined;
      if (hasTagsPatch) {
        if (!Array.isArray(merged.tagIds)) {
          throw new ValidationError("tagIds must be an array of UUIDs", {
            code: "INVALID_TAG",
          });
        }
        // Canonical lock order matching setTransactionTagsCore (packages/core/src/rules.ts):
        // ai_proposals (FOR UPDATE) -> advisory("tags") -> public.transactions (FOR UPDATE)
        await tx.client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(
             pg_catalog.hashtextextended('tresorium:' || $1::text || ':' || $2::text || ':' || $3::text, 0)
           )`,
          ["tags", row.workspace_id.toLowerCase(), row.scope_id.toLowerCase()],
        );
        normalizedTagIds = await assertTagsInScope(
          tx,
          merged.tagIds as string[],
          row.scope_id,
        );
      }

      let updatedTx;
      if (hasScalarPatch) {
        updatedTx = await updateTransaction(
          tx,
          transactionId,
          {
            revision: expectedRevision,
            ...(merged.payee !== undefined
              ? { payee: typeof merged.payee === "string" ? merged.payee : "" }
              : {}),
            ...(merged.transactionTitle !== undefined
              ? {
                  title:
                    typeof merged.transactionTitle === "string"
                      ? merged.transactionTitle
                      : "",
                }
              : {}),
            ...(merged.categoryId !== undefined
              ? {
                  categoryId:
                    typeof merged.categoryId === "string"
                      ? merged.categoryId
                      : null,
                }
              : {}),
            ...(typeof merged.bookedOn === "string"
              ? { bookedOn: assertIsoDay(merged.bookedOn) }
              : {}),
          },
          prepared.updateTxFx,
        );
      } else {
        // Tag-only update: still enforce strict optimistic concurrency via FOR UPDATE + expectedRevision!
        const lockRes = await tx.client.query<{
          id: string;
          status: "posted" | "voided";
          posting_kind: string;
          revision: string;
        }>(
          `SELECT id, status, posting_kind, revision::text AS revision
           FROM public.transactions
           WHERE id = $1::uuid
           FOR UPDATE`,
          [transactionId],
        );
        const current = lockRes.rows[0];
        if (!current) {
          throw new NotFoundError("Transaction not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        if (current.posting_kind === "balance_adjustment") {
          throw new ValidationError(
            "Balance adjustment transactions cannot be modified",
            { code: "BALANCE_ADJUSTMENT_IMMUTABLE" },
          );
        }
        if (current.status === "voided") {
          throw new ConflictError("Cannot modify a voided transaction", {
            code: "TRANSACTION_VOIDED",
          });
        }
        if (BigInt(current.revision) !== BigInt(expectedRevision)) {
          throw new ConflictError("Transaction was modified concurrently", {
            code: "REVISION_CONFLICT",
            details: {
              expectedRevision,
              currentRevision: current.revision,
            },
          });
        }
        updatedTx = await loadTransactionDtoById(tx, transactionId);
      }

      if (normalizedTagIds !== undefined) {
        updatedTx = await setTransactionTagsApi(tx, transactionId, {
          tagIds: normalizedTagIds,
        });
      }

      return {
        appliedResourceId: updatedTx.id,
        appliedResourceKind: "transaction",
        appliedScopeId: row.scope_id,
        appliedSummary: {
          transactionId: updatedTx.id,
          revision: updatedTx.revision,
          payee: updatedTx.payee,
          title: updatedTx.title,
          categoryId: updatedTx.categoryId,
          bookedOn: updatedTx.bookedOn,
          tagCount: updatedTx.tags.length,
        },
      };
    },
  },

  propose_receipt_commit: {
    kind: "propose_receipt_commit",
    async validateAndNormalize(tx, _ctx, callerView, rawParsed, { stagedDocumentId }) {
      const args = rawParsed as ProposeReceiptCommitArgs;
      assertNoCardSecretsInText(args.title, "title");
      assertNoCardSecretsInText(args.rationale, "rationale");
      assertNoCardSecretsInText(args.vendor ?? null, "vendor");

      const docId = args.stagedDocumentId;
      if (stagedDocumentId && stagedDocumentId !== docId) {
        throw new ValidationError(
          "stagedDocumentId parameter must match args.stagedDocumentId",
          { code: "AI_PROPOSAL_INVALID" },
        );
      }

      const doc = await loadReadyDocumentRow(tx, docId);
      if (!doc) {
        throw new NotFoundError("Document not found in active scope", {
          code: "NOT_FOUND",
        });
      }
      if (doc.source_settlement_id !== null) {
        throw new ConflictError(
          "Settlement-managed shared document copy cannot be committed via proposal",
          { code: "SETTLEMENT_MANAGED_DOCUMENT" },
        );
      }
      if (callerView === "mine" && doc.visibility !== "private") {
        throw new ValidationError(
          "Document does not belong to the active private view",
          { code: "SCOPE_MISMATCH" },
        );
      }
      if (callerView === "ours" && doc.visibility !== "shared") {
        throw new ValidationError(
          "Document does not belong to the active shared view",
          { code: "SCOPE_MISMATCH" },
        );
      }

      if (args.accountId) {
        const acc = await loadVisibleAccount(tx, args.accountId);
        if (acc.scope_id !== doc.scope_id) {
          throw new ValidationError(
            "Target account must belong to the exact same scope as the document",
            { code: "SCOPE_MISMATCH" },
          );
        }
      }
      if (args.categoryId) {
        await assertCategoryInScope(tx, args.categoryId, doc.scope_id);
      }
      if (args.linkTransactionId) {
        const linkedTx = await loadTransactionDtoById(tx, args.linkTransactionId);
        if (linkedTx.scopeId !== doc.scope_id) {
          throw new ValidationError(
            "Linked transaction must belong to the exact same scope as the document",
            { code: "SCOPE_MISMATCH" },
          );
        }
      }
      if (args.items) {
        for (const item of args.items) {
          if (item.categoryId) {
            await assertCategoryInScope(tx, item.categoryId, doc.scope_id);
          }
        }
      }

      const storageScope: Scope = {
        workspace_id: doc.workspace_id,
        scope_id: doc.scope_id,
        owner_user_id: doc.owner_user_id,
        visibility: doc.visibility,
      };

      // Only bind ai_proposals.staged_document_id FK when the document is actually staged;
      // pre-existing committed archive docs stay completely immune to staged cleanup.
      const columnStagedDocumentId =
        doc.staging_state === "staged" ? doc.id : null;

      return {
        title: args.title.trim(),
        rationale: args.rationale.trim(),
        storageScope,
        stagedDocumentId: columnStagedDocumentId,
        payloadJson: {
          stagedDocumentId: doc.id,
          commitMode: args.commitMode,
          vendor: args.vendor ?? doc.vendor_name ?? null,
          totalMinor: args.totalMinor ?? doc.total_minor ?? null,
          currency: args.currency
            ? normalizeCurrency(args.currency)
            : doc.currency
              ? normalizeCurrency(doc.currency)
              : null,
          bookedOn: args.bookedOn
            ? assertIsoDay(args.bookedOn)
            : doc.captured_on
              ? assertIsoDay(String(doc.captured_on).slice(0, 10))
              : null,
          accountId: args.accountId ?? null,
          categoryId: args.categoryId ?? null,
          linkTransactionId: args.linkTransactionId ?? null,
          docType: args.docType ?? doc.doc_type,
          ...(args.vatMinor !== undefined ? { vatMinor: args.vatMinor } : {}),
          ...(args.warrantyMonths !== undefined
            ? { warrantyMonths: args.warrantyMonths }
            : {}),
          ...(args.warrantyUntil !== undefined
            ? { warrantyUntil: args.warrantyUntil }
            : {}),
          ...(args.ocrUsed !== undefined ? { ocrUsed: args.ocrUsed } : {}),
          ...(args.ocrWarningCode !== undefined
            ? { ocrWarningCode: args.ocrWarningCode }
            : {}),
          ...(args.items !== undefined ? { items: args.items } : {}),
          scopeVisibility: doc.visibility,
          targetVisibility: doc.visibility,
          allowVisibilityOverride: false,
        },
      };
    },
    async prepareOutsideTx(runScoped, _ctx, row, merged, _vis, options) {
      const commitMode = merged.commitMode;
      if (commitMode !== "create_transaction") {
        return { quotes: new Map() };
      }

      const docId =
        row.staged_document_id ??
        (typeof merged.stagedDocumentId === "string"
          ? merged.stagedDocumentId
          : "");
      if (!isUuid(docId)) {
        throw new ValidationError("Receipt proposal is missing stagedDocumentId", {
          code: "AI_PROPOSAL_INVALID",
        });
      }

      const accountId =
        typeof merged.accountId === "string" ? merged.accountId : "";
      if (!isUuid(accountId)) {
        throw new ValidationError(
          "accountId is required for create_transaction receipt commit",
          { code: "ACCOUNT_REQUIRED" },
        );
      }

      const pre = await runScoped(async (rtx) => {
        const doc = await loadReadyDocumentRow(rtx, docId);
        if (!doc) {
          throw new NotFoundError("Document not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        const acc = await loadVisibleAccount(rtx, accountId);
        if (acc.scope_id !== doc.scope_id) {
          throw new ValidationError(
            "Target account must belong to the exact same scope as the document",
            { code: "SCOPE_MISMATCH" },
          );
        }
        const accCurrency = normalizeCurrency(acc.currency);
        const mergedCurrency =
          typeof merged.currency === "string"
            ? normalizeCurrency(merged.currency)
            : null;
        if (mergedCurrency !== null && mergedCurrency !== accCurrency) {
          throw new ValidationError(
            `Account currency (${accCurrency}) does not match receipt currency (${mergedCurrency})`,
            { code: "CURRENCY_MISMATCH" },
          );
        }
        const effectiveBookedOnRaw =
          typeof merged.bookedOn === "string"
            ? merged.bookedOn
            : merged.bookedOn === null
              ? null
              : doc.captured_on
                ? String(doc.captured_on).slice(0, 10)
                : null;
        if (!effectiveBookedOnRaw) {
          throw new ValidationError(
            "bookedOn is required when the receipt has no date",
            { code: "BOOKED_ON_REQUIRED" },
          );
        }
        const effectiveBookedOn = assertIsoDay(effectiveBookedOnRaw);
        const docCurrencyDiffersFromOverride =
          doc.currency !== null &&
          normalizeCurrency(doc.currency) !== accCurrency &&
          (mergedCurrency === accCurrency || merged.currency === null);

        return {
          docId: doc.id,
          accountId: acc.id,
          bookedOn: effectiveBookedOn,
          docCurrencyDiffersFromOverride,
        };
      });

      const documentTxFx = pre.docCurrencyDiffersFromOverride
        ? await prepareCreateTransactionFx(
            runScoped,
            {
              accountId: pre.accountId,
              bookedOn: pre.bookedOn,
              amountMinor: "-1",
              payee: "",
              title: "",
            },
            options.fxOptions,
          )
        : await prepareCreateDocumentTransactionFx(
            runScoped,
            pre.docId,
            {
              accountId: pre.accountId,
              bookedOn: pre.bookedOn,
            },
            options.fxOptions,
          );

      return { quotes: new Map(), documentTxFx };
    },
    async executeInTx(tx, ctx, row, merged, _effectiveTitle, _vis, prepared) {
      const commitMode = merged.commitMode;
      if (
        commitMode !== "create_transaction" &&
        commitMode !== "link_existing" &&
        commitMode !== "archive_only"
      ) {
        throw new ValidationError("Invalid receipt commitMode", {
          code: "AI_PROPOSAL_INVALID",
        });
      }

      const docId =
        row.staged_document_id ??
        (typeof merged.stagedDocumentId === "string"
          ? merged.stagedDocumentId
          : "");
      if (!isUuid(docId)) {
        throw new ValidationError("Receipt proposal is missing stagedDocumentId", {
          code: "AI_PROPOSAL_INVALID",
        });
      }

      // Canonical lock order #2: ai_proposals (already locked) -> documents (FOR UPDATE)
      const docLockRes = await tx.client.query<{
        id: string;
        workspace_id: string;
        scope_id: string;
        owner_user_id: string;
        visibility: Visibility;
        original_filename: string | null;
        captured_on: string | null;
        currency: string | null;
        total_minor: string | null;
        vendor_name: string | null;
        source_settlement_id: string | null;
        staging_state: "staged" | "committed";
      }>(
        `SELECT
           id, workspace_id, scope_id, owner_user_id, visibility,
           original_filename,
           to_char(captured_on, 'YYYY-MM-DD') AS captured_on,
           currency,
           total_minor::text AS total_minor,
           vendor_name,
           source_settlement_id,
           staging_state
         FROM public.documents
         WHERE id = $1::uuid
           AND status = 'ready'
           AND deleted_at IS NULL
         FOR UPDATE`,
        [docId],
      );
      const doc = docLockRes.rows[0];
      if (!doc) {
        throw new NotFoundError("Document not found in active scope", {
          code: "NOT_FOUND",
        });
      }
      if (doc.source_settlement_id !== null) {
        throw new ConflictError(
          "Settlement-managed shared document copy cannot be committed directly",
          { code: "SETTLEMENT_MANAGED_DOCUMENT" },
        );
      }

      const meta = await getWorkspaceMeta(tx);
      const today = getTodayInTimeZone(meta.timezone);

      const effectiveVendor =
        typeof merged.vendor === "string"
          ? merged.vendor.trim() || null
          : merged.vendor === null
            ? null
            : doc.vendor_name;
      const effectiveBookedOn =
        typeof merged.bookedOn === "string"
          ? assertIsoDay(merged.bookedOn)
          : merged.bookedOn === null
            ? null
            : doc.captured_on
              ? assertIsoDay(doc.captured_on)
              : null;
      const effectiveTotalMinorStr =
        typeof merged.totalMinor === "string"
          ? assertPgBigInt(BigInt(merged.totalMinor), "totalMinor").toString(10)
          : merged.totalMinor === null
            ? null
            : doc.total_minor;

      let effectiveCurrency =
        typeof merged.currency === "string"
          ? normalizeCurrency(merged.currency)
          : merged.currency === null
            ? null
            : doc.currency
              ? normalizeCurrency(doc.currency)
              : null;

      let targetAccount: AccountLookupRow | null = null;
      if (commitMode === "create_transaction") {
        const accountId =
          typeof merged.accountId === "string" ? merged.accountId : "";
        if (!isUuid(accountId)) {
          throw new ValidationError(
            "accountId is required for create_transaction receipt commit",
            { code: "ACCOUNT_REQUIRED" },
          );
        }
        targetAccount = await loadVisibleAccount(tx, accountId, { forShare: true });
        if (targetAccount.scope_id !== doc.scope_id) {
          throw new ValidationError(
            "Target account must belong to the exact same scope as the document",
            { code: "SCOPE_MISMATCH" },
          );
        }
        const accCcy = normalizeCurrency(targetAccount.currency);
        if (effectiveCurrency !== null && effectiveCurrency !== accCcy) {
          throw new ValidationError(
            `Account currency (${accCcy}) does not match receipt currency (${effectiveCurrency})`,
            { code: "CURRENCY_MISMATCH" },
          );
        }
        effectiveCurrency = accCcy;
        if (!effectiveBookedOn) {
          throw new ValidationError(
            "bookedOn is required for create_transaction receipt commit",
            { code: "BOOKED_ON_REQUIRED" },
          );
        }
        if (
          effectiveTotalMinorStr === null ||
          absBigInt(BigInt(effectiveTotalMinorStr)) === 0n
        ) {
          throw new ValidationError(
            "totalMinor is required for create_transaction receipt commit",
            { code: "AMOUNT_REQUIRED" },
          );
        }
      }

      if (merged.categoryId !== undefined && merged.categoryId !== null) {
        if (typeof merged.categoryId !== "string") {
          throw new ValidationError("Invalid categoryId", {
            code: "INVALID_CATEGORY",
          });
        }
        await assertCategoryInScope(tx, merged.categoryId, doc.scope_id);
      }

      // Flip staging_state -> 'committed' BEFORE updateDocumentMetadata / createTransactionForDocument
      // because getDocumentDetail strictly requires staging_state === 'committed'.
      // Entire approval runs inside ONE atomic PostgreSQL tx so any later error rolls this back.
      await commitStagedDocumentInTx(tx, doc.id);

      const warrantyUntil = resolveReceiptWarrantyUntil(
        merged,
        effectiveBookedOn,
        today,
      );

      await updateDocumentMetadata(tx, ctx, doc.id, {
        ...(merged.docType === "receipt" ||
        merged.docType === "invoice" ||
        merged.docType === "bill"
          ? { docType: merged.docType }
          : {}),
        vendorName: effectiveVendor,
        capturedOn: effectiveBookedOn,
        currency: effectiveCurrency,
        totalMinor: effectiveTotalMinorStr,
        ...(merged.vatMinor !== undefined
          ? {
              vatMinor:
                typeof merged.vatMinor === "string" ? merged.vatMinor : null,
            }
          : {}),
        ...(warrantyUntil !== undefined ? { warrantyUntil } : {}),
      });

      const rawItems = Array.isArray(merged.items)
        ? (merged.items as NormalizedReceiptLineItem[])
        : null;
      let savedItemsNetSum = 0n;
      let hasUncategorizedPositiveItem = false;
      const distinctItemCategories = new Set<string>();
      if (rawItems && rawItems.length > 0) {
        const mappedItems: ReceiptItemSaveInput[] = [];
        for (const item of rawItems) {
          if (item.categoryId !== undefined && item.categoryId !== null) {
            await assertCategoryInScope(tx, item.categoryId, doc.scope_id);
          }
          const itemMinor = assertPgBigInt(
            BigInt(item.totalMinor),
            "item.totalMinor",
          );
          savedItemsNetSum += itemMinor;
          const itemCat =
            item.categoryId ??
            (typeof merged.categoryId === "string" ? merged.categoryId : null);
          if (itemCat) {
            distinctItemCategories.add(itemCat);
          } else if (itemMinor > 0n) {
            hasUncategorizedPositiveItem = true;
          }
          mappedItems.push({
            label: item.label,
            quantityMilli: parseQuantityMilli(item.quantity),
            grossMinor: itemMinor,
            discountMinor: 0n,
            amountMinor: itemMinor,
            categoryId: itemCat,
          });
        }
        await saveReceiptItems(tx, ctx, doc.id, mappedItems, {
          validateTotal: false,
        });
      }

      if (commitMode === "create_transaction") {
        const absAmount = absBigInt(BigInt(effectiveTotalMinorStr!));
        const created = await createTransactionForDocument(
          tx,
          ctx,
          doc.id,
          {
            accountId: targetAccount!.id,
            bookedOn: effectiveBookedOn!,
            amountMinor: (-absAmount).toString(10),
            payee: effectiveVendor ?? "",
            title: effectiveVendor ?? doc.original_filename ?? "",
            ...(merged.categoryId !== undefined
              ? {
                  categoryId:
                    typeof merged.categoryId === "string"
                      ? merged.categoryId
                      : null,
                }
              : {}),
          },
          prepared.documentTxFx,
        );

        let splitsAppliedCount = 0;
        if (
          rawItems &&
          rawItems.length >= 2 &&
          distinctItemCategories.size >= 2 &&
          !hasUncategorizedPositiveItem &&
          savedItemsNetSum === absAmount
        ) {
          const applied = await applyItems(tx, doc.id, {
            transactionId: created.transaction.id,
            ...(typeof merged.categoryId === "string"
              ? { fallbackCategoryId: merged.categoryId }
              : {}),
          });
          splitsAppliedCount = applied.appliedSplitsCount;
        }

        return {
          appliedResourceId: doc.id,
          appliedResourceKind: "receipt",
          appliedScopeId: doc.scope_id,
          appliedSummary: {
            documentId: doc.id,
            commitMode,
            transactionId: created.transaction.id,
            amountMinor: created.transaction.amountMinor,
            currency: created.transaction.currency,
            vendor: effectiveVendor,
            bookedOn: effectiveBookedOn,
            splitsAppliedCount,
          },
        };
      }

      if (commitMode === "link_existing") {
        const linkTransactionId =
          typeof merged.linkTransactionId === "string"
            ? merged.linkTransactionId
            : "";
        if (!isUuid(linkTransactionId)) {
          throw new ValidationError(
            "linkTransactionId is required for link_existing receipt commit",
            { code: "TRANSACTION_REQUIRED" },
          );
        }
        const existingTx = await loadTransactionDtoById(tx, linkTransactionId);
        if (existingTx.scopeId !== doc.scope_id) {
          throw new ValidationError(
            "Linked transaction must belong to the exact same scope as the document",
            { code: "SCOPE_MISMATCH" },
          );
        }
        const txAbsMinor = absBigInt(BigInt(existingTx.amountMinor));
        const allocatedMinor =
          effectiveTotalMinorStr !== null &&
          absBigInt(BigInt(effectiveTotalMinorStr)) > 0n
            ? absBigInt(BigInt(effectiveTotalMinorStr))
            : txAbsMinor;

        await replaceDocumentLinks(tx, ctx, doc.id, [
          {
            transactionId: linkTransactionId,
            allocatedMinor,
          },
        ]);

        let splitsAppliedCount = 0;
        if (
          rawItems &&
          rawItems.length >= 2 &&
          distinctItemCategories.size >= 2 &&
          !hasUncategorizedPositiveItem &&
          savedItemsNetSum === txAbsMinor &&
          allocatedMinor === txAbsMinor
        ) {
          const applied = await applyItems(tx, doc.id, {
            transactionId: linkTransactionId,
            ...(typeof merged.categoryId === "string"
              ? { fallbackCategoryId: merged.categoryId }
              : {}),
          });
          splitsAppliedCount = applied.appliedSplitsCount;
        }

        return {
          appliedResourceId: doc.id,
          appliedResourceKind: "receipt",
          appliedScopeId: doc.scope_id,
          appliedSummary: {
            documentId: doc.id,
            commitMode,
            transactionId: linkTransactionId,
            allocatedMinor: allocatedMinor.toString(10),
            vendor: effectiveVendor,
            splitsAppliedCount,
          },
        };
      }

      // commitMode === "archive_only"
      return {
        appliedResourceId: doc.id,
        appliedResourceKind: "receipt",
        appliedScopeId: doc.scope_id,
        appliedSummary: {
          documentId: doc.id,
          commitMode,
          vendor: effectiveVendor,
          totalMinor: effectiveTotalMinorStr,
          currency: effectiveCurrency,
        },
      };
    },
  },

  propose_refresh_free_quotes: {
    kind: "propose_refresh_free_quotes",
    async validateAndNormalize(tx, ctx, callerView, rawParsed) {
      const args = rawParsed as ProposeRefreshFreeQuotesArgs;
      assertNoCardSecretsInText(args.title, "title");
      assertNoCardSecretsInText(args.rationale, "rationale");

      const storageVisibility: Visibility =
        callerView === "ours" ? "shared" : "private";
      const storageScope = await resolveTargetScope(tx, ctx, storageVisibility);
      const refreshView: View =
        storageScope.visibility === "shared"
          ? "ours"
          : callerView === "mine"
            ? "mine"
            : "all";

      return {
        title: args.title.trim(),
        rationale: args.rationale.trim(),
        storageScope,
        stagedDocumentId: null,
        payloadJson: {
          includeCryptoWallets: false,
          scopeVisibility: storageScope.visibility,
          targetVisibility: storageScope.visibility,
          refreshView,
          allowVisibilityOverride: false,
        },
      };
    },
  },
};

const WAVE2_SERVER_REGISTRY = createWave2ServerRegistry({
  resolveCreateStorageAndTargetScope,
  assertCategoryInScope,
  loadVisibleAccount,
});

const WAVE3_SERVER_REGISTRY = createWave3ServerRegistry({
  resolveCreateStorageAndTargetScope,
  assertCategoryInScope,
  loadVisibleAccount,
  getWorkspaceMeta,
});

const REGISTERED_SERVER_REGISTRY: Readonly<
  Record<RegisteredProposalKind, ServerActionDefinition<RegisteredProposalKind>>
> = {
  ...WAVE1_SERVER_REGISTRY,
  ...WAVE2_SERVER_REGISTRY,
  ...WAVE3_SERVER_REGISTRY,
};

// =============================================================================
// Public Action Registry Lifecycle Operations
// =============================================================================

export async function createPendingActionProposal(
  params: CreatePendingActionProposalParams,
): Promise<AiProposalDto> {
  if (!isRegisteredProposalKind(params.proposalKind)) {
    throw new ValidationError(
      `Unsupported proposal kind '${String(params.proposalKind)}'`,
      { code: "UNSUPPORTED_PROPOSAL_KIND" },
    );
  }

  const meta = REGISTERED_ACTION_METADATA[params.proposalKind];
  const def = REGISTERED_SERVER_REGISTRY[params.proposalKind];
  assertRoleForAction(params.ctx, meta.requiredRole, "create action proposals");

  assertNoForbiddenCardKeys(params.rawArgs);
  assertNoCardSecretsDeep(params.rawArgs, "args");
  const parsedArgsRes = meta.argsSchema.safeParse(params.rawArgs);
  if (!parsedArgsRes.success) {
    throwZodValidationError(
      parsedArgsRes.error.issues as Array<{
        message: string;
        params?: Record<string, unknown>;
      }>,
      "AI_PROPOSAL_INVALID",
    );
  }

  const opts = params.options ?? {};
  const ttlSeconds = Math.max(
    1,
    Math.min(
      MAX_ACTION_PROPOSAL_TTL_SECONDS,
      Math.trunc(
        opts.proposalTtlSeconds ?? DEFAULT_ACTION_PROPOSAL_TTL_SECONDS,
      ),
    ),
  );

  const runInTx = async (tx: Tx): Promise<AiProposalDto> => {
    const liveEpoch = await readActiveMembershipEpoch(tx);
    if (
      params.expectedEpoch !== undefined &&
      liveEpoch !== params.expectedEpoch
    ) {
      throw new ForbiddenError("Workspace membership epoch has changed", {
        code: "MEMBERSHIP_EPOCH_CHANGED",
      });
    }

    await assertProposalModulesEnabled(
      tx,
      params.sourceMode,
      params.proposalKind,
    );

    const workspaceMeta = await getWorkspaceMeta(tx);
    const normalized = await def.validateAndNormalize(
      tx,
      params.ctx,
      params.callerView,
      parsedArgsRes.data,
      {
        workspaceMeta,
        stagedDocumentId: params.stagedDocumentId ?? null,
        sourceMode: params.sourceMode,
      },
    );

    // ASI02: Serialize & enforce max 50 active unexpired pending/applying proposals per (workspace_id, scope_id)
    const capLockKey = `tresorium:ai_proposals:cap:${normalized.storageScope.workspace_id}:${normalized.storageScope.scope_id}`;
    await tx.client.query(
      "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0))",
      [capLockKey],
    );
    const capRes = await tx.client.query<{ cnt: number }>(
      `SELECT COUNT(*)::integer AS cnt
       FROM public.ai_proposals
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND status IN ('pending', 'applying')
         AND expires_at > now()`,
      [
        normalized.storageScope.workspace_id,
        normalized.storageScope.scope_id,
      ],
    );
    if (
      Number(capRes.rows[0]?.cnt ?? 0) >=
      MAX_ACTIVE_PENDING_PROPOSALS_PER_SCOPE
    ) {
      throw new DomainError(
        `Maximum of ${MAX_ACTIVE_PENDING_PROPOSALS_PER_SCOPE} active pending proposals per scope reached`,
        { statusCode: 429, code: "AI_PROPOSAL_QUEUE_FULL" },
      );
    }

    const ins = await tx.client.query<ActionProposalDbRow>(
      `INSERT INTO public.ai_proposals (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         proposal_kind,
         status,
         source_mode,
         title,
         rationale,
         payload_json,
         staged_document_id,
         created_by_user_id,
         expires_at
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::text,
         'pending',
         $6::text,
         $7::text,
         $8::text,
         $9::jsonb,
         $10::uuid,
         $11::uuid,
         now() + ($12::bigint * interval '1 second')
       )
       RETURNING ${AI_PROPOSAL_SELECT_COLUMNS}`,
      [
        normalized.storageScope.workspace_id,
        normalized.storageScope.scope_id,
        normalized.storageScope.owner_user_id,
        normalized.storageScope.visibility,
        params.proposalKind,
        params.sourceMode,
        normalized.title,
        normalized.rationale,
        JSON.stringify(normalized.payloadJson),
        normalized.stagedDocumentId,
        params.ctx.user_id,
        String(ttlSeconds),
      ],
    );

    schedulePostCommitProposalAudit(tx, {
      actor: params.ctx.user_id,
      action: AUDIT_ACTIONS.AI_PROPOSAL_CREATE,
      scope: normalized.storageScope,
      auditDb: opts.auditDb,
      auditEnabled: opts.auditEnabled,
      ip: opts.auditIp,
      userAgent: opts.auditUserAgent,
    });

    return serializeActionProposalRow(tx, ins.rows[0]!, {
      ...(opts.locale ? { locale: opts.locale } : {}),
    });
  };

  if (params.tx) {
    return runInTx(params.tx);
  }
  return withScope(params.ctx, runInTx, {
    ...(params.pool ? { pool: params.pool } : {}),
    ...(params.expectedEpoch !== undefined
      ? { expectedEpoch: params.expectedEpoch }
      : {}),
  });
}

export async function prepareActionProposalApproval(
  runScoped: ScopedRunner,
  ctx: Ctx,
  proposalId: Id,
  body: ApproveAiProposalBodyDto = {},
  options: PrepareActionProposalApprovalOptions = {},
): Promise<PreparedApprovalContext> {
  assertRoleForAction(ctx, "writer", "approve AI proposals");
  if (body.overrides !== undefined) {
    assertNoForbiddenCardKeys(body.overrides);
    assertNoCardSecretsDeep(body.overrides, "overrides");
  }
  if (!isUuid(proposalId)) {
    throw new NotFoundError("AI proposal not found", { code: "NOT_FOUND" });
  }

  const pre = await runScoped(async (rtx) => {
    await readActiveMembershipEpoch(rtx);
    const res = await rtx.client.query<ActionProposalDbRow>(
      `SELECT ${AI_PROPOSAL_SELECT_COLUMNS},
              (expires_at <= now()) AS is_expired
       FROM public.ai_proposals
       WHERE id = $1::uuid
       LIMIT 1`,
      [proposalId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new NotFoundError("AI proposal not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (!isRegisteredProposalKind(row.proposal_kind)) {
      throw new ValidationError(
        `Unsupported proposal kind '${String(row.proposal_kind)}'`,
        { code: "UNSUPPORTED_PROPOSAL_KIND" },
      );
    }

    const meta = REGISTERED_ACTION_METADATA[row.proposal_kind];
    assertRoleForAction(ctx, meta.requiredRole, "approve AI proposals");
    await assertProposalModulesEnabled(rtx, row.source_mode, row.proposal_kind);

    if (meta.executionMode === "three_phase_external") {
      throw new ConflictError(
        "Refresh proposals must be applied via the dedicated non-transactional apply endpoint",
        { code: "USE_DEDICATED_APPLY_ENDPOINT" },
      );
    }
    if (row.status === "applying") {
      throw new ConflictError("AI proposal is currently being applied", {
        code: "AI_PROPOSAL_APPLYING",
      });
    }
    if (row.status !== "pending") {
      throw new ConflictError("AI proposal has already been decided", {
        code: "AI_PROPOSAL_ALREADY_DECIDED",
      });
    }
    if (row.is_expired === true) {
      throw new ConflictError("AI proposal has expired and cannot be approved", {
        code: "AI_PROPOSAL_EXPIRED",
      });
    }

    const overrideOutcome = validateAndMergeApprovalOverrides(
      row,
      row.proposal_kind,
      body,
    );

    return {
      row,
      kind: row.proposal_kind,
      mergedPayload: overrideOutcome.mergedPayload,
      effectiveTargetVisibility: overrideOutcome.effectiveTargetVisibility,
    };
  });

  const def = REGISTERED_SERVER_REGISTRY[pre.kind];
  if (!def.prepareOutsideTx) {
    return { quotes: new Map() };
  }
  return def.prepareOutsideTx(
    runScoped,
    ctx,
    pre.row,
    pre.mergedPayload,
    pre.effectiveTargetVisibility,
    options,
  );
}

export async function approveActionProposal(
  tx: Tx,
  ctx: Ctx,
  proposalId: Id,
  body: ApproveAiProposalBodyDto = {},
  prepared: PreparedApprovalContext = { quotes: new Map() },
  options: ApproveActionProposalOptions = {},
): Promise<ApproveAiProposalResponseDto> {
  assertRoleForAction(ctx, "writer", "approve AI proposals");
  if (body.overrides !== undefined) {
    assertNoForbiddenCardKeys(body.overrides);
    assertNoCardSecretsDeep(body.overrides, "overrides");
  }
  if (!isUuid(proposalId)) {
    throw new NotFoundError("AI proposal not found", { code: "NOT_FOUND" });
  }

  await readActiveMembershipEpoch(tx);

  // Canonical lock order #1: lock ai_proposals FOR UPDATE first
  const lockRes = await tx.client.query<ActionProposalDbRow>(
    `SELECT ${AI_PROPOSAL_SELECT_COLUMNS},
            (expires_at <= now()) AS is_expired
     FROM public.ai_proposals
     WHERE id = $1::uuid
     FOR UPDATE`,
    [proposalId],
  );
  const row = lockRes.rows[0];
  if (!row) {
    throw new NotFoundError("AI proposal not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (!isRegisteredProposalKind(row.proposal_kind)) {
    throw new ValidationError(
      `Unsupported proposal kind '${String(row.proposal_kind)}'`,
      { code: "UNSUPPORTED_PROPOSAL_KIND" },
    );
  }

  const meta = REGISTERED_ACTION_METADATA[row.proposal_kind];
  const def = REGISTERED_SERVER_REGISTRY[row.proposal_kind];
  assertRoleForAction(ctx, meta.requiredRole, "approve AI proposals");
  await assertProposalModulesEnabled(tx, row.source_mode, row.proposal_kind);

  if (meta.executionMode === "three_phase_external" || !def.executeInTx) {
    throw new ConflictError(
      "Refresh proposals must be applied via the dedicated non-transactional apply endpoint",
      { code: "USE_DEDICATED_APPLY_ENDPOINT" },
    );
  }
  if (row.status === "applying") {
    throw new ConflictError("AI proposal is currently being applied", {
      code: "AI_PROPOSAL_APPLYING",
    });
  }
  if (row.status !== "pending") {
    throw new ConflictError("AI proposal has already been decided", {
      code: "AI_PROPOSAL_ALREADY_DECIDED",
    });
  }
  if (row.is_expired === true) {
    throw new ConflictError("AI proposal has expired and cannot be approved", {
      code: "AI_PROPOSAL_EXPIRED",
    });
  }

  assertNoCardSecretsInText(row.title, "title");
  assertNoCardSecretsInText(row.rationale, "rationale");

  const overrideOutcome = validateAndMergeApprovalOverrides(
    row,
    row.proposal_kind,
    body,
  );

  const execOptions: ApproveActionProposalOptions =
    body.view !== undefined
      ? { ...options, approvalView: body.view }
      : options;

  const execResult = await def.executeInTx(
    tx,
    ctx,
    row,
    overrideOutcome.mergedPayload,
    overrideOutcome.effectiveTitle,
    overrideOutcome.effectiveTargetVisibility,
    prepared,
    execOptions,
  );

  const updatedRes = await tx.client.query<ActionProposalDbRow>(
    `UPDATE public.ai_proposals
     SET status = 'approved',
         approved_overrides_json = $2::jsonb,
         applied_resource_id = $3::uuid,
         applied_resource_kind = $4::text,
         applied_scope_id = $5::uuid,
         applied_summary_json = $6::jsonb,
         decided_by_user_id = $7::uuid,
         decided_at = now(),
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid
     RETURNING ${AI_PROPOSAL_SELECT_COLUMNS}`,
    [
      row.id,
      overrideOutcome.normalizedOverrides !== null
        ? JSON.stringify(overrideOutcome.normalizedOverrides)
        : null,
      execResult.appliedResourceId,
      execResult.appliedResourceKind,
      execResult.appliedScopeId,
      execResult.appliedSummary !== null
        ? JSON.stringify(execResult.appliedSummary)
        : null,
      ctx.user_id,
    ],
  );

  const proposalScope: Scope = {
    workspace_id: row.workspace_id,
    scope_id: row.scope_id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
  schedulePostCommitProposalAudit(tx, {
    actor: ctx.user_id,
    action: AUDIT_ACTIONS.AI_PROPOSAL_APPROVE,
    scope: proposalScope,
    auditDb: options.auditDb,
    auditEnabled: options.auditEnabled,
    ip: options.auditIp,
    userAgent: options.auditUserAgent,
  });

  const proposal = await serializeActionProposalRow(tx, updatedRes.rows[0]!, {
    ...(options.locale ? { locale: options.locale } : {}),
  });

  return {
    proposal,
    appliedResourceId: execResult.appliedResourceId,
    appliedResourceKind: execResult.appliedResourceKind,
    appliedSummary: execResult.appliedSummary,
  };
}

export async function applyThreePhaseRefreshProposal(
  params: ApplyThreePhaseRefreshProposalParams,
): Promise<ApproveAiProposalResponseDto> {
  const { ctx, runScoped, proposalId } = params;
  assertRoleForAction(ctx, "writer", "approve AI proposals");
  if (!isUuid(proposalId)) {
    throw new NotFoundError("AI proposal not found", { code: "NOT_FOUND" });
  }

  const staleSeconds = Math.max(
    1,
    Math.trunc(params.staleApplyingSeconds ?? DEFAULT_STALE_APPLYING_SECONDS),
  );

  // Phase 1: Short claim TX (pending OR stale applying > 60s -> applying)
  const claim = await runScoped(async (tx) => {
    await readActiveMembershipEpoch(tx);
    const lockRes = await tx.client.query<ActionProposalDbRow>(
      `SELECT ${AI_PROPOSAL_SELECT_COLUMNS},
              (expires_at <= now()) AS is_expired,
              (
                applying_started_at IS NOT NULL
                AND applying_started_at < now() - ($2::bigint * interval '1 second')
              ) AS is_applying_stale
       FROM public.ai_proposals
       WHERE id = $1::uuid
       FOR UPDATE`,
      [proposalId, String(staleSeconds)],
    );
    const row = lockRes.rows[0];
    if (!row) {
      throw new NotFoundError("AI proposal not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (row.proposal_kind !== "propose_refresh_free_quotes") {
      throw new ValidationError(
        "Only propose_refresh_free_quotes proposals support three-phase refresh apply",
        { code: "INVALID_PROPOSAL_KIND" },
      );
    }

    await assertProposalModulesEnabled(
      tx,
      row.source_mode,
      "propose_refresh_free_quotes",
    );

    if (row.status === "approved" || row.status === "rejected") {
      throw new ConflictError("AI proposal has already been decided", {
        code: "AI_PROPOSAL_ALREADY_DECIDED",
      });
    }
    if (row.status === "applying" && row.is_applying_stale !== true) {
      throw new ConflictError("AI proposal is currently being applied", {
        code: "AI_PROPOSAL_APPLYING",
      });
    }
    if (row.is_expired === true) {
      throw new ConflictError("AI proposal has expired and cannot be approved", {
        code: "AI_PROPOSAL_EXPIRED",
      });
    }

    const claimedRes = await tx.client.query<{ revision: string }>(
      `UPDATE public.ai_proposals
       SET status = 'applying',
           applying_started_at = now(),
           updated_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid
       RETURNING revision::text AS revision`,
      [row.id],
    );

    const rawPayload =
      row.payload_json && typeof row.payload_json === "object"
        ? (row.payload_json as Record<string, unknown>)
        : {};
    const payloadRefreshView = rawPayload.refreshView;
    const refreshView: View =
      row.visibility === "shared"
        ? "ours"
        : payloadRefreshView === "mine" ||
            payloadRefreshView === "ours" ||
            payloadRefreshView === "all"
          ? payloadRefreshView
          : "all";

    return {
      id: row.id,
      claimRevision: BigInt(claimedRes.rows[0]!.revision),
      refreshView,
      proposalScope: {
        workspace_id: row.workspace_id,
        scope_id: row.scope_id,
        owner_user_id: row.owner_user_id,
        visibility: row.visibility,
      } satisfies Scope,
    };
  });

  const revertClaimToPending = async (): Promise<void> => {
    await runScoped(async (rtx) => {
      await rtx.client.query(
        `UPDATE public.ai_proposals
         SET status = 'pending',
             applying_started_at = NULL,
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid
           AND status = 'applying'
           AND revision = $2::bigint`,
        [claim.id, claim.claimRevision.toString(10)],
      );
    });
  };

  // Phase 2: External free market quote refresh strictly OUTSIDE DB write locks (no crypto wallet RPCs!)
  let refreshResult;
  try {
    refreshResult = await executeFreeValuationsRefresh({
      ctx,
      runScoped,
      view: claim.refreshView,
      ...(params.scopePool ? { scopePool: params.scopePool } : {}),
      ...(params.workerPool ? { workerPool: params.workerPool } : {}),
      ...(params.fxOptions ? { fxOptions: params.fxOptions } : {}),
      ...(params.quoteProviders
        ? { quoteProviders: params.quoteProviders }
        : {}),
      ...(params.marketDispatcher
        ? { marketDispatcher: params.marketDispatcher }
        : {}),
      includeCryptoWallets: false,
      auditTarget: {
        ...(params.auditDb ? { auditDb: params.auditDb } : {}),
        auditEnabled: params.auditEnabled ?? Boolean(params.auditDb),
      },
      auditMeta: {
        auditIp: params.auditIp ?? null,
        auditUserAgent: params.auditUserAgent ?? null,
      },
      ...(params.now ? { now: params.now } : {}),
    });
  } catch (err) {
    await revertClaimToPending().catch(() => undefined);
    throw err;
  }

  // Phase 3: Finalize approved on ok/partial OR revert applying -> pending on error
  if (refreshResult.overallStatus === "error") {
    await revertClaimToPending().catch(() => undefined);
    throw new DomainError(
      "Free market quotes refresh failed; proposal reverted to pending",
      { statusCode: 502, code: "MARKET_REFRESH_FAILED" },
    );
  }

  const appliedSummary: Record<string, unknown> = {
    overallStatus: refreshResult.overallStatus,
    refreshedAt: refreshResult.refreshedAt,
    fxStatus: refreshResult.fx.status,
    fxQuotesSaved: refreshResult.fx.quotesSaved,
    fxCurrenciesRefreshed: refreshResult.fx.currenciesRefreshed,
    fxLatestDay: refreshResult.fx.latestDay,
    goldStatus: refreshResult.goldPl.status,
    goldDay: refreshResult.goldPl.latestDay,
    goldPrice: refreshResult.goldPl.priceDecimal,
    bondsComputed: refreshResult.bonds.activeCount,
    recomputedScopes: refreshResult.recomputedScopes,
  };

  return runScoped(async (tx) => {
    await readActiveMembershipEpoch(tx);
    const lockRes = await tx.client.query<ActionProposalDbRow>(
      `SELECT ${AI_PROPOSAL_SELECT_COLUMNS}
       FROM public.ai_proposals
       WHERE id = $1::uuid
       FOR UPDATE`,
      [claim.id],
    );
    const row = lockRes.rows[0];
    if (!row) {
      throw new NotFoundError("AI proposal not found in active scope", {
        code: "NOT_FOUND",
      });
    }
    if (row.status !== "applying") {
      throw new ConflictError("AI proposal has already been decided", {
        code: "AI_PROPOSAL_ALREADY_DECIDED",
      });
    }
    if (BigInt(row.revision) !== claim.claimRevision) {
      throw new ConflictError(
        "AI proposal apply claim was superseded by another recovery attempt",
        { code: "AI_PROPOSAL_APPLYING" },
      );
    }

    const finalizedRes = await tx.client.query<ActionProposalDbRow>(
      `UPDATE public.ai_proposals
       SET status = 'approved',
           applying_started_at = NULL,
           applied_resource_id = NULL,
           applied_resource_kind = 'market_refresh',
           applied_scope_id = $2::uuid,
           applied_summary_json = $3::jsonb,
           decided_by_user_id = $4::uuid,
           decided_at = now(),
           updated_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid
       RETURNING ${AI_PROPOSAL_SELECT_COLUMNS}`,
      [
        row.id,
        row.scope_id,
        JSON.stringify(appliedSummary),
        ctx.user_id,
      ],
    );

    schedulePostCommitProposalAudit(tx, {
      actor: ctx.user_id,
      action: AUDIT_ACTIONS.AI_PROPOSAL_APPROVE,
      scope: claim.proposalScope,
      auditDb: params.auditDb,
      auditEnabled: params.auditEnabled,
      ip: params.auditIp,
      userAgent: params.auditUserAgent,
    });

    const proposal = await serializeActionProposalRow(tx, finalizedRes.rows[0]!, {
      ...(params.locale ? { locale: params.locale } : {}),
    });

    return {
      proposal,
      appliedResourceId: null,
      appliedResourceKind: "market_refresh",
      appliedSummary,
    };
  });
}

export async function rejectActionProposal(
  tx: Tx,
  ctx: Ctx,
  proposalId: Id,
  options: RejectActionProposalOptions = {},
): Promise<AiProposalDto> {
  assertRoleForAction(ctx, "writer", "reject AI proposals");
  if (!isUuid(proposalId)) {
    throw new NotFoundError("AI proposal not found", { code: "NOT_FOUND" });
  }

  await readActiveMembershipEpoch(tx);

  const staleSeconds = Math.max(
    1,
    Math.trunc(options.staleApplyingSeconds ?? DEFAULT_STALE_APPLYING_SECONDS),
  );

  // Canonical lock order #1: ai_proposals FOR UPDATE before documents
  const lockRes = await tx.client.query<ActionProposalDbRow>(
    `SELECT ${AI_PROPOSAL_SELECT_COLUMNS},
            (expires_at <= now()) AS is_expired,
            (
              applying_started_at IS NOT NULL
              AND applying_started_at < now() - ($2::bigint * interval '1 second')
            ) AS is_applying_stale
     FROM public.ai_proposals
     WHERE id = $1::uuid
     FOR UPDATE`,
    [proposalId, String(staleSeconds)],
  );
  const row = lockRes.rows[0];
  if (!row) {
    throw new NotFoundError("AI proposal not found in active scope", {
      code: "NOT_FOUND",
    });
  }
  if (!isRegisteredProposalKind(row.proposal_kind)) {
    throw new ValidationError(
      `Unsupported proposal kind '${String(row.proposal_kind)}'`,
      { code: "UNSUPPORTED_PROPOSAL_KIND" },
    );
  }

  const meta = REGISTERED_ACTION_METADATA[row.proposal_kind];
  assertRoleForAction(ctx, meta.requiredRole, "reject AI proposals");
  await assertProposalModulesEnabled(tx, row.source_mode, row.proposal_kind);

  if (row.status === "approved" || row.status === "rejected") {
    throw new ConflictError("AI proposal has already been decided", {
      code: "AI_PROPOSAL_ALREADY_DECIDED",
    });
  }
  if (row.status === "applying" && row.is_applying_stale !== true) {
    throw new ConflictError(
      "AI proposal is currently being applied and cannot be rejected",
      { code: "AI_PROPOSAL_APPLYING" },
    );
  }
  if (row.status !== "pending" && row.status !== "applying") {
    throw new ConflictError("AI proposal has already been decided", {
      code: "AI_PROPOSAL_ALREADY_DECIDED",
    });
  }
  if (row.is_expired === true) {
    throw new ConflictError("AI proposal has already expired", {
      code: "AI_PROPOSAL_EXPIRED",
    });
  }

  const updatedRes = await tx.client.query<ActionProposalDbRow>(
    `UPDATE public.ai_proposals
     SET status = 'rejected',
         applying_started_at = NULL,
         decided_by_user_id = $2::uuid,
         decided_at = now(),
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid
     RETURNING ${AI_PROPOSAL_SELECT_COLUMNS}`,
    [row.id, ctx.user_id],
  );

  // Clean up unlinked staged document strictly when staging_state = 'staged' AND 0 links AND 0 other active proposals
  if (row.staged_document_id !== null) {
    const docLockRes = await tx.client.query<{
      id: string;
      workspace_id: string;
      scope_id: string;
    }>(
      `SELECT id, workspace_id, scope_id
       FROM public.documents
       WHERE id = $1::uuid
         AND workspace_id = $2::uuid
         AND scope_id = $3::uuid
         AND staging_state = 'staged'
         AND status IN ('pending', 'ready')
         AND deleted_at IS NULL
       FOR UPDATE`,
      [row.staged_document_id, row.workspace_id, row.scope_id],
    );
    const stagedDoc = docLockRes.rows[0];
    if (stagedDoc) {
      const guardRes = await tx.client.query<{
        has_link: boolean;
        has_other_active_proposal: boolean;
      }>(
        `SELECT
           EXISTS (
             SELECT 1
             FROM public.document_transaction_links AS dtl
             WHERE dtl.workspace_id = $1::uuid
               AND dtl.scope_id = $2::uuid
               AND dtl.document_id = $3::uuid
           ) AS has_link,
           EXISTS (
             SELECT 1
             FROM public.ai_proposals AS p
             WHERE p.workspace_id = $1::uuid
               AND p.scope_id = $2::uuid
               AND p.staged_document_id = $3::uuid
               AND p.id <> $4::uuid
               AND (
                 p.status = 'approved'
                 OR (p.status IN ('pending', 'applying') AND p.expires_at > now())
               )
           ) AS has_other_active_proposal`,
        [stagedDoc.workspace_id, stagedDoc.scope_id, stagedDoc.id, row.id],
      );
      const guard = guardRes.rows[0];
      if (guard && !guard.has_link && !guard.has_other_active_proposal) {
        await revokeAndDeleteDocument(tx, stagedDoc.id, {
          ...(options.storage ? { storage: options.storage } : {}),
        });
      }
    }
  }

  schedulePostCommitProposalAudit(tx, {
    actor: ctx.user_id,
    action: AUDIT_ACTIONS.AI_PROPOSAL_REJECT,
    scope: {
      workspace_id: row.workspace_id,
      scope_id: row.scope_id,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
    },
    auditDb: options.auditDb,
    auditEnabled: options.auditEnabled,
    ip: options.auditIp,
    userAgent: options.auditUserAgent,
  });

  return serializeActionProposalRow(tx, updatedRes.rows[0]!, {
    ...(options.locale ? { locale: options.locale } : {}),
  });
}
