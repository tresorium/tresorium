import type {
  CreateAccountBodyDto,
  CreateCategoryBodyDto,
  CreateContractBodyDto,
  CreatePersonalLoanBodyDto,
  CreateProjectBodyDto,
  CreateTagBodyDto,
  UpdateContractBodyDto,
  UpsertSubscriptionSplitBodyDto,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  computeSubscriptionSplitShares,
  ConflictError,
  type Ctx,
  type Day,
  enabled,
  ForbiddenError,
  type Id,
  isUuid,
  NotFoundError,
  normalizeCurrency,
  type ProposeAccountArchiveArgs,
  type ProposeAccountArgs,
  type ProposeCategoryArgs,
  type ProposeContractArgs,
  type ProposeContractUpdateArgs,
  type ProposeHouseholdSettlementArgs,
  type ProposeInboxBookArgs,
  type ProposePersonalLoanArgs,
  type ProposeProjectArgs,
  type ProposeSubscriptionArgs,
  type ProposeSubscriptionUpdateArgs,
  type ProposeTagArgs,
  type Quote,
  type Scope,
  type SubscriptionCadence,
  type SubscriptionStatus,
  ValidationError,
  type View,
  type Visibility,
  WAVE2_ACTION_METADATA,
  type Wave2ProposalKind,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import {
  createAccount,
  getTodayInTimeZone,
  loadAccountDtoById,
  resolveTargetScope,
  setAccountArchived,
} from "../accounts.js";
import { createContract, updateContract } from "../contracts.js";
import {
  type AcceptInboxOptions,
  acceptInboxDetailed,
  rejectInboxEvent,
} from "../inboxBookings.js";
import { saveMethod } from "../methods.js";
import { createPersonalLoans } from "../personalLoans.js";
import { createProject } from "../projects.js";
import { createCategoryApi, createTagApi } from "../rules.js";
import { share } from "../settlements.js";
import {
  createSubscription,
  loadSubscriptionDtoById,
  updateSubscription,
} from "../subscriptions.js";
import { upsertSubscriptionSplit } from "../subscriptionSplits.js";
import {
  buildIdentityQuote,
  type PreparedFxQuote,
  resolveFxOutsideTx,
} from "../transactions.js";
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

export interface Wave2ActionRegistryHelpers {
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
}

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

function makeStandingOrderLabel(accountName: string): string {
  const clean = accountName.trim() || "Account";
  const candidate = `Standing order — ${clean}`;
  return candidate.length <= 120 ? candidate : candidate.slice(0, 120).trim();
}

function instantToDayInTimeZone(value: Date | string, timeZone: string): Day {
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) {
    throw new Error(`Invalid timestamp value: ${String(value)}`);
  }
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(dt);
    const year = parts.find((p) => p.type === "year")?.value;
    const month = parts.find((p) => p.type === "month")?.value;
    const day = parts.find((p) => p.type === "day")?.value;
    if (year && month && day) {
      return assertIsoDay(`${year}-${month}-${day}`);
    }
  } catch {
    // Fall back to UTC day if timezone formatting fails
  }
  return assertIsoDay(dt.toISOString().slice(0, 10));
}

function normalizeSplitConfigForUpsert(
  raw: unknown,
): UpsertSubscriptionSplitBodyDto | null {
  const obj = asPlainRecord(raw);
  if (!obj) return null;
  const participantsRaw = Array.isArray(obj.participants)
    ? obj.participants
    : [];
  const participants = participantsRaw.map((entry) => {
    const p = asPlainRecord(entry) ?? {};
    return {
      ...(typeof p.partyId === "string" ? { partyId: p.partyId } : {}),
      ...(typeof p.partyAlias === "string"
        ? { partyAlias: p.partyAlias.trim() }
        : {}),
      ...(typeof p.exactMinor === "string"
        ? { exactMinor: p.exactMinor.trim() }
        : {}),
      ...(typeof p.shareWeight === "number"
        ? { shareWeight: p.shareWeight }
        : {}),
    };
  });
  return {
    splitMode: obj.splitMode as UpsertSubscriptionSplitBodyDto["splitMode"],
    ownerIncluded:
      typeof obj.ownerIncluded === "boolean" ? obj.ownerIncluded : true,
    ...(obj.ownerShareWeight !== undefined
      ? { ownerShareWeight: obj.ownerShareWeight as number | null }
      : {}),
    dueOffsetDays:
      typeof obj.dueOffsetDays === "number" ? obj.dueOffsetDays : 7,
    autoAccrue: typeof obj.autoAccrue === "boolean" ? obj.autoAccrue : true,
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
    participants,
  };
}

async function resolveLocalPartiesInScope(
  tx: Tx,
  partyIds: readonly Id[],
  expectedScopeId: Id,
): Promise<Map<Id, string>> {
  const uniqueIds = [...new Set(partyIds.map((id) => id.trim().toLowerCase()))];
  const map = new Map<Id, string>();
  if (uniqueIds.length === 0) return map;
  for (const id of uniqueIds) {
    if (!isUuid(id)) {
      throw new ValidationError("Invalid partyId: expected UUID", {
        code: "INVALID_PARTY_ID",
      });
    }
  }
  const res = await tx.client.query<{
    id: string;
    scope_id: string;
    alias: string;
  }>(
    `SELECT id, scope_id, alias
     FROM public.local_parties
     WHERE id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  if (res.rows.length !== uniqueIds.length) {
    throw new NotFoundError("One or more local parties were not found", {
      code: "PARTY_NOT_FOUND",
    });
  }
  for (const row of res.rows) {
    if (row.scope_id !== expectedScopeId) {
      throw new ValidationError(
        "Local party does not belong to the target scope",
        { code: "SCOPE_MISMATCH" },
      );
    }
    map.set(row.id.toLowerCase(), row.alias);
  }
  return map;
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_RE = /^\d+$/;

function validatePersonalLoanCounterpartyPair(
  partyId: string | undefined,
  partyAlias: string | undefined,
  partyAliasById: ReadonlyMap<Id, string>,
  labelPrefix: string,
): string | undefined {
  if (!partyId) {
    return partyAlias?.trim();
  }
  const canonicalAlias = partyAliasById.get(partyId.trim().toLowerCase());
  if (!canonicalAlias) {
    throw new NotFoundError("One or more local parties were not found", {
      code: "PARTY_NOT_FOUND",
    });
  }
  if (
    partyAlias !== undefined &&
    partyAlias.trim().length > 0 &&
    partyAlias.trim().toLowerCase() !== canonicalAlias.trim().toLowerCase()
  ) {
    throw new ValidationError(
      `${labelPrefix}partyAlias "${partyAlias.trim()}" does not match local party "${canonicalAlias}" for partyId`,
      { code: "PARTY_ALIAS_MISMATCH" },
    );
  }
  return canonicalAlias;
}

function validatePersonalLoanSplitPayload(
  payload: Record<string, unknown>,
  sourceAmountMinor: bigint | null,
): void {
  const participantsRaw = payload.participants;
  if (!Array.isArray(participantsRaw)) {
    if (payload.principalMinor !== undefined) {
      if (
        typeof payload.principalMinor !== "string" ||
        !POSITIVE_INT_RE.test(payload.principalMinor.trim())
      ) {
        throw new ValidationError(
          "principalMinor must be a positive integer minor-unit string",
          { code: "INVALID_AMOUNT" },
        );
      }
      const principal = assertPgBigInt(
        BigInt(payload.principalMinor.trim()),
        "principalMinor",
      );
      if (sourceAmountMinor !== null && principal > sourceAmountMinor) {
        throw new ValidationError(
          "Personal loan principalMinor exceeds linked transaction/split amount",
          { code: "PERSONAL_LOAN_OVER_ALLOCATION" },
        );
      }
    }
    return;
  }

  if (participantsRaw.length === 0) {
    throw new ValidationError(
      "At least one participant is required for a personal split",
      { code: "EMPTY_SPLIT_PARTICIPANTS" },
    );
  }

  const mode =
    typeof payload.splitMode === "string" ? payload.splitMode : "equal";
  const includeOwn =
    payload.kind === "expense" && payload.includeOwnShare === true;

  if (payload.totalMinor !== undefined) {
    if (
      typeof payload.totalMinor !== "string" ||
      !POSITIVE_INT_RE.test(payload.totalMinor.trim())
    ) {
      throw new ValidationError(
        "totalMinor must be a positive integer minor-unit string",
        { code: "INVALID_SPLIT_TOTAL" },
      );
    }
  }

  if (mode === "exact") {
    let exactSum = 0n;
    if (includeOwn && payload.ownExactMinor !== undefined) {
      if (
        typeof payload.ownExactMinor !== "string" ||
        !NON_NEGATIVE_INT_RE.test(payload.ownExactMinor.trim())
      ) {
        throw new ValidationError(
          "ownExactMinor must be a non-negative integer minor-unit string",
          { code: "INVALID_EXACT_SHARE" },
        );
      }
      exactSum += assertPgBigInt(
        BigInt(payload.ownExactMinor.trim()),
        "ownExactMinor",
      );
    }
    for (let i = 0; i < participantsRaw.length; i += 1) {
      const p = asPlainRecord(participantsRaw[i]);
      const rawExact = p?.exactMinor;
      if (typeof rawExact !== "string" || !POSITIVE_INT_RE.test(rawExact.trim())) {
        throw new ValidationError(
          `participants[${i}].exactMinor is required for "exact" split mode`,
          { code: "INVALID_EXACT_SHARE" },
        );
      }
      exactSum = assertPgBigInt(
        exactSum + BigInt(rawExact.trim()),
        `participants[${i}].exactMinor`,
      );
    }
    if (
      typeof payload.totalMinor === "string" &&
      POSITIVE_INT_RE.test(payload.totalMinor.trim())
    ) {
      const explicitTotal = assertPgBigInt(
        BigInt(payload.totalMinor.trim()),
        "totalMinor",
      );
      if (exactSum !== explicitTotal) {
        throw new ValidationError(
          `Exact shares sum (${exactSum.toString(10)}) must equal totalMinor (${explicitTotal.toString(10)})`,
          { code: "SPLIT_SUM_MISMATCH" },
        );
      }
    }
    if (sourceAmountMinor !== null && exactSum > sourceAmountMinor) {
      throw new ValidationError(
        "Split total exceeds linked transaction/split amount",
        { code: "PERSONAL_LOAN_OVER_ALLOCATION" },
      );
    }
  } else if (mode === "weight" || mode === "percentage") {
    if (includeOwn && payload.ownWeight !== undefined) {
      if (
        typeof payload.ownWeight !== "string" ||
        !NON_NEGATIVE_INT_RE.test(payload.ownWeight.trim())
      ) {
        throw new ValidationError(
          "ownWeight must be a non-negative integer string",
          { code: "INVALID_SPLIT_WEIGHT" },
        );
      }
    }
    for (let i = 0; i < participantsRaw.length; i += 1) {
      const p = asPlainRecord(participantsRaw[i]);
      const rawWeight = p?.weight;
      if (
        typeof rawWeight !== "string" ||
        !POSITIVE_INT_RE.test(rawWeight.trim())
      ) {
        throw new ValidationError(
          `participants[${i}].weight is required for "${mode}" split mode`,
          { code: "INVALID_SPLIT_WEIGHT" },
        );
      }
    }
    if (
      sourceAmountMinor !== null &&
      typeof payload.totalMinor === "string" &&
      POSITIVE_INT_RE.test(payload.totalMinor.trim()) &&
      BigInt(payload.totalMinor.trim()) > sourceAmountMinor
    ) {
      throw new ValidationError(
        "Split total exceeds linked transaction/split amount",
        { code: "PERSONAL_LOAN_OVER_ALLOCATION" },
      );
    }
  } else if (
    sourceAmountMinor !== null &&
    typeof payload.totalMinor === "string" &&
    POSITIVE_INT_RE.test(payload.totalMinor.trim()) &&
    BigInt(payload.totalMinor.trim()) > sourceAmountMinor
  ) {
    throw new ValidationError(
      "Split total exceeds linked transaction/split amount",
      { code: "PERSONAL_LOAN_OVER_ALLOCATION" },
    );
  }
}

async function assertSameScopeOptionalFk(
  tx: Tx,
  table: "accounts" | "properties" | "subscriptions" | "payment_methods",
  id: Id,
  expectedScopeId: Id,
  entityLabel: string,
  options: { readonly rejectArchived?: boolean } = {},
): Promise<void> {
  if (!isUuid(id)) {
    throw new ValidationError(`Invalid ${entityLabel} id: expected UUID`, {
      code: "INVALID_UUID",
    });
  }
  const hasArchivedAt =
    table === "accounts" ||
    table === "properties" ||
    table === "payment_methods";
  const selectArchived = hasArchivedAt ? ", archived_at" : "";
  const res = await tx.client.query<{
    id: string;
    scope_id: string;
    archived_at?: Date | string | null;
  }>(
    `SELECT id, scope_id${selectArchived}
     FROM public.${table}
     WHERE id = $1::uuid
     LIMIT 1`,
    [id],
  );
  const found = res.rows[0];
  if (!found) {
    throw new NotFoundError(`${entityLabel} not found in active scope`, {
      code: "NOT_FOUND",
    });
  }
  if (found.scope_id !== expectedScopeId) {
    throw new ValidationError(
      `${entityLabel} does not belong to the target scope`,
      { code: "SCOPE_MISMATCH" },
    );
  }
  if (
    options.rejectArchived &&
    hasArchivedAt &&
    found.archived_at !== null &&
    found.archived_at !== undefined
  ) {
    throw new ConflictError(`Cannot use an archived ${entityLabel.toLowerCase()}`, {
      code:
        table === "payment_methods"
          ? "PAYMENT_METHOD_ARCHIVED"
          : "RESOURCE_ARCHIVED",
    });
  }
}

function normalizeSharedSettlementAmountMinor(
  sourceTxAmountMinor: bigint,
  rawAmountMinor: string,
): bigint {
  const parsed = assertPgBigInt(BigInt(rawAmountMinor.trim()), "amountMinor");
  if (parsed === 0n) {
    throw new ValidationError(
      "Shared settlement amount must be non-zero",
      { code: "INVALID_SHARE_AMOUNT" },
    );
  }
  let signed = parsed;
  if (sourceTxAmountMinor < 0n && signed > 0n) {
    signed = -signed;
  }
  const sameSign =
    (sourceTxAmountMinor < 0n && signed < 0n) ||
    (sourceTxAmountMinor > 0n && signed > 0n);
  const absSource =
    sourceTxAmountMinor < 0n ? -sourceTxAmountMinor : sourceTxAmountMinor;
  const absSigned = signed < 0n ? -signed : signed;
  if (!sameSign || absSigned > absSource) {
    throw new ValidationError(
      "Shared settlement amount must match source sign and cannot exceed source transaction amount",
      { code: "INVALID_SHARE_AMOUNT" },
    );
  }
  return signed;
}

export function createWave2ServerRegistry(
  helpers: Wave2ActionRegistryHelpers,
): Readonly<Record<Wave2ProposalKind, ServerActionDefinition<Wave2ProposalKind>>> {
  return {
    // -------------------------------------------------------------------------
    // 1. propose_account
    // -------------------------------------------------------------------------
    propose_account: {
      kind: "propose_account",
      async validateAndNormalize(tx, ctx, callerView, rawParsed, { workspaceMeta }) {
        const args = rawParsed as ProposeAccountArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.name, "name");

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE2_ACTION_METADATA.propose_account.allowVisibilityOverride,
            args.scopeVisibility,
            "shared",
          );

        if (args.parentAccountId) {
          const parent = await helpers.loadVisibleAccount(
            tx,
            args.parentAccountId,
          );
          if (parent.scope_id !== targetScope.scope_id) {
            throw new ValidationError(
              "Parent account does not belong to the target scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
        }

        const openingState = args.openingState ?? "known";
        const openingBalanceMinor =
          openingState === "unknown"
            ? "0"
            : assertPgBigInt(
                BigInt(args.openingBalanceMinor ?? "0"),
                "openingBalanceMinor",
              ).toString(10);
        const openingBalanceOn = args.openingBalanceOn
          ? assertIsoDay(args.openingBalanceOn)
          : getTodayInTimeZone(workspaceMeta.timezone);

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            name: args.name.trim(),
            kind: args.kind,
            currency: normalizeCurrency(args.currency),
            openingState,
            openingBalanceMinor,
            openingBalanceOn,
            parentAccountId: args.parentAccountId ?? null,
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
        const execScope = await resolveTargetScope(
          tx,
          ctx,
          effectiveTargetVisibility,
        );
        const name = typeof merged.name === "string" ? merged.name.trim() : "";
        assertNoCardSecretsInText(name, "name");
        const openingState =
          merged.openingState === "unknown" ? "unknown" : "known";
        const openingBalanceMinor =
          openingState === "unknown"
            ? "0"
            : assertPgBigInt(
                BigInt(
                  typeof merged.openingBalanceMinor === "string"
                    ? merged.openingBalanceMinor
                    : "0",
                ),
                "openingBalanceMinor",
              ).toString(10);
        const openingBalanceOn = assertIsoDay(String(merged.openingBalanceOn ?? ""));
        const parentAccountId =
          typeof merged.parentAccountId === "string"
            ? merged.parentAccountId
            : null;
        if (parentAccountId !== null) {
          const parent = await helpers.loadVisibleAccount(tx, parentAccountId);
          if (parent.scope_id !== execScope.scope_id) {
            throw new ValidationError(
              "Parent account does not belong to the target scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
        }

        const createInput: CreateAccountBodyDto = {
          name,
          kind: merged.kind as CreateAccountBodyDto["kind"],
          currency: normalizeCurrency(String(merged.currency ?? "")),
          visibility: execScope.visibility,
          parentAccountId,
          openingState,
          openingBalanceMinor,
          openingBalanceOn,
        };
        const created = await createAccount(tx, ctx, createInput);
        return {
          appliedResourceId: created.id,
          appliedResourceKind: "account",
          appliedScopeId: created.scopeId,
          appliedSummary: {
            accountId: created.id,
            name: created.name,
            kind: created.kind,
            currency: created.currency,
            visibility: created.visibility,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 2. propose_account_archive
    // -------------------------------------------------------------------------
    propose_account_archive: {
      kind: "propose_account_archive",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        const args = rawParsed as ProposeAccountArchiveArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");

        const acc = await loadAccountDtoById(tx, args.accountId);
        assertCallerViewMatchesVisibility(callerView, acc.visibility, "Account");
        if (
          args.expectedRevision !== undefined &&
          BigInt(args.expectedRevision) !== BigInt(acc.revision)
        ) {
          throw new ConflictError("Account was modified concurrently", {
            code: "REVISION_CONFLICT",
            details: {
              expectedRevision: args.expectedRevision,
              currentRevision: acc.revision,
            },
          });
        }

        const storageScope: Scope = {
          workspace_id: acc.workspaceId,
          scope_id: acc.scopeId,
          owner_user_id: acc.ownerUserId,
          visibility: acc.visibility,
        };

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            accountId: acc.id,
            accountName: acc.name,
            currency: acc.currency,
            archived: args.archived,
            currentBalanceMinor: acc.balanceMinor,
            expectedRevision: acc.revision,
            scopeVisibility: acc.visibility,
            targetVisibility: acc.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async executeInTx(tx, _ctx, _row, merged) {
        const accountId =
          typeof merged.accountId === "string" ? merged.accountId : "";
        if (!isUuid(accountId)) {
          throw new ValidationError("Invalid accountId: expected UUID", {
            code: "INVALID_ACCOUNT_ID",
          });
        }
        const archived = merged.archived !== false;
        const expectedRevision = assertPgBigInt(
          BigInt(String(merged.expectedRevision ?? "0")),
          "expectedRevision",
        );

        // Acquire the same advisory tree lock as setAccountArchived BEFORE locking public.accounts FOR UPDATE
        if (archived) {
          await tx.client.query(
            `SELECT pg_catalog.pg_advisory_xact_lock(
               pg_catalog.hashtextextended(
                 'tresorium:accounts:tree:' || app_rls.ctx_workspace_id()::text,
                 0
               )
             )`,
          );
        }

        const lockRes = await tx.client.query<{
          id: string;
          revision: string;
        }>(
          `SELECT id, revision::text AS revision
           FROM public.accounts
           WHERE id = $1::uuid
           FOR UPDATE`,
          [accountId],
        );
        const locked = lockRes.rows[0];
        if (!locked) {
          throw new NotFoundError("Account not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        if (BigInt(locked.revision) !== expectedRevision) {
          throw new ConflictError("Account was modified concurrently", {
            code: "REVISION_CONFLICT",
            details: {
              expectedRevision: expectedRevision.toString(10),
              currentRevision: locked.revision,
            },
          });
        }

        const updated = await setAccountArchived(tx, accountId, archived);
        return {
          appliedResourceId: updated.id,
          appliedResourceKind: "account",
          appliedScopeId: updated.scopeId,
          appliedSummary: {
            accountId: updated.id,
            name: updated.name,
            archived: updated.archivedAt !== null,
            archivedAt: updated.archivedAt,
            revision: updated.revision,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 3. propose_category
    // -------------------------------------------------------------------------
    propose_category: {
      kind: "propose_category",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as ProposeCategoryArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.name, "name");

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE2_ACTION_METADATA.propose_category.allowVisibilityOverride,
            args.scopeVisibility,
            "shared",
          );

        if (args.parentCategoryId) {
          await helpers.assertCategoryInScope(
            tx,
            args.parentCategoryId,
            targetScope.scope_id,
          );
        }

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            name: args.name.trim(),
            kind: args.kind ?? "expense",
            parentCategoryId: args.parentCategoryId ?? null,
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
        const execScope = await resolveTargetScope(
          tx,
          ctx,
          effectiveTargetVisibility,
        );
        const name = typeof merged.name === "string" ? merged.name.trim() : "";
        assertNoCardSecretsInText(name, "name");
        const parentCategoryId =
          typeof merged.parentCategoryId === "string"
            ? merged.parentCategoryId
            : null;
        if (parentCategoryId !== null) {
          await helpers.assertCategoryInScope(
            tx,
            parentCategoryId,
            execScope.scope_id,
          );
        }

        const createInput: CreateCategoryBodyDto = {
          name,
          kind: (merged.kind ?? "expense") as CreateCategoryBodyDto["kind"],
          visibility: execScope.visibility,
          parentCategoryId,
        };
        const created = await createCategoryApi(tx, ctx, createInput);
        return {
          appliedResourceId: created.id,
          appliedResourceKind: "category",
          appliedScopeId: created.scopeId,
          appliedSummary: {
            categoryId: created.id,
            name: created.name,
            kind: created.kind,
            visibility: created.visibility,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 4. propose_tag
    // -------------------------------------------------------------------------
    propose_tag: {
      kind: "propose_tag",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as ProposeTagArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.name, "name");
        if (args.color) assertNoCardSecretsInText(args.color, "color");

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE2_ACTION_METADATA.propose_tag.allowVisibilityOverride,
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
            color: args.color ?? null,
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
        const execScope = await resolveTargetScope(
          tx,
          ctx,
          effectiveTargetVisibility,
        );
        const name = typeof merged.name === "string" ? merged.name.trim() : "";
        const color =
          typeof merged.color === "string" && merged.color.trim().length > 0
            ? merged.color.trim()
            : null;
        assertNoCardSecretsInText(name, "name");
        if (color) assertNoCardSecretsInText(color, "color");

        const createInput: CreateTagBodyDto = {
          name,
          color,
          visibility: execScope.visibility,
        };
        const created = await createTagApi(tx, ctx, createInput);
        return {
          appliedResourceId: created.id,
          appliedResourceKind: "tag",
          appliedScopeId: created.scopeId,
          appliedSummary: {
            tagId: created.id,
            name: created.name,
            color: created.color,
            visibility: created.visibility,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 5. propose_subscription (paymentMethodId OR accountId auto standing_order + optional Plan D split)
    // -------------------------------------------------------------------------
    propose_subscription: {
      kind: "propose_subscription",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        const args = rawParsed as ProposeSubscriptionArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.payee, "payee");
        if (args.label) assertNoCardSecretsInText(args.label, "label");
        if (args.notes) assertNoCardSecretsInText(args.notes, "notes");

        const normalizedSplit = normalizeSplitConfigForUpsert(args.split);
        if (normalizedSplit !== null) {
          if (!(await enabled(tx, "personal_loans"))) {
            throw new ForbiddenError(
              "Module 'personal_loans' is disabled for this workspace",
              { code: "MODULE_DISABLED" },
            );
          }
          for (const p of normalizedSplit.participants) {
            if (p.partyAlias) {
              assertNoCardSecretsInText(p.partyAlias, "split.participants.partyAlias");
            }
          }
        }

        let storageScope: Scope;
        let resolvedPaymentMethodId: Id | null = args.paymentMethodId ?? null;
        let resolvedAccountId: Id | null = args.accountId ?? null;
        let autoCreateStandingOrder = false;
        let autoStandingOrderLabel: string | null = null;

        if (resolvedPaymentMethodId !== null) {
          const pmRes = await tx.client.query<{
            id: string;
            workspace_id: string;
            scope_id: string;
            owner_user_id: string;
            visibility: Visibility;
            account_id: string;
            archived_at: Date | string | null;
          }>(
            `SELECT id, workspace_id, scope_id, owner_user_id, visibility, account_id, archived_at
             FROM public.payment_methods
             WHERE id = $1::uuid
             LIMIT 1`,
            [resolvedPaymentMethodId],
          );
          const pm = pmRes.rows[0];
          if (!pm) {
            throw new NotFoundError("Payment method not found in active scope", {
              code: "NOT_FOUND",
            });
          }
          if (pm.archived_at !== null) {
            throw new ConflictError("Cannot use an archived payment method", {
              code: "PAYMENT_METHOD_ARCHIVED",
            });
          }
          assertCallerViewMatchesVisibility(
            callerView,
            pm.visibility,
            "Payment method",
          );
          storageScope = {
            workspace_id: pm.workspace_id,
            scope_id: pm.scope_id,
            owner_user_id: pm.owner_user_id,
            visibility: pm.visibility,
          };
          resolvedAccountId = pm.account_id;
        } else if (resolvedAccountId !== null) {
          const acc = await loadAccountDtoById(tx, resolvedAccountId);
          if (acc.archivedAt !== null) {
            throw new ConflictError("Cannot use an archived account", {
              code: "ACCOUNT_ARCHIVED",
            });
          }
          assertCallerViewMatchesVisibility(
            callerView,
            acc.visibility,
            "Account",
          );
          storageScope = {
            workspace_id: acc.workspaceId,
            scope_id: acc.scopeId,
            owner_user_id: acc.ownerUserId,
            visibility: acc.visibility,
          };

          const existingPmRes = await tx.client.query<{
            id: string;
            label: string;
          }>(
            `SELECT id, label
             FROM public.payment_methods
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND account_id = $3::uuid
               AND kind = 'standing_order'
               AND archived_at IS NULL
             ORDER BY created_at ASC, id ASC
             LIMIT 1`,
            [storageScope.workspace_id, storageScope.scope_id, acc.id],
          );
          const existingPm = existingPmRes.rows[0] ?? null;
          if (existingPm) {
            resolvedPaymentMethodId = existingPm.id;
            autoCreateStandingOrder = false;
            autoStandingOrderLabel = existingPm.label;
          } else {
            autoCreateStandingOrder = true;
            autoStandingOrderLabel = makeStandingOrderLabel(acc.name);
          }
        } else {
          throw new ValidationError(
            "Either paymentMethodId or accountId is required",
            { code: "AI_PROPOSAL_INVALID" },
          );
        }

        let enrichedSplitPayload: Record<string, unknown> | null = null;
        if (normalizedSplit !== null) {
          const explicitPartyIds = normalizedSplit.participants
            .map((p) => p.partyId)
            .filter((id): id is Id => typeof id === "string");
          const partyAliasById = await resolveLocalPartiesInScope(
            tx,
            explicitPartyIds,
            storageScope.scope_id,
          );
          const participantAliases = normalizedSplit.participants.map(
            (p, idx) =>
              validatePersonalLoanCounterpartyPair(
                p.partyId,
                p.partyAlias,
                partyAliasById,
                `split.participants[${idx}].`,
              ) ??
              p.partyAlias?.trim() ??
              `Participant ${idx + 1}`,
          );
          const computedSplit = computeSubscriptionSplitShares({
            totalMinor: assertPgBigInt(BigInt(args.amountMinor), "amountMinor"),
            splitMode: normalizedSplit.splitMode,
            ownerIncluded: normalizedSplit.ownerIncluded ?? true,
            ownerShareWeight: normalizedSplit.ownerShareWeight ?? null,
            participants: normalizedSplit.participants.map((p, idx) => ({
              partyId:
                p.partyId ??
                `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
              partyAlias: participantAliases[idx]!,
              exactMinor:
                p.exactMinor !== undefined
                  ? assertPgBigInt(BigInt(p.exactMinor), "exactMinor")
                  : null,
              shareWeight: p.shareWeight ?? null,
            })),
          });
          if (computedSplit.shares.some((s) => s.amountMinor <= 0n)) {
            throw new ValidationError(
              "Subscription amount is too small to allocate a positive share to every participant",
              { code: "SPLIT_SHARE_ZERO" },
            );
          }
          enrichedSplitPayload = {
            splitMode: normalizedSplit.splitMode,
            ownerIncluded: normalizedSplit.ownerIncluded ?? true,
            ...(normalizedSplit.ownerShareWeight !== undefined
              ? { ownerShareWeight: normalizedSplit.ownerShareWeight }
              : {}),
            dueOffsetDays: normalizedSplit.dueOffsetDays ?? 7,
            autoAccrue: normalizedSplit.autoAccrue ?? true,
            enabled: normalizedSplit.enabled ?? true,
            ownMinor: computedSplit.ownMinor.toString(10),
            receivableMinor: computedSplit.receivableMinor.toString(10),
            participants: normalizedSplit.participants.map((p, idx) => ({
              ...(p.partyId ? { partyId: p.partyId } : {}),
              partyAlias: participantAliases[idx]!,
              ...(p.exactMinor !== undefined
                ? { exactMinor: p.exactMinor }
                : {}),
              ...(p.shareWeight !== undefined
                ? { shareWeight: p.shareWeight }
                : {}),
              computedShareMinor:
                computedSplit.shares[idx]!.amountMinor.toString(10),
            })),
          };
        }

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            paymentMethodId: resolvedPaymentMethodId,
            accountId: resolvedAccountId,
            autoCreateStandingOrder,
            autoStandingOrderLabel,
            payee: args.payee.trim(),
            label: (args.label ?? args.payee.slice(0, 120)).trim(),
            amountMinor: assertPgBigInt(
              BigInt(args.amountMinor),
              "amountMinor",
            ).toString(10),
            currency: normalizeCurrency(args.currency),
            cadence: args.cadence,
            ...(args.anchorDay !== undefined ? { anchorDay: args.anchorDay } : {}),
            ...(args.anchorMonth !== undefined
              ? { anchorMonth: args.anchorMonth }
              : {}),
            nextDueOn: assertIsoDay(args.nextDueOn),
            status: args.status ?? "active",
            notes: args.notes ?? null,
            split: enrichedSplitPayload,
            scopeVisibility: storageScope.visibility,
            targetVisibility: storageScope.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async executeInTx(
        tx,
        ctx,
        row,
        merged,
        _effectiveTitle,
        _effectiveTargetVisibility,
        _prepared,
        options,
      ) {
        const effectiveAmountMinor = assertPgBigInt(
          BigInt(String(merged.amountMinor ?? "0")),
          "amountMinor",
        );
        const normalizedSplit = normalizeSplitConfigForUpsert(merged.split);
        if (normalizedSplit !== null) {
          if (!(await enabled(tx, "personal_loans"))) {
            throw new ForbiddenError(
              "Module 'personal_loans' is disabled for this workspace",
              { code: "MODULE_DISABLED" },
            );
          }
          const explicitPartyIds = normalizedSplit.participants
            .map((p) => p.partyId)
            .filter((id): id is Id => typeof id === "string");
          const partyAliasById = await resolveLocalPartiesInScope(
            tx,
            explicitPartyIds,
            row.scope_id,
          );
          const computedSplit = computeSubscriptionSplitShares({
            totalMinor: effectiveAmountMinor,
            splitMode: normalizedSplit.splitMode,
            ownerIncluded: normalizedSplit.ownerIncluded ?? true,
            ownerShareWeight: normalizedSplit.ownerShareWeight ?? null,
            participants: normalizedSplit.participants.map((p, idx) => ({
              partyId:
                p.partyId ??
                `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
              partyAlias:
                (p.partyId
                  ? partyAliasById.get(p.partyId.trim().toLowerCase())
                  : undefined) ??
                p.partyAlias?.trim() ??
                `Participant ${idx + 1}`,
              exactMinor:
                p.exactMinor !== undefined
                  ? assertPgBigInt(BigInt(p.exactMinor), "exactMinor")
                  : null,
              shareWeight: p.shareWeight ?? null,
            })),
          });
          if (computedSplit.shares.some((s) => s.amountMinor <= 0n)) {
            throw new ValidationError(
              "Subscription amount is too small to allocate a positive share to every participant",
              { code: "SPLIT_SHARE_ZERO" },
            );
          }
        }

        let paymentMethodId: Id;
        let autoCreatedPaymentMethodId: Id | null = null;

        if (
          typeof merged.paymentMethodId === "string" &&
          isUuid(merged.paymentMethodId)
        ) {
          const pmRes = await tx.client.query<{
            id: string;
            scope_id: string;
            archived_at: Date | string | null;
          }>(
            `SELECT id, scope_id, archived_at
             FROM public.payment_methods
             WHERE id = $1::uuid
             LIMIT 1`,
            [merged.paymentMethodId],
          );
          const pm = pmRes.rows[0];
          if (!pm) {
            throw new NotFoundError("Payment method not found in active scope", {
              code: "NOT_FOUND",
            });
          }
          if (pm.scope_id !== row.scope_id) {
            throw new ValidationError(
              "Payment method does not belong to the target proposal scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
          if (pm.archived_at !== null) {
            throw new ConflictError("Cannot use an archived payment method", {
              code: "PAYMENT_METHOD_ARCHIVED",
            });
          }
          paymentMethodId = pm.id;
        } else if (
          typeof merged.accountId === "string" &&
          isUuid(merged.accountId)
        ) {
          const acc = await loadAccountDtoById(tx, merged.accountId);
          if (acc.scopeId !== row.scope_id) {
            throw new ValidationError(
              "Account does not belong to the target proposal scope",
              { code: "SCOPE_MISMATCH" },
            );
          }
          if (acc.archivedAt !== null) {
            throw new ConflictError("Cannot use an archived account", {
              code: "ACCOUNT_ARCHIVED",
            });
          }

          // Serialize auto standing-order lookup/creation per account to prevent concurrent duplicates
          await tx.client.query(
            `SELECT pg_catalog.pg_advisory_xact_lock(
               pg_catalog.hashtextextended('tresorium:auto_standing_order:' || $1::text, 0)
             )`,
            [acc.id.toLowerCase()],
          );

          const existingPmRes = await tx.client.query<{ id: string }>(
            `SELECT id
             FROM public.payment_methods
             WHERE workspace_id = $1::uuid
               AND scope_id = $2::uuid
               AND account_id = $3::uuid
               AND kind = 'standing_order'
               AND archived_at IS NULL
             ORDER BY created_at ASC, id ASC
             LIMIT 1`,
            [row.workspace_id, row.scope_id, acc.id],
          );
          if (existingPmRes.rows[0]) {
            paymentMethodId = existingPmRes.rows[0].id;
          } else {
            const basePayload = asPlainRecord(row.payload_json) ?? {};
            const accountChanged =
              typeof basePayload.accountId === "string" &&
              basePayload.accountId !== acc.id;
            const label =
              !accountChanged &&
              typeof merged.autoStandingOrderLabel === "string" &&
              merged.autoStandingOrderLabel.trim().length > 0
                ? merged.autoStandingOrderLabel.trim()
                : makeStandingOrderLabel(acc.name);
            paymentMethodId = await saveMethod(tx, {
              label,
              accountId: acc.id,
              kind: "standing_order",
              ownerId: ctx.user_id,
            });
            autoCreatedPaymentMethodId = paymentMethodId;
          }
        } else {
          throw new ValidationError(
            "Either paymentMethodId or accountId is required",
            { code: "AI_PROPOSAL_INVALID" },
          );
        }

        const auditOpts = {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        };

        const createdSub = await createSubscription(
          tx,
          {
            paymentMethodId,
            payee: String(merged.payee ?? "").trim(),
            ...(typeof merged.label === "string" && merged.label.trim().length > 0
              ? { label: merged.label.trim() }
              : {}),
            amountMinor: assertPgBigInt(
              BigInt(String(merged.amountMinor ?? "0")),
              "amountMinor",
            ),
            currency: normalizeCurrency(String(merged.currency ?? "")),
            cadence: merged.cadence as SubscriptionCadence,
            ...(typeof merged.anchorDay === "number"
              ? { anchorDay: merged.anchorDay }
              : {}),
            ...(merged.anchorMonth !== undefined
              ? { anchorMonth: merged.anchorMonth as number | null }
              : {}),
            nextDueOn: assertIsoDay(String(merged.nextDueOn ?? "")),
            status: merged.status === "paused" ? "paused" : "active",
            notes:
              typeof merged.notes === "string" ? merged.notes.trim() : null,
          },
          auditOpts,
        );

        let subscriptionSplitId: Id | null = null;
        let splitParticipantsCount = 0;
        if (normalizedSplit !== null) {
          const splitDto = await upsertSubscriptionSplit(
            tx,
            ctx,
            createdSub.id,
            normalizedSplit,
            auditOpts,
          );
          subscriptionSplitId = splitDto.id;
          splitParticipantsCount = splitDto.participants.length;
        }

        return {
          appliedResourceId: createdSub.id,
          appliedResourceKind: "subscription",
          appliedScopeId: createdSub.scopeId,
          appliedSummary: {
            subscriptionId: createdSub.id,
            paymentMethodId: createdSub.paymentMethodId,
            autoCreatedPaymentMethodId,
            subscriptionSplitId,
            splitParticipantsCount,
            amountMinor: createdSub.amountMinor,
            currency: createdSub.currency,
            cadence: createdSub.cadence,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 6. propose_subscription_update
    // -------------------------------------------------------------------------
    propose_subscription_update: {
      kind: "propose_subscription_update",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        const args = rawParsed as ProposeSubscriptionUpdateArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.payee) assertNoCardSecretsInText(args.payee, "payee");
        if (args.label) assertNoCardSecretsInText(args.label, "label");
        if (args.notes) assertNoCardSecretsInText(args.notes, "notes");

        const existing = await loadSubscriptionDtoById(tx, args.subscriptionId);
        assertCallerViewMatchesVisibility(
          callerView,
          existing.visibility,
          "Subscription",
        );
        if (
          args.expectedRevision !== undefined &&
          BigInt(args.expectedRevision) !== BigInt(existing.revision)
        ) {
          throw new ConflictError("Subscription was modified concurrently", {
            code: "REVISION_CONFLICT",
            details: {
              expectedRevision: args.expectedRevision,
              currentRevision: existing.revision,
            },
          });
        }

        if (args.paymentMethodId !== undefined) {
          await assertSameScopeOptionalFk(
            tx,
            "payment_methods",
            args.paymentMethodId,
            existing.scopeId,
            "Payment method",
            { rejectArchived: true },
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
          label: existing.label,
          amountMinor: existing.amountMinor,
          currency: existing.currency,
          cadence: existing.cadence,
          nextDueOn: existing.nextDueOn,
          status: existing.status,
          paymentMethodId: existing.paymentMethodId,
          notes: existing.notes,
        };

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            subscriptionId: existing.id,
            expectedRevision: existing.revision,
            before,
            ...(args.paymentMethodId !== undefined
              ? { paymentMethodId: args.paymentMethodId }
              : {}),
            ...(args.payee !== undefined ? { payee: args.payee.trim() } : {}),
            ...(args.label !== undefined ? { label: args.label.trim() } : {}),
            ...(args.amountMinor !== undefined
              ? {
                  amountMinor: assertPgBigInt(
                    BigInt(args.amountMinor),
                    "amountMinor",
                  ).toString(10),
                }
              : {}),
            ...(args.currency !== undefined
              ? { currency: normalizeCurrency(args.currency) }
              : {}),
            ...(args.cadence !== undefined ? { cadence: args.cadence } : {}),
            ...(args.anchorDay !== undefined
              ? { anchorDay: args.anchorDay }
              : {}),
            ...(args.anchorMonth !== undefined
              ? { anchorMonth: args.anchorMonth }
              : {}),
            ...(args.nextDueOn !== undefined
              ? { nextDueOn: assertIsoDay(args.nextDueOn) }
              : {}),
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.notes !== undefined ? { notes: args.notes } : {}),
            scopeVisibility: existing.visibility,
            targetVisibility: existing.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async executeInTx(
        tx,
        _ctx,
        _row,
        merged,
        _effectiveTitle,
        _effectiveTargetVisibility,
        _prepared,
        options,
      ) {
        const subscriptionId =
          typeof merged.subscriptionId === "string" ? merged.subscriptionId : "";
        const expectedRevision = assertPgBigInt(
          BigInt(String(merged.expectedRevision ?? "0")),
          "expectedRevision",
        );

        const updated = await updateSubscription(
          tx,
          subscriptionId,
          {
            expectedRevision,
            ...(typeof merged.paymentMethodId === "string"
              ? { paymentMethodId: merged.paymentMethodId }
              : {}),
            ...(typeof merged.payee === "string"
              ? { payee: merged.payee.trim() }
              : {}),
            ...(typeof merged.label === "string"
              ? { label: merged.label.trim() }
              : {}),
            ...(typeof merged.amountMinor === "string"
              ? {
                  amountMinor: assertPgBigInt(
                    BigInt(merged.amountMinor),
                    "amountMinor",
                  ),
                }
              : {}),
            ...(typeof merged.currency === "string"
              ? { currency: normalizeCurrency(merged.currency) }
              : {}),
            ...(typeof merged.cadence === "string"
              ? { cadence: merged.cadence as SubscriptionCadence }
              : {}),
            ...(typeof merged.anchorDay === "number"
              ? { anchorDay: merged.anchorDay }
              : {}),
            ...(merged.anchorMonth !== undefined
              ? { anchorMonth: merged.anchorMonth as number | null }
              : {}),
            ...(typeof merged.nextDueOn === "string"
              ? { nextDueOn: assertIsoDay(merged.nextDueOn) }
              : {}),
            ...(typeof merged.status === "string"
              ? { status: merged.status as SubscriptionStatus }
              : {}),
            ...(merged.notes !== undefined
              ? {
                  notes:
                    typeof merged.notes === "string"
                      ? merged.notes.trim()
                      : null,
                }
              : {}),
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
          appliedResourceId: updated.id,
          appliedResourceKind: "subscription",
          appliedScopeId: updated.scopeId,
          appliedSummary: {
            subscriptionId: updated.id,
            status: updated.status,
            amountMinor: updated.amountMinor,
            currency: updated.currency,
            revision: updated.revision,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 7. propose_contract
    // -------------------------------------------------------------------------
    propose_contract: {
      kind: "propose_contract",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as ProposeContractArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.name, "name");
        if (args.provider) assertNoCardSecretsInText(args.provider, "provider");
        if (args.policyNumber) {
          assertNoCardSecretsInText(args.policyNumber, "policyNumber");
        }
        if (args.notes) assertNoCardSecretsInText(args.notes, "notes");

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE2_ACTION_METADATA.propose_contract.allowVisibilityOverride,
            args.scopeVisibility,
            "private",
          );

        if (args.accountId) {
          await assertSameScopeOptionalFk(
            tx,
            "accounts",
            args.accountId,
            targetScope.scope_id,
            "Account",
          );
        }
        if (args.assetId) {
          await assertSameScopeOptionalFk(
            tx,
            "properties",
            args.assetId,
            targetScope.scope_id,
            "Asset",
          );
        }
        if (args.subscriptionId) {
          await assertSameScopeOptionalFk(
            tx,
            "subscriptions",
            args.subscriptionId,
            targetScope.scope_id,
            "Subscription",
          );
        }

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            name: args.name.trim(),
            provider: args.provider ?? null,
            policyNumber: args.policyNumber ?? null,
            kind: args.kind,
            startsOn: assertIsoDay(args.startsOn),
            endsOn: args.endsOn ? assertIsoDay(args.endsOn) : null,
            autoRenew: args.autoRenew ?? false,
            renewalMinor: args.renewalMinor ?? null,
            renewalCurrency: args.renewalCurrency
              ? normalizeCurrency(args.renewalCurrency)
              : null,
            noticeOpens: args.noticeOpens
              ? assertIsoDay(args.noticeOpens)
              : null,
            noticeCount: args.noticeCount ?? null,
            noticeUnit: args.noticeUnit ?? "manual",
            noticeOverride: args.noticeOverride
              ? assertIsoDay(args.noticeOverride)
              : null,
            decision: args.decision ?? "undecided",
            accountId: args.accountId ?? null,
            assetId: args.assetId ?? null,
            subscriptionId: args.subscriptionId ?? null,
            notes: args.notes ?? null,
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
        const execScope = await resolveTargetScope(
          tx,
          ctx,
          effectiveTargetVisibility,
        );
        const createInput: CreateContractBodyDto = {
          visibility: execScope.visibility,
          name: String(merged.name ?? "").trim(),
          provider:
            typeof merged.provider === "string" ? merged.provider.trim() : null,
          policyNumber:
            typeof merged.policyNumber === "string"
              ? merged.policyNumber.trim()
              : null,
          kind: merged.kind as CreateContractBodyDto["kind"],
          startsOn: assertIsoDay(String(merged.startsOn ?? "")),
          endsOn:
            typeof merged.endsOn === "string"
              ? assertIsoDay(merged.endsOn)
              : null,
          autoRenew: Boolean(merged.autoRenew ?? false),
          renewalMinor:
            typeof merged.renewalMinor === "string"
              ? merged.renewalMinor
              : null,
          renewalCurrency:
            typeof merged.renewalCurrency === "string"
              ? normalizeCurrency(merged.renewalCurrency)
              : null,
          noticeOpens:
            typeof merged.noticeOpens === "string"
              ? assertIsoDay(merged.noticeOpens)
              : null,
          noticeCount:
            typeof merged.noticeCount === "number" ? merged.noticeCount : null,
          noticeUnit: (merged.noticeUnit ??
            "manual") as CreateContractBodyDto["noticeUnit"],
          noticeOverride:
            typeof merged.noticeOverride === "string"
              ? assertIsoDay(merged.noticeOverride)
              : null,
          decision: (merged.decision ??
            "undecided") as CreateContractBodyDto["decision"],
          accountId:
            typeof merged.accountId === "string" ? merged.accountId : null,
          assetId: typeof merged.assetId === "string" ? merged.assetId : null,
          subscriptionId:
            typeof merged.subscriptionId === "string"
              ? merged.subscriptionId
              : null,
          notes: typeof merged.notes === "string" ? merged.notes.trim() : null,
        };

        const created = await createContract(tx, ctx, createInput, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        });
        return {
          appliedResourceId: created.id,
          appliedResourceKind: "contract",
          appliedScopeId: created.scopeId,
          appliedSummary: {
            contractId: created.id,
            name: created.name,
            kind: created.kind,
            decision: created.decision,
            visibility: created.visibility,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 8. propose_contract_update
    // -------------------------------------------------------------------------
    propose_contract_update: {
      kind: "propose_contract_update",
      async validateAndNormalize(tx, _ctx, callerView, rawParsed) {
        const args = rawParsed as ProposeContractUpdateArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.name) assertNoCardSecretsInText(args.name, "name");
        if (args.provider) assertNoCardSecretsInText(args.provider, "provider");
        if (args.policyNumber) {
          assertNoCardSecretsInText(args.policyNumber, "policyNumber");
        }
        if (args.notes) assertNoCardSecretsInText(args.notes, "notes");

        const res = await tx.client.query<{
          id: string;
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: Visibility;
          name: string;
          provider: string | null;
          decision: string;
          ends_on: string | null;
          auto_renew: boolean;
          renewal_minor: string | null;
          renewal_currency: string | null;
          archived_at: Date | string | null;
          revision: string;
        }>(
          `SELECT
             id, workspace_id, scope_id, owner_user_id, visibility,
             name, provider, decision, ends_on::text AS ends_on, auto_renew,
             renewal_minor::text AS renewal_minor, renewal_currency,
             archived_at, revision::text AS revision
           FROM public.contracts
           WHERE id = $1::uuid
           LIMIT 1`,
          [args.contractId],
        );
        const existing = res.rows[0];
        if (!existing) {
          throw new NotFoundError("Contract not found in active scope", {
            code: "NOT_FOUND",
          });
        }
        assertCallerViewMatchesVisibility(
          callerView,
          existing.visibility,
          "Contract",
        );
        if (
          args.expectedRevision !== undefined &&
          BigInt(args.expectedRevision) !== BigInt(existing.revision)
        ) {
          throw new ConflictError(
            "Contract revision mismatch; reload and retry",
            {
              code: "REVISION_CONFLICT",
              details: {
                expectedRevision: args.expectedRevision,
                currentRevision: existing.revision,
              },
            },
          );
        }

        const storageScope: Scope = {
          workspace_id: existing.workspace_id,
          scope_id: existing.scope_id,
          owner_user_id: existing.owner_user_id,
          visibility: existing.visibility,
        };

        const before = {
          name: existing.name,
          provider: existing.provider,
          decision: existing.decision,
          endsOn: existing.ends_on ? existing.ends_on.slice(0, 10) : null,
          autoRenew: Boolean(existing.auto_renew),
          renewalMinor: existing.renewal_minor,
          renewalCurrency: existing.renewal_currency,
          archived: existing.archived_at !== null,
        };

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            contractId: existing.id,
            expectedRevision: existing.revision,
            before,
            ...(args.name !== undefined ? { name: args.name.trim() } : {}),
            ...(args.provider !== undefined ? { provider: args.provider } : {}),
            ...(args.policyNumber !== undefined
              ? { policyNumber: args.policyNumber }
              : {}),
            ...(args.kind !== undefined ? { kind: args.kind } : {}),
            ...(args.startsOn !== undefined
              ? { startsOn: assertIsoDay(args.startsOn) }
              : {}),
            ...(args.endsOn !== undefined
              ? { endsOn: args.endsOn ? assertIsoDay(args.endsOn) : null }
              : {}),
            ...(args.autoRenew !== undefined
              ? { autoRenew: args.autoRenew }
              : {}),
            ...(args.renewalMinor !== undefined
              ? { renewalMinor: args.renewalMinor }
              : {}),
            ...(args.renewalCurrency !== undefined
              ? {
                  renewalCurrency: args.renewalCurrency
                    ? normalizeCurrency(args.renewalCurrency)
                    : null,
                }
              : {}),
            ...(args.noticeOpens !== undefined
              ? {
                  noticeOpens: args.noticeOpens
                    ? assertIsoDay(args.noticeOpens)
                    : null,
                }
              : {}),
            ...(args.noticeCount !== undefined
              ? { noticeCount: args.noticeCount }
              : {}),
            ...(args.noticeUnit !== undefined
              ? { noticeUnit: args.noticeUnit }
              : {}),
            ...(args.noticeOverride !== undefined
              ? {
                  noticeOverride: args.noticeOverride
                    ? assertIsoDay(args.noticeOverride)
                    : null,
                }
              : {}),
            ...(args.noticeSentOn !== undefined
              ? {
                  noticeSentOn: args.noticeSentOn
                    ? assertIsoDay(args.noticeSentOn)
                    : null,
                }
              : {}),
            ...(args.noticeConfirmedOn !== undefined
              ? {
                  noticeConfirmedOn: args.noticeConfirmedOn
                    ? assertIsoDay(args.noticeConfirmedOn)
                    : null,
                }
              : {}),
            ...(args.decision !== undefined ? { decision: args.decision } : {}),
            ...(args.notes !== undefined ? { notes: args.notes } : {}),
            ...(args.archived !== undefined ? { archived: args.archived } : {}),
            scopeVisibility: existing.visibility,
            targetVisibility: existing.visibility,
            allowVisibilityOverride: false,
          },
        };
      },

      async executeInTx(
        tx,
        _ctx,
        _row,
        merged,
        _effectiveTitle,
        _effectiveTargetVisibility,
        _prepared,
        options,
      ) {
        const contractId =
          typeof merged.contractId === "string" ? merged.contractId : "";
        const expectedRevision = assertPgBigInt(
          BigInt(String(merged.expectedRevision ?? "0")),
          "expectedRevision",
        ).toString(10);

        const patch: UpdateContractBodyDto = {
          expectedRevision,
          ...(typeof merged.name === "string"
            ? { name: merged.name.trim() }
            : {}),
          ...(merged.provider !== undefined
            ? {
                provider:
                  typeof merged.provider === "string"
                    ? merged.provider.trim()
                    : null,
              }
            : {}),
          ...(merged.policyNumber !== undefined
            ? {
                policyNumber:
                  typeof merged.policyNumber === "string"
                    ? merged.policyNumber.trim()
                    : null,
              }
            : {}),
          ...(typeof merged.kind === "string"
            ? { kind: merged.kind as UpdateContractBodyDto["kind"] }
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
          ...(typeof merged.autoRenew === "boolean"
            ? { autoRenew: merged.autoRenew }
            : {}),
          ...(merged.renewalMinor !== undefined
            ? {
                renewalMinor:
                  typeof merged.renewalMinor === "string"
                    ? merged.renewalMinor
                    : null,
              }
            : {}),
          ...(merged.renewalCurrency !== undefined
            ? {
                renewalCurrency:
                  typeof merged.renewalCurrency === "string"
                    ? normalizeCurrency(merged.renewalCurrency)
                    : null,
              }
            : {}),
          ...(merged.noticeOpens !== undefined
            ? {
                noticeOpens:
                  typeof merged.noticeOpens === "string"
                    ? assertIsoDay(merged.noticeOpens)
                    : null,
              }
            : {}),
          ...(merged.noticeCount !== undefined
            ? { noticeCount: merged.noticeCount as number | null }
            : {}),
          ...(typeof merged.noticeUnit === "string"
            ? {
                noticeUnit:
                  merged.noticeUnit as UpdateContractBodyDto["noticeUnit"],
              }
            : {}),
          ...(merged.noticeOverride !== undefined
            ? {
                noticeOverride:
                  typeof merged.noticeOverride === "string"
                    ? assertIsoDay(merged.noticeOverride)
                    : null,
              }
            : {}),
          ...(merged.noticeSentOn !== undefined
            ? {
                noticeSentOn:
                  typeof merged.noticeSentOn === "string"
                    ? assertIsoDay(merged.noticeSentOn)
                    : null,
              }
            : {}),
          ...(merged.noticeConfirmedOn !== undefined
            ? {
                noticeConfirmedOn:
                  typeof merged.noticeConfirmedOn === "string"
                    ? assertIsoDay(merged.noticeConfirmedOn)
                    : null,
              }
            : {}),
          ...(typeof merged.decision === "string"
            ? { decision: merged.decision as UpdateContractBodyDto["decision"] }
            : {}),
          ...(merged.notes !== undefined
            ? {
                notes:
                  typeof merged.notes === "string" ? merged.notes.trim() : null,
              }
            : {}),
          ...(typeof merged.archived === "boolean"
            ? { archived: merged.archived }
            : {}),
        };

        const updated = await updateContract(tx, contractId, patch, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        });
        return {
          appliedResourceId: updated.id,
          appliedResourceKind: "contract",
          appliedScopeId: updated.scopeId,
          appliedSummary: {
            contractId: updated.id,
            name: updated.name,
            decision: updated.decision,
            revision: updated.revision,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 9. propose_project
    // -------------------------------------------------------------------------
    propose_project: {
      kind: "propose_project",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as ProposeProjectArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        assertNoCardSecretsInText(args.name, "name");

        const { storageScope, targetScope, allowVisibilityOverride } =
          await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE2_ACTION_METADATA.propose_project.allowVisibilityOverride,
            args.scopeVisibility,
            "private",
          );

        if (args.assetId) {
          await assertSameScopeOptionalFk(
            tx,
            "properties",
            args.assetId,
            targetScope.scope_id,
            "Asset",
          );
        }

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            name: args.name.trim(),
            icon: args.icon ?? null,
            color: args.color ?? null,
            startsOn: args.startsOn ? assertIsoDay(args.startsOn) : null,
            endsOn: args.endsOn ? assertIsoDay(args.endsOn) : null,
            currency: normalizeCurrency(args.currency),
            budgetMinor: assertPgBigInt(
              BigInt(args.budgetMinor),
              "budgetMinor",
            ).toString(10),
            status: args.status ?? "planned",
            assetId: args.assetId ?? null,
            excludeTypical: args.excludeTypical ?? false,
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
        const execScope = await resolveTargetScope(
          tx,
          ctx,
          effectiveTargetVisibility,
        );
        const createInput: CreateProjectBodyDto = {
          visibility: execScope.visibility,
          name: String(merged.name ?? "").trim(),
          icon: typeof merged.icon === "string" ? merged.icon.trim() : null,
          color: typeof merged.color === "string" ? merged.color.trim() : null,
          startsOn:
            typeof merged.startsOn === "string"
              ? assertIsoDay(merged.startsOn)
              : null,
          endsOn:
            typeof merged.endsOn === "string"
              ? assertIsoDay(merged.endsOn)
              : null,
          currency: normalizeCurrency(String(merged.currency ?? "")),
          budgetMinor: assertPgBigInt(
            BigInt(String(merged.budgetMinor ?? "0")),
            "budgetMinor",
          ).toString(10),
          status: (merged.status ?? "planned") as CreateProjectBodyDto["status"],
          assetId: typeof merged.assetId === "string" ? merged.assetId : null,
          excludeTypical: Boolean(merged.excludeTypical ?? false),
        };
        const created = await createProject(tx, ctx, createInput, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        });
        return {
          appliedResourceId: created.id,
          appliedResourceKind: "project",
          appliedScopeId: created.scopeId,
          appliedSummary: {
            projectId: created.id,
            name: created.name,
            status: created.status,
            budgetMinor: created.budgetMinor,
            currency: created.currency,
            visibility: created.visibility,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 10. propose_personal_loan (IOU + multi-party shared expense split)
    // -------------------------------------------------------------------------
    propose_personal_loan: {
      kind: "propose_personal_loan",
      async validateAndNormalize(tx, ctx, callerView, rawParsed, { workspaceMeta }) {
        const args = rawParsed as ProposePersonalLoanArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.partyAlias) {
          assertNoCardSecretsInText(args.partyAlias, "partyAlias");
        }
        if (args.note) assertNoCardSecretsInText(args.note, "note");

        let storageScope: Scope;
        let targetScope: Scope;
        let allowVisibilityOverride: boolean;
        let currency: string;
        let occurredOn: Day;
        let sourceAmountMinor: string | null = null;

        if (args.transactionId) {
          const txCheckRes = await tx.client.query<{
            id: string;
            workspace_id: string;
            scope_id: string;
            owner_user_id: string;
            visibility: Visibility;
            booked_on: string;
            amount_minor: string;
            currency: string;
            status: string;
            voided_at: Date | string | null;
            posting_kind: string;
          }>(
            `SELECT
               id, workspace_id, scope_id, owner_user_id, visibility,
               booked_on::text AS booked_on,
               amount_minor::text AS amount_minor,
               currency, status, voided_at, posting_kind
             FROM public.transactions
             WHERE id = $1::uuid
             LIMIT 1`,
            [args.transactionId],
          );
          const linkedTx = txCheckRes.rows[0];
          if (!linkedTx) {
            throw new NotFoundError("Transaction not found in active scope", {
              code: "TRANSACTION_NOT_FOUND",
            });
          }
          if (linkedTx.status !== "posted" || linkedTx.voided_at !== null) {
            throw new ConflictError(
              "Cannot link personal loan to a voided or unposted transaction",
              { code: "TRANSACTION_VOIDED" },
            );
          }
          if (linkedTx.posting_kind === "balance_adjustment") {
            throw new ValidationError(
              "Cannot link personal loan to a balance_adjustment transaction",
              { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
            );
          }
          assertCallerViewMatchesVisibility(
            callerView,
            linkedTx.visibility,
            "Transaction",
          );
          targetScope = {
            workspace_id: linkedTx.workspace_id,
            scope_id: linkedTx.scope_id,
            owner_user_id: linkedTx.owner_user_id,
            visibility: linkedTx.visibility,
          };
          storageScope = targetScope;
          allowVisibilityOverride = false;
          currency = normalizeCurrency(linkedTx.currency);
          occurredOn = args.occurredOn
            ? assertIsoDay(args.occurredOn)
            : assertIsoDay(String(linkedTx.booked_on).slice(0, 10));

          let rawSourceMinor = assertPgBigInt(
            BigInt(linkedTx.amount_minor),
            "transactions.amount_minor",
          );
          if (args.splitId) {
            const splitRes = await tx.client.query<{
              id: string;
              transaction_id: string;
              amount_minor: string;
            }>(
              `SELECT id, transaction_id, amount_minor::text AS amount_minor
               FROM public.splits
               WHERE workspace_id = $1::uuid
                 AND scope_id = $2::uuid
                 AND id = $3::uuid
               LIMIT 1`,
              [targetScope.workspace_id, targetScope.scope_id, args.splitId],
            );
            const splitRow = splitRes.rows[0];
            if (!splitRow) {
              throw new NotFoundError("Split not found in active scope", {
                code: "SPLIT_NOT_FOUND",
              });
            }
            if (splitRow.transaction_id !== linkedTx.id) {
              throw new ValidationError(
                "splitId does not belong to the specified transactionId",
                { code: "INVALID_SPLIT_TRANSACTION" },
              );
            }
            rawSourceMinor = assertPgBigInt(
              BigInt(splitRow.amount_minor),
              "splits.amount_minor",
            );
          }

          if (
            (args.kind === "expense" || args.kind === "lent") &&
            rawSourceMinor >= 0n
          ) {
            throw new ValidationError(
              `Personal loan kind "${args.kind}" requires a negative (outflow) transaction or split`,
              { code: "PERSONAL_LOAN_SIGN_MISMATCH" },
            );
          }
          if (args.kind === "borrowed" && rawSourceMinor <= 0n) {
            throw new ValidationError(
              'Personal loan kind "borrowed" requires a positive (inflow) transaction or split',
              { code: "PERSONAL_LOAN_SIGN_MISMATCH" },
            );
          }

          const absLinked =
            rawSourceMinor < 0n ? -rawSourceMinor : rawSourceMinor;
          sourceAmountMinor = absLinked.toString(10);
        } else {
          const resolved = await helpers.resolveCreateStorageAndTargetScope(
            tx,
            ctx,
            callerView,
            WAVE2_ACTION_METADATA.propose_personal_loan.allowVisibilityOverride,
            args.scopeVisibility,
            "private",
          );
          storageScope = resolved.storageScope;
          targetScope = resolved.targetScope;
          allowVisibilityOverride = resolved.allowVisibilityOverride;
          currency = args.currency
            ? normalizeCurrency(args.currency)
            : workspaceMeta.baseCurrency;
          occurredOn = args.occurredOn
            ? assertIsoDay(args.occurredOn)
            : getTodayInTimeZone(workspaceMeta.timezone);
        }

        const explicitPartyIds: Id[] = [];
        if (args.partyId) explicitPartyIds.push(args.partyId);
        for (const p of args.participants ?? []) {
          if (p.partyId) explicitPartyIds.push(p.partyId);
        }
        const partyAliasById = await resolveLocalPartiesInScope(
          tx,
          explicitPartyIds,
          targetScope.scope_id,
        );

        const canonicalTopAlias = validatePersonalLoanCounterpartyPair(
          args.partyId,
          args.partyAlias,
          partyAliasById,
          "",
        );

        const canonicalParticipants = args.participants?.map((p, idx) => {
          const canonicalAlias = validatePersonalLoanCounterpartyPair(
            p.partyId,
            p.partyAlias,
            partyAliasById,
            `participants[${idx}].`,
          );
          return {
            ...p,
            ...(canonicalAlias !== undefined
              ? { partyAlias: canonicalAlias }
              : {}),
          };
        });

        validatePersonalLoanSplitPayload(
          {
            kind: args.kind,
            ...(args.principalMinor !== undefined
              ? { principalMinor: args.principalMinor }
              : {}),
            ...(args.splitMode !== undefined ? { splitMode: args.splitMode } : {}),
            ...(args.totalMinor !== undefined
              ? { totalMinor: args.totalMinor }
              : {}),
            ...(args.includeOwnShare !== undefined
              ? { includeOwnShare: args.includeOwnShare }
              : {}),
            ...(args.ownWeight !== undefined ? { ownWeight: args.ownWeight } : {}),
            ...(args.ownExactMinor !== undefined
              ? { ownExactMinor: args.ownExactMinor }
              : {}),
            ...(canonicalParticipants !== undefined
              ? { participants: canonicalParticipants }
              : {}),
          },
          sourceAmountMinor !== null ? BigInt(sourceAmountMinor) : null,
        );

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope,
          stagedDocumentId: null,
          payloadJson: {
            kind: args.kind,
            ...(args.partyId !== undefined ? { partyId: args.partyId } : {}),
            ...(canonicalTopAlias !== undefined
              ? { partyAlias: canonicalTopAlias }
              : {}),
            ...(args.principalMinor !== undefined
              ? { principalMinor: args.principalMinor }
              : {}),
            ...(args.ownMinor !== undefined ? { ownMinor: args.ownMinor } : {}),
            currency,
            dueOn: args.dueOn ? assertIsoDay(args.dueOn) : null,
            occurredOn,
            transactionId: args.transactionId ?? null,
            splitId: args.splitId ?? null,
            sourceAmountMinor,
            note: args.note ?? null,
            ...(args.splitMode !== undefined ? { splitMode: args.splitMode } : {}),
            ...(args.totalMinor !== undefined
              ? { totalMinor: args.totalMinor }
              : {}),
            ...(args.includeOwnShare !== undefined
              ? { includeOwnShare: args.includeOwnShare }
              : {}),
            ...(args.ownWeight !== undefined ? { ownWeight: args.ownWeight } : {}),
            ...(args.ownExactMinor !== undefined
              ? { ownExactMinor: args.ownExactMinor }
              : {}),
            ...(canonicalParticipants !== undefined
              ? { participants: canonicalParticipants }
              : {}),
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
        const execScope = await resolveTargetScope(
          tx,
          ctx,
          effectiveTargetVisibility,
        );

        const execPartyIds: Id[] = [];
        if (typeof merged.partyId === "string" && merged.partyId.length > 0) {
          execPartyIds.push(merged.partyId);
        }
        if (Array.isArray(merged.participants)) {
          for (const rawPart of merged.participants) {
            const p = asPlainRecord(rawPart);
            if (p && typeof p.partyId === "string" && p.partyId.length > 0) {
              execPartyIds.push(p.partyId);
            }
          }
        }
        const execPartyAliasById = await resolveLocalPartiesInScope(
          tx,
          execPartyIds,
          execScope.scope_id,
        );

        const canonicalTopAlias = validatePersonalLoanCounterpartyPair(
          typeof merged.partyId === "string" ? merged.partyId : undefined,
          typeof merged.partyAlias === "string" ? merged.partyAlias : undefined,
          execPartyAliasById,
          "",
        );

        let canonicalParticipants:
          | CreatePersonalLoanBodyDto["participants"]
          | undefined;
        if (Array.isArray(merged.participants)) {
          canonicalParticipants = merged.participants.map((rawPart, idx) => {
            const p = asPlainRecord(rawPart) ?? {};
            const pId =
              typeof p.partyId === "string" && p.partyId.length > 0
                ? p.partyId
                : undefined;
            const pAlias =
              typeof p.partyAlias === "string" && p.partyAlias.trim().length > 0
                ? p.partyAlias.trim()
                : undefined;
            const validatedAlias = validatePersonalLoanCounterpartyPair(
              pId,
              pAlias,
              execPartyAliasById,
              `participants[${idx}].`,
            );
            return {
              ...(p as Record<string, unknown>),
              ...(pId ? { partyId: pId } : {}),
              ...(validatedAlias !== undefined
                ? { partyAlias: validatedAlias }
                : {}),
            } as NonNullable<CreatePersonalLoanBodyDto["participants"]>[number];
          });
        }

        const sourceAmt =
          typeof merged.sourceAmountMinor === "string" &&
          POSITIVE_INT_RE.test(merged.sourceAmountMinor.trim())
            ? BigInt(merged.sourceAmountMinor.trim())
            : null;
        validatePersonalLoanSplitPayload(
          {
            ...merged,
            ...(canonicalParticipants !== undefined
              ? { participants: canonicalParticipants }
              : {}),
          },
          sourceAmt,
        );

        const createInput: CreatePersonalLoanBodyDto = {
          visibility: execScope.visibility,
          kind: merged.kind as CreatePersonalLoanBodyDto["kind"],
          ...(typeof merged.partyId === "string"
            ? { partyId: merged.partyId }
            : {}),
          ...(canonicalTopAlias !== undefined
            ? { partyAlias: canonicalTopAlias }
            : {}),
          ...(typeof merged.principalMinor === "string"
            ? { principalMinor: merged.principalMinor }
            : {}),
          ...(typeof merged.ownMinor === "string"
            ? { ownMinor: merged.ownMinor }
            : {}),
          ...(typeof merged.currency === "string"
            ? { currency: normalizeCurrency(merged.currency) }
            : {}),
          ...(merged.dueOn !== undefined
            ? {
                dueOn:
                  typeof merged.dueOn === "string"
                    ? assertIsoDay(merged.dueOn)
                    : null,
              }
            : {}),
          ...(typeof merged.occurredOn === "string"
            ? { occurredOn: assertIsoDay(merged.occurredOn) }
            : {}),
          ...(typeof merged.transactionId === "string"
            ? { transactionId: merged.transactionId }
            : {}),
          ...(typeof merged.splitId === "string"
            ? { splitId: merged.splitId }
            : {}),
          ...(merged.note !== undefined
            ? {
                note: typeof merged.note === "string" ? merged.note.trim() : null,
              }
            : {}),
          ...(typeof merged.splitMode === "string"
            ? {
                splitMode:
                  merged.splitMode as CreatePersonalLoanBodyDto["splitMode"],
              }
            : {}),
          ...(typeof merged.totalMinor === "string"
            ? { totalMinor: merged.totalMinor }
            : {}),
          ...(typeof merged.includeOwnShare === "boolean"
            ? { includeOwnShare: merged.includeOwnShare }
            : {}),
          ...(typeof merged.ownWeight === "string"
            ? { ownWeight: merged.ownWeight }
            : {}),
          ...(typeof merged.ownExactMinor === "string"
            ? { ownExactMinor: merged.ownExactMinor }
            : {}),
          ...(canonicalParticipants !== undefined
            ? { participants: canonicalParticipants }
            : {}),
        };

        const created = await createPersonalLoans(tx, ctx, createInput, {
          ...(options.auditDb ? { auditDb: options.auditDb } : {}),
          ...(options.auditEnabled !== undefined
            ? { auditEnabled: options.auditEnabled }
            : {}),
          auditIp: options.auditIp ?? null,
          auditUserAgent: options.auditUserAgent ?? null,
        });

        return {
          appliedResourceId: created.claims[0]?.id ?? null,
          appliedResourceKind: "personal_loan",
          appliedScopeId: execScope.scope_id,
          appliedSummary: {
            claimIds: created.claims.map((c) => c.id),
            claimsCreatedCount: created.claims.length,
            partiesCount: created.parties.length,
            kind: merged.kind,
            visibility: execScope.visibility,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 11. propose_household_settlement (strictly wraps settlements.share)
    // -------------------------------------------------------------------------
    propose_household_settlement: {
      kind: "propose_household_settlement",
      async validateAndNormalize(tx, ctx, callerView, rawParsed) {
        const args = rawParsed as ProposeHouseholdSettlementArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.label) assertNoCardSecretsInText(args.label, "label");
        assertCallerViewMatchesVisibility(
          callerView,
          "private",
          "Household settlement",
        );

        const privateScope = await resolveTargetScope(tx, ctx, "private");
        const txRes = await tx.client.query<{
          id: string;
          workspace_id: string;
          scope_id: string;
          owner_user_id: string;
          visibility: Visibility;
          booked_on: string;
          amount_minor: string;
          currency: string;
          payee: string;
          title: string;
          status: string;
          voided_at: Date | string | null;
          posting_kind: string;
        }>(
          `SELECT
             id, workspace_id, scope_id, owner_user_id, visibility,
             booked_on::text AS booked_on,
             amount_minor::text AS amount_minor,
             currency, payee, title, status, voided_at, posting_kind
           FROM public.transactions
           WHERE id = $1::uuid
           LIMIT 1`,
          [args.transactionId],
        );
        const sourceTx = txRes.rows[0];
        if (
          !sourceTx ||
          sourceTx.visibility !== "private" ||
          sourceTx.owner_user_id !== ctx.user_id ||
          sourceTx.scope_id !== privateScope.scope_id
        ) {
          throw new NotFoundError(
            "Private source transaction not found in caller scope",
            { code: "NOT_FOUND" },
          );
        }
        if (sourceTx.status !== "posted" || sourceTx.voided_at !== null) {
          throw new ConflictError(
            "Only posted non-voided private transactions can be shared",
            { code: "TRANSACTION_VOIDED" },
          );
        }
        if (sourceTx.posting_kind === "balance_adjustment") {
          throw new ValidationError(
            "Balance adjustment transactions cannot be shared as household settlements",
            { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
          );
        }

        const existingRes = await tx.client.query<{ id: string }>(
          `SELECT shared_settlement_id AS id
           FROM public.settlement_source_links
           WHERE workspace_id = $1::uuid
             AND scope_id = $2::uuid
             AND source_transaction_id = $3::uuid
           LIMIT 1`,
          [privateScope.workspace_id, privateScope.scope_id, sourceTx.id],
        );
        if (existingRes.rows[0]) {
          throw new ConflictError(
            "Transaction is already shared; republish or revoke the existing settlement snapshot",
            { code: "ALREADY_SHARED" },
          );
        }

        const sourceAmountMinor = assertPgBigInt(
          BigInt(sourceTx.amount_minor),
          "transactions.amount_minor",
        );
        let normalizedAmountMinor: string | null = null;
        if (args.amountMinor !== undefined) {
          normalizedAmountMinor = normalizeSharedSettlementAmountMinor(
            sourceAmountMinor,
            args.amountMinor,
          ).toString(10);
        }

        if (args.includeReceipt === true && args.sourceDocumentId) {
          const docRes = await tx.client.query<{ id: string }>(
            `SELECT id
             FROM public.documents
             WHERE id = $1::uuid
               AND workspace_id = $2::uuid
               AND scope_id = $3::uuid
               AND status = 'ready'
               AND deleted_at IS NULL
             LIMIT 1`,
            [
              args.sourceDocumentId,
              privateScope.workspace_id,
              privateScope.scope_id,
            ],
          );
          if (!docRes.rows[0]) {
            throw new NotFoundError(
              "Private receipt document not found in caller scope",
              { code: "NOT_FOUND" },
            );
          }
        }

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope: privateScope,
          stagedDocumentId: null,
          payloadJson: {
            transactionId: sourceTx.id,
            label: args.label ? args.label.trim() : null,
            amountMinor: normalizedAmountMinor,
            currency: normalizeCurrency(sourceTx.currency),
            sourcePayee: sourceTx.payee,
            sourceAmountMinor: sourceTx.amount_minor,
            includeReceipt: args.includeReceipt === true,
            sourceDocumentId: args.sourceDocumentId ?? null,
            scopeVisibility: "private",
            targetVisibility: "private",
            allowVisibilityOverride: false,
          },
        };
      },

      async executeInTx(
        tx,
        ctx,
        _row,
        merged,
        _effectiveTitle,
        _effectiveTargetVisibility,
        _prepared,
        options,
      ) {
        const transactionId =
          typeof merged.transactionId === "string" ? merged.transactionId : "";
        const includeReceipt = merged.includeReceipt === true;
        const sourceDocumentId =
          typeof merged.sourceDocumentId === "string"
            ? merged.sourceDocumentId
            : undefined;
        const label =
          typeof merged.label === "string" && merged.label.trim().length > 0
            ? merged.label.trim()
            : undefined;

        let amountOption: { readonly minor: bigint; readonly currency: string } | undefined;
        if (typeof merged.amountMinor === "string") {
          const srcRes = await tx.client.query<{
            amount_minor: string;
            currency: string;
          }>(
            `SELECT amount_minor::text AS amount_minor, currency
             FROM public.transactions
             WHERE id = $1::uuid
             LIMIT 1`,
            [transactionId],
          );
          const src = srcRes.rows[0];
          if (!src) {
            throw new NotFoundError(
              "Private source transaction not found in caller scope",
              { code: "NOT_FOUND" },
            );
          }
          const signedMinor = normalizeSharedSettlementAmountMinor(
            assertPgBigInt(BigInt(src.amount_minor), "transactions.amount_minor"),
            merged.amountMinor,
          );
          amountOption = {
            minor: signedMinor,
            currency: normalizeCurrency(src.currency),
          };
        }

        const sharedSettlementId = await share(
          tx,
          transactionId,
          includeReceipt,
          {
            ...(label !== undefined ? { label } : {}),
            ...(amountOption !== undefined ? { amount: amountOption } : {}),
            ...(sourceDocumentId !== undefined ? { sourceDocumentId } : {}),
            ...(options.keyring ? { keyring: options.keyring } : {}),
            ...(options.storage ? { storage: options.storage } : {}),
            ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
            ...(options.auditDb ? { auditDb: options.auditDb } : {}),
            ...(options.auditEnabled !== undefined
              ? { auditEnabled: options.auditEnabled }
              : {}),
            auditIp: options.auditIp ?? null,
            auditUserAgent: options.auditUserAgent ?? null,
          },
        );
        const sharedScope = await resolveTargetScope(tx, ctx, "shared");
        return {
          appliedResourceId: sharedSettlementId,
          appliedResourceKind: "settlement",
          appliedScopeId: sharedScope.scope_id,
          appliedSummary: {
            sharedSettlementId,
            transactionId,
            includeReceipt,
          },
        };
      },
    },

    // -------------------------------------------------------------------------
    // 12. propose_inbox_book (book with FX in prepareOutsideTx + dismiss)
    // -------------------------------------------------------------------------
    propose_inbox_book: {
      kind: "propose_inbox_book",
      async validateAndNormalize(tx, ctx, callerView, rawParsed, { workspaceMeta }) {
        const args = rawParsed as ProposeInboxBookArgs;
        assertNoCardSecretsInText(args.title, "title");
        assertNoCardSecretsInText(args.rationale, "rationale");
        if (args.merchant) assertNoCardSecretsInText(args.merchant, "merchant");
        if (args.transactionTitle) {
          assertNoCardSecretsInText(args.transactionTitle, "transactionTitle");
        }
        if (args.shareLabel) {
          assertNoCardSecretsInText(args.shareLabel, "shareLabel");
        }
        assertCallerViewMatchesVisibility(callerView, "private", "Inbox event");

        const privateScope = await resolveTargetScope(tx, ctx, "private");
        const evtRes = await tx.client.query<{
          id: string;
          amount_minor: string;
          currency: string;
          occurred_at: Date | string;
          merchant: string;
          state: string;
          booking_ref: string | null;
          is_expired: boolean;
          revision: string;
          default_account_id: string;
        }>(
          `SELECT
             ie.id,
             ie.amount_minor::text AS amount_minor,
             ie.currency,
             ie.occurred_at,
             ie.merchant,
             ie.state,
             ie.booking_ref,
             (ie.expires_at <= now()) AS is_expired,
             ie.revision::text AS revision,
             ia.account_id AS default_account_id
           FROM public.inbox_events AS ie
           JOIN public.inbox_aliases AS ia
             ON ia.workspace_id = ie.workspace_id
            AND ia.scope_id = ie.scope_id
            AND ia.id = ie.alias_id
           WHERE ie.id = $1::uuid
             AND ie.workspace_id = app_rls.ctx_workspace_id()
             AND ie.visibility = 'private'
             AND ie.owner_user_id = app_rls.ctx_user_id()
           LIMIT 1`,
          [args.eventId],
        );
        const evt = evtRes.rows[0];
        if (!evt) {
          throw new NotFoundError("Inbox event not found", {
            code: "NOT_FOUND",
          });
        }
        if (
          evt.is_expired ||
          (evt.state !== "pending" &&
            !(evt.state === "review_required" && evt.booking_ref === null))
        ) {
          throw new ConflictError(
            `Inbox event in state '${evt.state}' cannot be proposed`,
            { code: "INBOX_EVENT_NOT_PENDING" },
          );
        }
        if (
          args.expectedRevision !== undefined &&
          BigInt(args.expectedRevision) !== BigInt(evt.revision)
        ) {
          throw new ConflictError("Inbox event was modified concurrently", {
            code: "REVISION_CONFLICT",
            details: {
              expectedRevision: args.expectedRevision,
              currentRevision: evt.revision,
            },
          });
        }

        const action = args.action ?? "book";
        const effectiveAccountId = args.accountId ?? evt.default_account_id;
        const eventCurrency = normalizeCurrency(evt.currency);
        let accountVisibility: Visibility | null = null;
        if (action === "book") {
          const acc = await helpers.loadVisibleAccount(tx, effectiveAccountId);
          assertCallerViewMatchesVisibility(callerView, acc.visibility, "Account");
          accountVisibility = acc.visibility;
          if (normalizeCurrency(acc.currency) !== eventCurrency) {
            throw new ValidationError(
              `Inbox event currency '${eventCurrency}' does not match account currency '${normalizeCurrency(acc.currency)}'`,
              { code: "CURRENCY_MISMATCH" },
            );
          }
          if (args.categoryId) {
            await helpers.assertCategoryInScope(tx, args.categoryId, acc.scope_id);
          }
          if (args.shareToHousehold === true) {
            if (!(await enabled(tx, "household"))) {
              throw new ForbiddenError(
                "Module 'household' is disabled for this workspace",
                { code: "MODULE_DISABLED" },
              );
            }
          }
        }

        const bookedOn = args.bookedOn
          ? assertIsoDay(args.bookedOn)
          : instantToDayInTimeZone(evt.occurred_at, workspaceMeta.timezone);

        return {
          title: args.title.trim(),
          rationale: args.rationale.trim(),
          storageScope: privateScope,
          stagedDocumentId: null,
          payloadJson: {
            eventId: evt.id,
            action,
            expectedRevision: evt.revision,
            accountId: effectiveAccountId,
            ...(accountVisibility !== null ? { accountVisibility } : {}),
            bookedOn,
            amountMinor: args.amountMinor ?? evt.amount_minor,
            eventAmountMinor: evt.amount_minor,
            currency: eventCurrency,
            merchant: (args.merchant ?? evt.merchant).trim(),
            ...(args.transactionTitle !== undefined
              ? { transactionTitle: args.transactionTitle.trim() }
              : {}),
            ...(args.categoryId !== undefined
              ? { categoryId: args.categoryId }
              : {}),
            ...(args.paymentMethodId !== undefined
              ? { paymentMethodId: args.paymentMethodId }
              : {}),
            ...(args.linkExistingTransactionId !== undefined
              ? { linkExistingTransactionId: args.linkExistingTransactionId }
              : {}),
            ...(args.forcePostNew !== undefined
              ? { forcePostNew: args.forcePostNew }
              : {}),
            ...(args.shareToHousehold !== undefined
              ? { shareToHousehold: args.shareToHousehold }
              : {}),
            ...(args.shareLabel !== undefined
              ? { shareLabel: args.shareLabel.trim() }
              : {}),
            scopeVisibility: "private",
            targetVisibility: "private",
            allowVisibilityOverride: false,
          },
        };
      },

      async prepareOutsideTx(
        runScoped,
        _ctx,
        _row,
        merged,
        _effectiveTargetVisibility,
        options,
      ): Promise<PreparedApprovalContext> {
        if (merged.action === "dismiss") {
          return { quotes: new Map() };
        }
        const eventId =
          typeof merged.eventId === "string" ? merged.eventId : "";
        const accountId =
          typeof merged.accountId === "string" ? merged.accountId : "";
        if (!isUuid(eventId) || !isUuid(accountId)) {
          return { quotes: new Map(), inboxBookingFx: null };
        }

        const preRead = await runScoped(async (tx) => {
          const wsRes = await tx.client.query<{
            base_currency: string;
            timezone: string;
            country: string;
          }>(
            `SELECT base_currency, timezone, country
             FROM public.workspaces
             WHERE id = app_rls.ctx_workspace_id()
             LIMIT 1`,
          );
          const ws = wsRes.rows[0];
          if (!ws) return null;

          const evtRes = await tx.client.query<{
            currency: string;
            occurred_at: Date | string;
            state: string;
          }>(
            `SELECT currency, occurred_at, state
             FROM public.inbox_events
             WHERE id = $1::uuid
               AND workspace_id = app_rls.ctx_workspace_id()
               AND visibility = 'private'
               AND owner_user_id = app_rls.ctx_user_id()
             LIMIT 1`,
            [eventId],
          );
          const evt = evtRes.rows[0];
          if (!evt) return null;

          const accRes = await tx.client.query<{
            currency: string;
            archived_at: Date | string | null;
          }>(
            `SELECT currency, archived_at
             FROM public.accounts
             WHERE id = $1::uuid
               AND workspace_id = app_rls.ctx_workspace_id()
               AND app_rls.can_write_row(workspace_id, owner_user_id, visibility)
             LIMIT 1`,
            [accountId],
          );
          const acc = accRes.rows[0];
          if (!acc || acc.archived_at !== null) return null;

          const eventCurrency = normalizeCurrency(evt.currency);
          const accountCurrency = normalizeCurrency(acc.currency);
          const baseCurrency = normalizeCurrency(ws.base_currency);
          if (
            eventCurrency !== accountCurrency ||
            accountCurrency === baseCurrency
          ) {
            return null;
          }

          const bookedOn =
            typeof merged.bookedOn === "string"
              ? assertIsoDay(merged.bookedOn)
              : instantToDayInTimeZone(evt.occurred_at, ws.timezone);
          return {
            bookedOn,
            accountCurrency,
            baseCurrency,
            country: ws.country,
          };
        });

        if (preRead === null) {
          return { quotes: new Map(), inboxBookingFx: null };
        }

        const preparedFx: PreparedFxQuote = await resolveFxOutsideTx(
          runScoped,
          {
            bookedOn: preRead.bookedOn,
            fromCurrency: preRead.accountCurrency,
            toCurrency: preRead.baseCurrency,
            country: preRead.country,
          },
          options.fxOptions ?? {},
        );
        return {
          quotes: new Map(),
          inboxBookingFx: preparedFx,
        };
      },

      async executeInTx(
        tx,
        ctx,
        row,
        merged,
        _effectiveTitle,
        _effectiveTargetVisibility,
        prepared,
        options,
      ) {
        const eventId =
          typeof merged.eventId === "string" ? merged.eventId : "";
        const expectedRevision = assertPgBigInt(
          BigInt(String(merged.expectedRevision ?? "0")),
          "expectedRevision",
        );
        const action = merged.action === "dismiss" ? "dismiss" : "book";

        if (action === "dismiss") {
          await rejectInboxEvent(tx, ctx, eventId, expectedRevision);
          return {
            appliedResourceId: eventId,
            appliedResourceKind: "inbox_item",
            appliedScopeId: row.scope_id,
            appliedSummary: {
              eventId,
              action: "dismiss",
              state: "rejected",
            },
          };
        }

        const accountId =
          typeof merged.accountId === "string" ? merged.accountId : "";
        if (!isUuid(accountId)) {
          throw new ValidationError("accountId is required to book inbox event", {
            code: "INVALID_ACCOUNT_ID",
          });
        }

        // Re-validate destination account visibility against approvalView (prevents view='mine'
        // approval from silently booking a private inbox item onto a shared household account).
        const targetAcc = await helpers.loadVisibleAccount(tx, accountId);
        if (options.approvalView !== undefined) {
          assertCallerViewMatchesVisibility(
            options.approvalView,
            targetAcc.visibility,
            "Account",
          );
        }

        if (
          merged.shareToHousehold !== undefined &&
          typeof merged.shareToHousehold !== "boolean"
        ) {
          throw new ValidationError("shareToHousehold must be an explicit boolean", {
            code: "INVALID_PROPOSAL_OVERRIDES",
          });
        }
        if (merged.shareToHousehold === true) {
          if (!(await enabled(tx, "household"))) {
            throw new ForbiddenError(
              "Module 'household' is disabled for this workspace",
              { code: "MODULE_DISABLED" },
            );
          }
        }

        const wsRes = await tx.client.query<{ base_currency: string }>(
          `SELECT base_currency
           FROM public.workspaces
           WHERE id = app_rls.ctx_workspace_id()
           LIMIT 1`,
        );
        const baseCurrency = normalizeCurrency(
          wsRes.rows[0]?.base_currency ?? "PLN",
        );
        const preparedFx: PreparedFxQuote | null =
          prepared.inboxBookingFx ?? null;
        const fallbackQuote: Quote =
          preparedFx?.quote ??
          buildIdentityQuote(
            baseCurrency,
            typeof merged.bookedOn === "string"
              ? assertIsoDay(merged.bookedOn)
              : "1970-01-01",
          );

        const acceptOpts: AcceptInboxOptions = {
          preparedFx,
          ...(typeof merged.bookedOn === "string"
            ? { bookedOn: assertIsoDay(merged.bookedOn) }
            : {}),
          ...(typeof merged.amountMinor === "string"
            ? { amountMinor: merged.amountMinor }
            : {}),
          ...(typeof merged.merchant === "string"
            ? { merchant: merged.merchant.trim() }
            : {}),
          ...(typeof merged.transactionTitle === "string"
            ? { title: merged.transactionTitle.trim() }
            : {}),
          ...(merged.categoryId !== undefined
            ? {
                categoryId:
                  typeof merged.categoryId === "string"
                    ? merged.categoryId
                    : null,
              }
            : {}),
          ...(merged.paymentMethodId !== undefined
            ? {
                paymentMethodId:
                  typeof merged.paymentMethodId === "string"
                    ? merged.paymentMethodId
                    : null,
              }
            : {}),
          ...(typeof merged.linkExistingTransactionId === "string"
            ? { linkExistingTransactionId: merged.linkExistingTransactionId }
            : {}),
          ...(typeof merged.forcePostNew === "boolean"
            ? { forcePostNew: merged.forcePostNew }
            : {}),
          ...(typeof merged.shareToHousehold === "boolean"
            ? { shareToHousehold: merged.shareToHousehold }
            : {}),
          ...(typeof merged.shareLabel === "string"
            ? { shareLabel: merged.shareLabel.trim() }
            : {}),
          settlementOptions: {
            ...(options.keyring ? { keyring: options.keyring } : {}),
            ...(options.storage ? { storage: options.storage } : {}),
            ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
            ...(options.auditDb ? { auditDb: options.auditDb } : {}),
            ...(options.auditEnabled !== undefined
              ? { auditEnabled: options.auditEnabled }
              : {}),
            auditIp: options.auditIp ?? null,
            auditUserAgent: options.auditUserAgent ?? null,
          },
        };

        const outcome = await acceptInboxDetailed(
          tx,
          ctx,
          eventId,
          accountId,
          expectedRevision,
          fallbackQuote,
          acceptOpts,
        );

        return {
          appliedResourceId: outcome.transactionId ?? eventId,
          appliedResourceKind: "inbox_item",
          appliedScopeId: row.scope_id,
          appliedSummary: {
            eventId,
            action: "book",
            state: outcome.state,
            transactionId: outcome.transactionId,
            bookingId: outcome.bookingId,
            reconciliationState: outcome.reconciliationState,
            sharedSettlementId: outcome.sharedSettlementId,
          },
        };
      },
    },
  };
}
