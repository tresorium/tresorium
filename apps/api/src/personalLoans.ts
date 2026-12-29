import {
  type ClaimBalanceDto,
  type ClaimValuationDto,
  type CreateLocalPartyBodyDto,
  CreateLocalPartyBodySchema,
  type CreatePersonalLoanBodyDto,
  CreatePersonalLoanBodySchema,
  type CreatePersonalLoanResponseDto,
  CreatePersonalLoanResponseSchema,
  type CreatePersonalLoanSettlementsBodyDto,
  CreatePersonalLoanSettlementsBodySchema,
  CreatePersonalLoanSettlementsResponseSchema,
  type ListLocalPartiesQueryDto,
  ListLocalPartiesQuerySchema,
  type ListLocalPartiesResponseDto,
  ListLocalPartiesResponseSchema,
  type ListPersonalLoansQueryDto,
  ListPersonalLoansQuerySchema,
  type ListPersonalLoansResponseDto,
  ListPersonalLoansResponseSchema,
  type LocalPartyDto,
  type LocalPartyResponseDto,
  LocalPartyResponseSchema,
  NoContentResponseSchema,
  type PersonalLoanCurrencyTotalDto,
  type PersonalLoanDto,
  PersonalLoanIdParamsSchema,
  type PersonalLoanTransactionPerspectiveDto,
  type PersonalSettlementDto,
  type PersonalSettlementsReportDto,
  SharePersonalLoanBodySchema,
  SharePersonalLoanResponseSchema,
  UpsertClaimValuationBodySchema,
  UpsertClaimValuationResponseSchema,
} from "@tresorium/contracts";
import {
  assertIsoDay,
  assertNoCardSecretsInText,
  assertPgBigInt,
  type Claim,
  type ClaimBalance,
  computePersonalExpensePerspectives,
  ConflictError,
  type Ctx,
  type Day,
  ForbiddenError,
  getPersonalSettlements,
  type Id,
  isUuid,
  NotFoundError,
  normalizeCurrency,
  type PersonalLoanKind,
  type PersonalSettlementKind,
  type PersonalSettlementSurplusAction,
  type Scope,
  type Settlement,
  splitPersonalExpense,
  type SupportedCurrency,
  ValidationError,
  type View,
  type Visibility,
} from "@tresorium/core";
import { registerAfterCommit, type Tx } from "@tresorium/db";
import type { FixOptions } from "@tresorium/providers";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getTodayInTimeZone, resolveTargetScope } from "./accounts.js";
import {
  type AuditDb,
  type AuditResult,
  audit,
  sanitizeAuditIp,
  sanitizeAuditUserAgent,
} from "./audit.js";
import { recalculateScopeWealthFromDays } from "./backfill.js";
import type { DocumentStorageBackend } from "./documents/store.js";
import {
  formatSettleClaimsResponse,
  mapClaimValuationDto,
  mapPersonalSettlementDto,
  prepareSettleClaimsFx,
  settleClaimsDetailed,
  sharePersonalLoan,
  upsertClaimValuation,
} from "./loanSettlements.js";
import { registerV1Route } from "./routes.js";
import type { KekKeyring } from "./vault.js";
import { parseViewParam, visibleScopes } from "./visibility.js";

export { getPersonalSettlements };
export type { Claim, ClaimBalance };

export interface PersonalLoanAuditOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly auditIp?: string | null;
  readonly auditUserAgent?: string | null;
}

export interface RegisterPersonalLoanRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly fxOptions?: FixOptions;
  readonly keyring?: KekKeyring;
  readonly storage?: DocumentStorageBackend;
  readonly bufferDir?: string;
}

interface WorkspaceMeta {
  readonly baseCurrency: SupportedCurrency;
  readonly timezone: string;
}

interface LocalPartyDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly alias: string;
  readonly note: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface PersonalLoanDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly party_id: string;
  readonly party_alias: string;
  readonly kind: PersonalLoanKind;
  readonly principal_minor: string;
  readonly currency: string;
  readonly due_on: string | null;
  readonly transaction_id: string | null;
  readonly split_id: string | null;
  readonly own_minor: string;
  readonly occurred_on: string;
  readonly note: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface PersonalLoanWithTxDbRow extends PersonalLoanDbRow {
  readonly tx_booked_on: string | null;
  readonly tx_payee: string | null;
  readonly tx_amount_minor: string | null;
  readonly split_amount_minor: string | null;
}

interface LockedTxRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly booked_on: string;
  readonly amount_minor: string;
  readonly currency: string;
  readonly payee: string;
  readonly status: string;
  readonly voided_at: Date | string | null;
  readonly posting_kind: string;
}

interface SplitRow {
  readonly id: string;
  readonly transaction_id: string;
  readonly amount_minor: string;
}

function toIsoInstant(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid timestamp value from database: ${String(value)}`);
  }
  return parsed.toISOString();
}

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return assertIsoDay(value.toISOString().slice(0, 10));
  }
  return assertIsoDay(String(value).slice(0, 10));
}

function getRequestAuditMeta(request: FastifyRequest): {
  readonly auditIp: string | null;
  readonly auditUserAgent: string | null;
} {
  const rawUa = request.headers["user-agent"];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    auditIp: sanitizeAuditIp(request.ip),
    auditUserAgent: sanitizeAuditUserAgent(ua),
  };
}

function schedulePersonalLoanAudit(
  tx: Tx,
  options: PersonalLoanAuditOptions,
  params: {
    readonly actor: Id | null;
    readonly action: string;
    readonly result: AuditResult;
    readonly scope?: Scope | null;
  },
): void {
  if (!options.auditDb && !options.auditEnabled) return;
  registerAfterCommit(tx, async () => {
    try {
      await audit(
        {
          actor: params.actor,
          action: params.action,
          result: params.result,
          ip: sanitizeAuditIp(options.auditIp),
          userAgent: sanitizeAuditUserAgent(options.auditUserAgent),
          at: new Date().toISOString(),
          scope: params.scope ?? null,
        },
        options.auditDb ? { db: options.auditDb } : {},
      );
    } catch {
      // Post-commit audit logging must never break committed mutations
    }
  });
}

function assertWriterRole(ctx: Ctx): void {
  if (ctx.role !== "owner" && ctx.role !== "member") {
    throw new ForbiddenError(
      "Viewer role cannot create or modify personal loans or local pseudonyms",
      { code: "FORBIDDEN_ROLE" },
    );
  }
}

async function getWorkspaceMeta(tx: Tx): Promise<WorkspaceMeta> {
  const res = await tx.client.query<{
    base_currency: string;
    timezone: string;
  }>(
    `SELECT base_currency, timezone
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
    timezone: row.timezone?.trim() || "UTC",
  };
}

function mapLocalPartyDto(row: LocalPartyDbRow): LocalPartyDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    alias: row.alias,
    note: row.note,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

function mapPersonalLoanDto(row: PersonalLoanDbRow): PersonalLoanDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    ownerUserId: row.owner_user_id,
    visibility: row.visibility,
    partyId: row.party_id,
    partyAlias: row.party_alias,
    kind: row.kind,
    principalMinor: BigInt(row.principal_minor).toString(10),
    currency: normalizeCurrency(row.currency),
    dueOn: toIsoDayOrNull(row.due_on),
    transactionId: row.transaction_id,
    splitId: row.split_id,
    ownMinor: BigInt(row.own_minor).toString(10),
    occurredOn: assertIsoDay(String(row.occurred_on).slice(0, 10)),
    note: row.note,
    createdAt: toIsoInstant(row.created_at),
    updatedAt: toIsoInstant(row.updated_at),
    revision: BigInt(row.revision).toString(10),
  };
}

async function resolveOrCreateLocalParty(
  tx: Tx,
  scope: Scope,
  input: { readonly partyId?: Id; readonly partyAlias?: string },
): Promise<LocalPartyDbRow> {
  if (input.partyId) {
    if (!isUuid(input.partyId)) {
      throw new NotFoundError("Local party not found in active scope", {
        code: "LOCAL_PARTY_NOT_FOUND",
      });
    }
    const existingRes = await tx.client.query<LocalPartyDbRow>(
      `SELECT
         id, workspace_id, scope_id, owner_user_id, visibility,
         alias, note, created_at, updated_at, revision::text AS revision
       FROM public.local_parties
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND id = $3::uuid
       LIMIT 1`,
      [scope.workspace_id, scope.scope_id, input.partyId],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundError("Local party not found in active scope", {
        code: "LOCAL_PARTY_NOT_FOUND",
      });
    }
    return existing;
  }

  const trimmedAlias = (input.partyAlias ?? "").trim();
  if (trimmedAlias.length === 0 || trimmedAlias.length > 120) {
    throw new ValidationError("Local party alias must be 1..120 characters", {
      code: "INVALID_LOCAL_PARTY_ALIAS",
    });
  }
  assertNoCardSecretsInText(trimmedAlias, "partyAlias");

  // Race-free upsert-or-select under unique index (workspace_id, scope_id, lower(btrim(alias)))
  const insertRes = await tx.client.query<LocalPartyDbRow>(
    `INSERT INTO public.local_parties (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       alias,
       note
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, NULL)
     ON CONFLICT (workspace_id, scope_id, lower(btrim(alias))) DO NOTHING
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       alias, note, created_at, updated_at, revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      trimmedAlias,
    ],
  );
  if (insertRes.rows[0]) {
    return insertRes.rows[0];
  }

  const lookupRes = await tx.client.query<LocalPartyDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       alias, note, created_at, updated_at, revision::text AS revision
     FROM public.local_parties
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND lower(btrim(alias)) = lower(btrim($3::text))
     LIMIT 1`,
    [scope.workspace_id, scope.scope_id, trimmedAlias],
  );
  if (lookupRes.rows[0]) {
    return lookupRes.rows[0];
  }

  throw new NotFoundError("Local party not found after concurrent creation", {
    code: "LOCAL_PARTY_NOT_FOUND",
  });
}

// =============================================================================
// 1. Local Pseudonyms (`public.local_parties`)
// =============================================================================

export async function listLocalParties(
  tx: Tx,
  query: ListLocalPartiesQueryDto = {},
): Promise<ListLocalPartiesResponseDto> {
  const view: View = parseViewParam(query.view, "all");
  const scopeIds = await visibleScopes(tx, view);
  if (scopeIds.length === 0) {
    return { view, parties: [] };
  }

  const res = await tx.client.query<LocalPartyDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       alias, note, created_at, updated_at, revision::text AS revision
     FROM public.local_parties
     WHERE scope_id = ANY($1::uuid[])
     ORDER BY lower(alias) ASC, id ASC`,
    [scopeIds],
  );

  return {
    view,
    parties: res.rows.map(mapLocalPartyDto),
  };
}

export async function createLocalParty(
  tx: Tx,
  ctx: Ctx,
  input: CreateLocalPartyBodyDto,
  auditOptions: PersonalLoanAuditOptions = {},
): Promise<LocalPartyDto> {
  assertWriterRole(ctx);
  const alias = input.alias.trim();
  assertNoCardSecretsInText(alias, "alias");
  const note =
    input.note !== undefined && input.note !== null && input.note.trim().length > 0
      ? input.note.trim()
      : null;
  if (note !== null) {
    assertNoCardSecretsInText(note, "note");
  }

  const visibility: Visibility = input.visibility ?? "private";
  const scope = await resolveTargetScope(tx, ctx, visibility);

  const dupRes = await tx.client.query<{ id: string }>(
    `SELECT id
     FROM public.local_parties
     WHERE workspace_id = $1::uuid
       AND scope_id = $2::uuid
       AND lower(btrim(alias)) = lower(btrim($3::text))
     LIMIT 1`,
    [scope.workspace_id, scope.scope_id, alias],
  );
  if (dupRes.rows.length > 0) {
    throw new ConflictError(
      "A local pseudonym with this alias already exists in this scope",
      { code: "DUPLICATE_LOCAL_PARTY_ALIAS" },
    );
  }

  const res = await tx.client.query<LocalPartyDbRow>(
    `INSERT INTO public.local_parties (
       workspace_id,
       scope_id,
       owner_user_id,
       visibility,
       alias,
       note
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text)
     RETURNING
       id, workspace_id, scope_id, owner_user_id, visibility,
       alias, note, created_at, updated_at, revision::text AS revision`,
    [
      scope.workspace_id,
      scope.scope_id,
      scope.owner_user_id,
      scope.visibility,
      alias,
      note,
    ],
  );

  const party = mapLocalPartyDto(res.rows[0]!);
  schedulePersonalLoanAudit(tx, auditOptions, {
    actor: ctx.user_id,
    action: "personal_loans.party.create",
    result: "success",
    scope,
  });
  return party;
}

// =============================================================================
// 2. Personal Loans & Shared Expense Splits (`public.personal_loans`)
// =============================================================================

export async function listPersonalLoans(
  tx: Tx,
  query: ListPersonalLoansQueryDto = {},
): Promise<ListPersonalLoansResponseDto> {
  const view: View = parseViewParam(query.view, "all");
  const scopeIds = await visibleScopes(tx, view);
  const meta = await getWorkspaceMeta(tx);
  const asOf: Day = query.asOf
    ? assertIsoDay(query.asOf)
    : getTodayInTimeZone(meta.timezone);
  const cautious = query.cautious === "true";

  // Strictly sequential queries on single pg.Client!
  const settlementsReport = await getPersonalSettlements(tx, view, asOf, {
    scopeIds,
  });

  const reportDto: PersonalSettlementsReportDto = {
    value:
      settlementsReport.value !== null
        ? settlementsReport.value.map(
            (b): ClaimBalanceDto => ({
              id: b.id,
              open: {
                minor: b.open.minor.toString(10),
                currency: b.open.currency,
              },
              recoverable: {
                minor: b.recoverable.minor.toString(10),
                currency: b.recoverable.currency,
              },
            }),
          )
        : null,
    period: settlementsReport.period,
    currency: settlementsReport.currency,
    complete: settlementsReport.complete,
    missing: [...settlementsReport.missing],
    sources: settlementsReport.sources.map((s) => ({ ...s })),
    asOf: settlementsReport.asOf,
    version: settlementsReport.version,
    assumptions: [...settlementsReport.assumptions],
  };

  if (scopeIds.length === 0) {
    return {
      view,
      asOf,
      cautious,
      baseCurrency: meta.baseCurrency,
      parties: [],
      claims: [],
      settlements: [],
      valuations: [],
      report: reportDto,
      perspectives: [],
      totalsByCurrency: [],
    };
  }

  const partiesRes = await tx.client.query<LocalPartyDbRow>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       alias, note, created_at, updated_at, revision::text AS revision
     FROM public.local_parties
     WHERE scope_id = ANY($1::uuid[])
     ORDER BY lower(alias) ASC, id ASC`,
    [scopeIds],
  );

  const params: unknown[] = [scopeIds, asOf];
  let whereExtra = "";
  if (query.kind) {
    params.push(query.kind);
    whereExtra += ` AND pl.kind = $${params.length}::text`;
  }
  if (query.partyId) {
    params.push(query.partyId);
    whereExtra += ` AND pl.party_id = $${params.length}::uuid`;
  }

  const claimsRes = await tx.client.query<PersonalLoanWithTxDbRow>(
    `SELECT
       pl.id,
       pl.workspace_id,
       pl.scope_id,
       pl.owner_user_id,
       pl.visibility,
       pl.party_id,
       lp.alias AS party_alias,
       pl.kind,
       pl.principal_minor::text AS principal_minor,
       pl.currency,
       pl.due_on::text AS due_on,
       pl.transaction_id,
       pl.split_id,
       pl.own_minor::text AS own_minor,
       pl.occurred_on::text AS occurred_on,
       pl.note,
       pl.created_at,
       pl.updated_at,
       pl.revision::text AS revision,
       t.booked_on::text AS tx_booked_on,
       t.payee AS tx_payee,
       t.amount_minor::text AS tx_amount_minor,
       s.amount_minor::text AS split_amount_minor
     FROM public.personal_loans AS pl
     JOIN public.local_parties AS lp
       ON lp.workspace_id = pl.workspace_id
      AND lp.scope_id = pl.scope_id
      AND lp.id = pl.party_id
     LEFT JOIN public.transactions AS t
       ON t.workspace_id = pl.workspace_id
      AND t.scope_id = pl.scope_id
      AND t.id = pl.transaction_id
     LEFT JOIN public.splits AS s
       ON s.workspace_id = pl.workspace_id
      AND s.scope_id = pl.scope_id
      AND s.id = pl.split_id
     WHERE pl.scope_id = ANY($1::uuid[])
       AND pl.occurred_on <= $2::date
       ${whereExtra}
     ORDER BY pl.occurred_on DESC, pl.created_at DESC, pl.id DESC`,
    params,
  );

  const claims = claimsRes.rows.map(mapPersonalLoanDto);
  const matchedClaimIds = new Set(claims.map((c) => c.id));

  // Load settlements (<= asOf) and overdue recoverability valuations (<= asOf) strictly sequentially
  const settlementsRes = await tx.client.query<{
    id: Id;
    workspace_id: Id;
    scope_id: Id;
    owner_user_id: Id;
    visibility: Visibility;
    claim_id: Id;
    counter_claim_id: Id | null;
    kind: PersonalSettlementKind;
    settled_on: string;
    amount_minor: string;
    currency: string;
    settled_claim_minor: string;
    base_minor: string | null;
    fx_snapshot_id: Id | null;
    fx_n: string | null;
    fx_d: string | null;
    fx_source: string | null;
    fx_as_of: string | null;
    transaction_id: Id | null;
    category_id: Id | null;
    surplus_action: PersonalSettlementSurplusAction | null;
    note: string | null;
    created_at: Date | string;
    revision: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       claim_id, counter_claim_id, kind, settled_on::text AS settled_on,
       amount_minor::text AS amount_minor, currency,
       settled_claim_minor::text AS settled_claim_minor,
       base_minor::text AS base_minor,
       fx_snapshot_id, fx_n::text AS fx_n, fx_d::text AS fx_d,
       fx_source, fx_as_of::text AS fx_as_of,
       transaction_id, category_id, surplus_action, note,
       created_at, revision::text AS revision
     FROM public.personal_settlements
     WHERE scope_id = ANY($1::uuid[])
       AND settled_on <= $2::date
     ORDER BY settled_on DESC, created_at DESC, id DESC`,
    [scopeIds, asOf],
  );

  const valuationsRes = await tx.client.query<{
    id: Id;
    workspace_id: Id;
    scope_id: Id;
    owner_user_id: Id;
    visibility: Visibility;
    claim_id: Id;
    as_of: string;
    recoverable_minor: string;
    note: string | null;
    created_at: Date | string;
    revision: string;
  }>(
    `SELECT
       id, workspace_id, scope_id, owner_user_id, visibility,
       claim_id, as_of::text AS as_of,
       recoverable_minor::text AS recoverable_minor,
       note, created_at, revision::text AS revision
     FROM public.claim_valuations
     WHERE scope_id = ANY($1::uuid[])
       AND as_of <= $2::date
     ORDER BY as_of DESC, created_at DESC, id DESC`,
    [scopeIds, asOf],
  );

  const settledTotalByClaim = new Map<Id, bigint>();
  const repaidByClaim = new Map<Id, bigint>();
  const writtenOffByClaim = new Map<Id, bigint>();
  for (const s of settlementsRes.rows) {
    const claimSettled = assertPgBigInt(
      BigInt(s.settled_claim_minor),
      "settlement.settled_claim_minor",
    );
    settledTotalByClaim.set(
      s.claim_id,
      assertPgBigInt(
        (settledTotalByClaim.get(s.claim_id) ?? 0n) + claimSettled,
        "claim settled sum",
      ),
    );
    if (s.kind === "write_off") {
      writtenOffByClaim.set(
        s.claim_id,
        assertPgBigInt(
          (writtenOffByClaim.get(s.claim_id) ?? 0n) + claimSettled,
          "claim written off sum",
        ),
      );
    } else {
      repaidByClaim.set(
        s.claim_id,
        assertPgBigInt(
          (repaidByClaim.get(s.claim_id) ?? 0n) + claimSettled,
          "claim repaid sum",
        ),
      );
    }
    if (s.counter_claim_id !== null) {
      const counterSettled = assertPgBigInt(
        BigInt(s.amount_minor),
        "offset.amount_minor",
      );
      settledTotalByClaim.set(
        s.counter_claim_id,
        assertPgBigInt(
          (settledTotalByClaim.get(s.counter_claim_id) ?? 0n) + counterSettled,
          "counter claim settled sum",
        ),
      );
      repaidByClaim.set(
        s.counter_claim_id,
        assertPgBigInt(
          (repaidByClaim.get(s.counter_claim_id) ?? 0n) + counterSettled,
          "counter claim repaid sum",
        ),
      );
    }
  }

  const filterActive = Boolean(query.kind || query.partyId);
  const settlements: PersonalSettlementDto[] = settlementsRes.rows
    .filter(
      (s) =>
        !filterActive ||
        matchedClaimIds.has(s.claim_id) ||
        (s.counter_claim_id !== null && matchedClaimIds.has(s.counter_claim_id)),
    )
    .map(mapPersonalSettlementDto);

  const valuations: ClaimValuationDto[] = valuationsRes.rows
    .filter((v) => !filterActive || matchedClaimIds.has(v.claim_id))
    .map(mapClaimValuationDto);

  // Build per-transaction/split separate financial perspectives (§3.4 & §12.2).
  // When filtered by partyId or kind, load all visible sibling claims for each
  // matched linked (transaction_id, split_id) so ownStandardMinor / totalsByCurrency
  // are NEVER overstated by hiding sibling receivables on the same transaction.
  interface LinkedGroup {
    readonly transactionId: Id;
    readonly splitId: Id | null;
    readonly currency: SupportedCurrency;
    readonly bookedOn: Day;
    readonly payee: string;
    readonly cashflowMinor: bigint;
    readonly rows: Array<{
      readonly id: string;
      readonly kind: PersonalLoanKind;
      readonly principal_minor: string;
      readonly own_minor: string;
    }>;
  }

  const matchedTxIds = new Set<string>();
  for (const row of claimsRes.rows) {
    if (!row.transaction_id) continue;
    matchedTxIds.add(row.transaction_id);
  }

  let perspectiveSourceRows: readonly PersonalLoanWithTxDbRow[] = claimsRes.rows;
  if ((query.kind || query.partyId) && matchedTxIds.size > 0) {
    const siblingRes = await tx.client.query<PersonalLoanWithTxDbRow>(
      `SELECT
         pl.id,
         pl.workspace_id,
         pl.scope_id,
         pl.owner_user_id,
         pl.visibility,
         pl.party_id,
         lp.alias AS party_alias,
         pl.kind,
         pl.principal_minor::text AS principal_minor,
         pl.currency,
         pl.due_on::text AS due_on,
         pl.transaction_id,
         pl.split_id,
         pl.own_minor::text AS own_minor,
         pl.occurred_on::text AS occurred_on,
         pl.note,
         pl.created_at,
         pl.updated_at,
         pl.revision::text AS revision,
         t.booked_on::text AS tx_booked_on,
         t.payee AS tx_payee,
         t.amount_minor::text AS tx_amount_minor,
         s.amount_minor::text AS split_amount_minor
       FROM public.personal_loans AS pl
       JOIN public.local_parties AS lp
         ON lp.workspace_id = pl.workspace_id
        AND lp.scope_id = pl.scope_id
        AND lp.id = pl.party_id
       LEFT JOIN public.transactions AS t
         ON t.workspace_id = pl.workspace_id
        AND t.scope_id = pl.scope_id
        AND t.id = pl.transaction_id
       LEFT JOIN public.splits AS s
         ON s.workspace_id = pl.workspace_id
        AND s.scope_id = pl.scope_id
        AND s.id = pl.split_id
       WHERE pl.scope_id = ANY($1::uuid[])
         AND pl.occurred_on <= $2::date
         AND pl.transaction_id = ANY($3::uuid[])
       ORDER BY pl.occurred_on DESC, pl.created_at DESC, pl.id DESC`,
      [scopeIds, asOf, [...matchedTxIds].sort()],
    );
    perspectiveSourceRows = siblingRes.rows;
  }

  // Group perspectives strictly by transaction_id so mixed whole-tx + split-level claims
  // on the same transaction aggregate against ONE transaction cashflow total (never duplicating cashflow/own!).
  const linkedGroups = new Map<string, LinkedGroup>();
  for (const row of perspectiveSourceRows) {
    if (!row.transaction_id) continue;
    if (!matchedTxIds.has(row.transaction_id)) continue;
    if (row.tx_amount_minor === null) continue;
    let group = linkedGroups.get(row.transaction_id);
    if (!group) {
      group = {
        transactionId: row.transaction_id,
        splitId: null,
        currency: normalizeCurrency(row.currency),
        bookedOn: row.tx_booked_on
          ? assertIsoDay(String(row.tx_booked_on).slice(0, 10))
          : assertIsoDay(String(row.occurred_on).slice(0, 10)),
        payee: row.tx_payee ?? "",
        cashflowMinor: assertPgBigInt(
          BigInt(row.tx_amount_minor),
          "linked tx amount",
        ),
        rows: [],
      };
      linkedGroups.set(row.transaction_id, group);
    }
    group.rows.push(row);
  }

  // Load directional split sums for matched transactions so mixed-sign split transactions
  // (e.g. -100 net split into -300 expense / +200 borrowed) keep cashflow = tx.amount_minor
  // while computing ownStandard/ownCautious against sum(abs(negative splits)) and income
  // against sum(positive splits) — never letting +200 borrowed offset -300 expense!
  const splitDirectionTotalsByTx = new Map<
    string,
    { readonly outflowTotal: bigint; readonly inflowTotal: bigint }
  >();
  if (matchedTxIds.size > 0) {
    const splitTotalsRes = await tx.client.query<{
      transaction_id: string;
      outflow_total: string;
      inflow_total: string;
    }>(
      `SELECT
         transaction_id::text AS transaction_id,
         COALESCE(SUM(CASE WHEN amount_minor < 0 THEN -amount_minor ELSE 0 END), 0)::text AS outflow_total,
         COALESCE(SUM(CASE WHEN amount_minor > 0 THEN amount_minor ELSE 0 END), 0)::text AS inflow_total
       FROM public.splits
       WHERE scope_id = ANY($1::uuid[])
         AND transaction_id = ANY($2::uuid[])
       GROUP BY transaction_id`,
      [scopeIds, [...matchedTxIds].sort()],
    );
    for (const r of splitTotalsRes.rows) {
      splitDirectionTotalsByTx.set(r.transaction_id, {
        outflowTotal: assertPgBigInt(
          BigInt(r.outflow_total),
          "split directional outflow total",
        ),
        inflowTotal: assertPgBigInt(
          BigInt(r.inflow_total),
          "split directional inflow total",
        ),
      });
    }
  }

  const perspectives: PersonalLoanTransactionPerspectiveDto[] = [];
  for (const group of linkedGroups.values()) {
    const splitDirTotals = splitDirectionTotalsByTx.get(group.transactionId);
    const persp = computePersonalExpensePerspectives({
      cashflowMinor: group.cashflowMinor,
      ...(splitDirTotals
        ? {
            outflowTotalMinor: splitDirTotals.outflowTotal,
            inflowTotalMinor: splitDirTotals.inflowTotal,
          }
        : {}),
      claims: group.rows.map((r) => {
        const principal = BigInt(r.principal_minor);
        const repaidRaw = repaidByClaim.get(r.id) ?? 0n;
        const repaidMinor = repaidRaw <= principal ? repaidRaw : principal;
        const writtenOffRaw = writtenOffByClaim.get(r.id) ?? 0n;
        const maxWrittenOff = principal - repaidMinor;
        const writtenOffMinor =
          writtenOffRaw <= maxWrittenOff ? writtenOffRaw : maxWrittenOff;
        return {
          kind: r.kind,
          principalMinor: principal,
          ownMinor: BigInt(r.own_minor),
          repaidMinor,
          writtenOffMinor,
        };
      }),
    });
    const activeOwn = cautious ? persp.ownCautiousMinor : persp.ownStandardMinor;
    perspectives.push({
      transactionId: group.transactionId,
      splitId: group.splitId,
      currency: group.currency,
      bookedOn: group.bookedOn,
      payee: group.payee,
      cashflowMinor: persp.cashflowMinor.toString(10),
      ownMinor: activeOwn.toString(10),
      ownStandardMinor: persp.ownStandardMinor.toString(10),
      ownCautiousMinor: persp.ownCautiousMinor.toString(10),
      receivableMinor: persp.receivableMinor.toString(10),
      payableMinor: persp.payableMinor.toString(10),
      incomeMinor: persp.incomeMinor.toString(10),
      claimIds: group.rows.map((r) => r.id),
    });
  }

  // Aggregate per-currency totals without mixing currencies
  const currencyMap = new Map<
    SupportedCurrency,
    {
      receivableMinor: bigint;
      payableMinor: bigint;
      expenseReceivableMinor: bigint;
      lentMinor: bigint;
      borrowedMinor: bigint;
      ownStandardMinor: bigint;
      ownCautiousMinor: bigint;
      openCount: number;
    }
  >();

  const ensureCcy = (ccy: SupportedCurrency) => {
    let entry = currencyMap.get(ccy);
    if (!entry) {
      entry = {
        receivableMinor: 0n,
        payableMinor: 0n,
        expenseReceivableMinor: 0n,
        lentMinor: 0n,
        borrowedMinor: 0n,
        ownStandardMinor: 0n,
        ownCautiousMinor: 0n,
        openCount: 0,
      };
      currencyMap.set(ccy, entry);
    }
    return entry;
  };

  for (const row of claimsRes.rows) {
    const ccy = normalizeCurrency(row.currency);
    const entry = ensureCcy(ccy);
    const principal = assertPgBigInt(
      BigInt(row.principal_minor),
      "total principal",
    );
    const settled = settledTotalByClaim.get(row.id) ?? 0n;
    const open = principal > settled ? principal - settled : 0n;
    const repaidRaw = repaidByClaim.get(row.id) ?? 0n;
    const repaid = repaidRaw <= principal ? repaidRaw : principal;
    if (open > 0n) {
      entry.openCount += 1;
    }
    if (row.kind === "expense") {
      entry.expenseReceivableMinor = assertPgBigInt(
        entry.expenseReceivableMinor + open,
        "expenseReceivableMinor",
      );
      entry.receivableMinor = assertPgBigInt(
        entry.receivableMinor + open,
        "receivableMinor",
      );
      // Unlinked shared expense own share
      if (!row.transaction_id) {
        const own = assertPgBigInt(BigInt(row.own_minor), "unlinked own_minor");
        const unrepaid = principal - repaid;
        entry.ownStandardMinor = assertPgBigInt(
          entry.ownStandardMinor + own,
          "ownStandardMinor",
        );
        entry.ownCautiousMinor = assertPgBigInt(
          entry.ownCautiousMinor + own + unrepaid,
          "ownCautiousMinor",
        );
      }
    } else if (row.kind === "lent") {
      entry.lentMinor = assertPgBigInt(entry.lentMinor + open, "lentMinor");
      entry.receivableMinor = assertPgBigInt(
        entry.receivableMinor + open,
        "receivableMinor",
      );
    } else {
      entry.borrowedMinor = assertPgBigInt(
        entry.borrowedMinor + open,
        "borrowedMinor",
      );
      entry.payableMinor = assertPgBigInt(
        entry.payableMinor + open,
        "payableMinor",
      );
    }
  }

  for (const p of perspectives) {
    const entry = ensureCcy(normalizeCurrency(p.currency));
    entry.ownStandardMinor = assertPgBigInt(
      entry.ownStandardMinor + BigInt(p.ownStandardMinor),
      "persp ownStandardMinor",
    );
    entry.ownCautiousMinor = assertPgBigInt(
      entry.ownCautiousMinor + BigInt(p.ownCautiousMinor),
      "persp ownCautiousMinor",
    );
  }

  const totalsByCurrency: PersonalLoanCurrencyTotalDto[] = [
    ...currencyMap.entries(),
  ]
    .sort(([a], [b]) => {
      if (a === meta.baseCurrency && b !== meta.baseCurrency) return -1;
      if (b === meta.baseCurrency && a !== meta.baseCurrency) return 1;
      return a.localeCompare(b);
    })
    .map(([currency, totals]) => ({
      currency,
      receivableMinor: totals.receivableMinor.toString(10),
      payableMinor: totals.payableMinor.toString(10),
      expenseReceivableMinor: totals.expenseReceivableMinor.toString(10),
      lentMinor: totals.lentMinor.toString(10),
      borrowedMinor: totals.borrowedMinor.toString(10),
      ownStandardMinor: totals.ownStandardMinor.toString(10),
      ownCautiousMinor: totals.ownCautiousMinor.toString(10),
      ownMinor: (cautious
        ? totals.ownCautiousMinor
        : totals.ownStandardMinor
      ).toString(10),
      openCount: totals.openCount,
    }));

  return {
    view,
    asOf,
    cautious,
    baseCurrency: meta.baseCurrency,
    parties: partiesRes.rows.map(mapLocalPartyDto),
    claims,
    settlements,
    valuations,
    report: reportDto,
    perspectives,
    totalsByCurrency,
  };
}

export async function createPersonalLoans(
  tx: Tx,
  ctx: Ctx,
  input: CreatePersonalLoanBodyDto,
  auditOptions: PersonalLoanAuditOptions = {},
): Promise<CreatePersonalLoanResponseDto> {
  assertWriterRole(ctx);

  let scope: Scope;
  let txRow: LockedTxRow | null = null;
  let splitRow: SplitRow | null = null;
  let sourceAmountMinor: bigint | null = null;
  let currency: SupportedCurrency;
  let occurredOn: Day;

  if (input.transactionId) {
    // Lock parent transaction FOR UPDATE first (strictly sequential!)
    const txRes = await tx.client.query<LockedTxRow>(
      `SELECT
         id,
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         booked_on::text AS booked_on,
         amount_minor::text AS amount_minor,
         currency,
         payee,
         status,
         voided_at,
         posting_kind
       FROM public.transactions
       WHERE id = $1::uuid
       FOR UPDATE`,
      [input.transactionId],
    );
    txRow = txRes.rows[0] ?? null;
    if (!txRow) {
      throw new NotFoundError("Transaction not found in active scope", {
        code: "TRANSACTION_NOT_FOUND",
      });
    }
    if (txRow.status !== "posted" || txRow.voided_at !== null) {
      throw new ConflictError(
        "Cannot link personal loan or shared expense to a voided or unposted transaction",
        { code: "TRANSACTION_VOIDED" },
      );
    }
    if (txRow.posting_kind === "balance_adjustment") {
      throw new ValidationError(
        "Cannot link personal loan or shared expense to a balance_adjustment transaction",
        { code: "BALANCE_ADJUSTMENT_FORBIDDEN" },
      );
    }

    if (input.visibility !== undefined && input.visibility !== txRow.visibility) {
      throw new ValidationError(
        "Visibility must match the linked transaction scope",
        { code: "SCOPE_MISMATCH" },
      );
    }
    const targetScope = await resolveTargetScope(tx, ctx, txRow.visibility);
    if (targetScope.scope_id !== txRow.scope_id) {
      throw new NotFoundError("Transaction not found in writable scope", {
        code: "TRANSACTION_NOT_FOUND",
      });
    }
    scope = targetScope;

    if (input.splitId) {
      const splitRes = await tx.client.query<SplitRow>(
        `SELECT id, transaction_id, amount_minor::text AS amount_minor
         FROM public.splits
         WHERE workspace_id = $1::uuid
           AND scope_id = $2::uuid
           AND id = $3::uuid
         LIMIT 1`,
        [scope.workspace_id, scope.scope_id, input.splitId],
      );
      splitRow = splitRes.rows[0] ?? null;
      if (!splitRow) {
        throw new NotFoundError("Split not found in active scope", {
          code: "SPLIT_NOT_FOUND",
        });
      }
      if (splitRow.transaction_id !== txRow.id) {
        throw new ValidationError(
          "splitId does not belong to the specified transactionId",
          { code: "INVALID_SPLIT_TRANSACTION" },
        );
      }
    }

    sourceAmountMinor = assertPgBigInt(
      BigInt(splitRow ? splitRow.amount_minor : txRow.amount_minor),
      "linked source amount",
    );

    if (
      (input.kind === "expense" || input.kind === "lent") &&
      sourceAmountMinor >= 0n
    ) {
      throw new ValidationError(
        `Personal loan kind "${input.kind}" requires a negative (outflow) transaction or split`,
        { code: "PERSONAL_LOAN_SIGN_MISMATCH" },
      );
    }
    if (input.kind === "borrowed" && sourceAmountMinor <= 0n) {
      throw new ValidationError(
        'Personal loan kind "borrowed" requires a positive (inflow) transaction or split',
        { code: "PERSONAL_LOAN_SIGN_MISMATCH" },
      );
    }

    currency = normalizeCurrency(txRow.currency);
    if (
      input.currency !== undefined &&
      normalizeCurrency(input.currency) !== currency
    ) {
      throw new ValidationError(
        "Currency must match the linked transaction currency",
        { code: "CURRENCY_MISMATCH" },
      );
    }
    occurredOn = input.occurredOn
      ? assertIsoDay(input.occurredOn)
      : assertIsoDay(String(txRow.booked_on).slice(0, 10));
  } else {
    scope = await resolveTargetScope(tx, ctx, input.visibility ?? "private");
    currency = normalizeCurrency(input.currency!);
    occurredOn = assertIsoDay(input.occurredOn!);
  }

  interface PlannedClaim {
    readonly party: LocalPartyDbRow;
    readonly principalMinor: bigint;
    readonly ownMinor: bigint;
    readonly dueOn: Day | null;
    readonly note: string | null;
  }

  const planned: PlannedClaim[] = [];
  const touchedPartiesById = new Map<Id, LocalPartyDbRow>();
  const defaultDueOn = input.dueOn ? assertIsoDay(input.dueOn) : null;
  const defaultNote =
    input.note !== undefined && input.note !== null && input.note.trim().length > 0
      ? input.note.trim()
      : null;
  if (defaultNote !== null) {
    assertNoCardSecretsInText(defaultNote, "note");
  }

  if (input.participants === undefined) {
    // Single claim mode
    const party = await resolveOrCreateLocalParty(tx, scope, {
      partyId: input.partyId,
      partyAlias: input.partyAlias,
    });
    touchedPartiesById.set(party.id, party);
    const principalMinor = assertPgBigInt(
      BigInt(input.principalMinor!),
      "principalMinor",
    );
    const ownMinor =
      input.kind === "expense" && input.ownMinor !== undefined
        ? assertPgBigInt(BigInt(input.ownMinor), "ownMinor")
        : 0n;
    planned.push({
      party,
      principalMinor,
      ownMinor,
      dueOn: defaultDueOn,
      note: defaultNote,
    });
  } else {
    // Multi-party split batch mode using deterministic allocateLargestRemainder
    const mode = input.splitMode ?? "equal";
    const includeOwn =
      input.kind === "expense" && Boolean(input.includeOwnShare ?? false);

    let totalMinor: bigint;
    if (input.totalMinor !== undefined) {
      totalMinor = assertPgBigInt(BigInt(input.totalMinor), "totalMinor");
    } else if (mode === "exact") {
      const ownExact = includeOwn
        ? assertPgBigInt(BigInt(input.ownExactMinor ?? "0"), "ownExactMinor")
        : 0n;
      let sum = ownExact;
      for (let i = 0; i < input.participants.length; i += 1) {
        const p = input.participants[i]!;
        if (p.exactMinor === undefined || p.exactMinor === null) {
          throw new ValidationError(
            `participants[${i}].exactMinor is required for "exact" split mode`,
            { code: "INVALID_EXACT_SHARE" },
          );
        }
        sum = assertPgBigInt(
          sum + BigInt(p.exactMinor),
          "exact participants sum",
        );
      }
      totalMinor = sum;
    } else if (sourceAmountMinor !== null) {
      totalMinor =
        sourceAmountMinor < 0n ? -sourceAmountMinor : sourceAmountMinor;
    } else {
      throw new ValidationError("totalMinor is required for unlinked splits", {
        code: "INVALID_SPLIT_TOTAL",
      });
    }

    const splitParticipants: Array<{
      readonly id: string;
      readonly isOwn?: boolean;
      readonly weight?: bigint;
      readonly exactMinor?: bigint;
    }> = [];

    if (includeOwn) {
      splitParticipants.push({
        id: "__own__",
        isOwn: true,
        ...(mode === "percentage" || mode === "weight"
          ? {
              weight: assertPgBigInt(
                BigInt(input.ownWeight ?? "1"),
                "ownWeight",
              ),
            }
          : {}),
        ...(mode === "exact"
          ? {
              exactMinor: assertPgBigInt(
                BigInt(input.ownExactMinor ?? "0"),
                "ownExactMinor",
              ),
            }
          : {}),
      });
    }

    for (let i = 0; i < input.participants.length; i += 1) {
      const p = input.participants[i]!;
      if (
        (mode === "percentage" || mode === "weight") &&
        (p.weight === undefined || p.weight === null)
      ) {
        throw new ValidationError(
          `participants[${i}].weight is required for "${mode}" split mode`,
          { code: "INVALID_SPLIT_WEIGHT" },
        );
      }
      if (
        mode === "exact" &&
        (p.exactMinor === undefined || p.exactMinor === null)
      ) {
        throw new ValidationError(
          `participants[${i}].exactMinor is required for "exact" split mode`,
          { code: "INVALID_EXACT_SHARE" },
        );
      }
      const canonicalIdentity = p.partyId
        ? p.partyId.trim().toLowerCase()
        : (p.partyAlias ?? "").trim().toLowerCase();
      splitParticipants.push({
        id: canonicalIdentity || `p:${i}`,
        isOwn: false,
        ...(mode === "percentage" || mode === "weight"
          ? { weight: assertPgBigInt(BigInt(p.weight!), `participant[${i}].weight`) }
          : {}),
        ...(mode === "exact"
          ? {
              exactMinor: assertPgBigInt(
                BigInt(p.exactMinor!),
                `participant[${i}].exactMinor`,
              ),
            }
          : {}),
      });
    }

    let splitResult;
    try {
      splitResult = splitPersonalExpense({
        totalMinor,
        mode,
        participants: splitParticipants,
        ...(txRow && sourceAmountMinor !== null
          ? {
              sourcePart: {
                transactionId: txRow.id,
                splitId: splitRow?.id ?? null,
                minor: sourceAmountMinor,
              },
            }
          : {}),
      });
    } catch (err) {
      if (
        err instanceof ValidationError &&
        err.code === "PERSONAL_LOAN_OVER_ALLOCATION"
      ) {
        throw new ConflictError(err.message, {
          code: "PERSONAL_LOAN_OVER_ALLOCATION",
        });
      }
      throw err;
    }

    // Resolve inline partyAliases in deterministic alphabetical order to prevent unique-index lock deadlocks
    const sortedAliasEntries = new Map<string, string>();
    for (const p of input.participants) {
      if (!p.partyId && p.partyAlias) {
        const trimmed = p.partyAlias.trim();
        const key = trimmed.toLowerCase();
        if (key.length > 0 && !sortedAliasEntries.has(key)) {
          sortedAliasEntries.set(key, trimmed);
        }
      }
    }
    const resolvedByAliasKey = new Map<string, LocalPartyDbRow>();
    for (const key of [...sortedAliasEntries.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const party = await resolveOrCreateLocalParty(tx, scope, {
        partyAlias: sortedAliasEntries.get(key)!,
      });
      resolvedByAliasKey.set(key, party);
      touchedPartiesById.set(party.id, party);
    }

    const counterpartyShares = splitResult.shares.filter((s) => !s.isOwn);
    for (let i = 0; i < input.participants.length; i += 1) {
      const p = input.participants[i]!;
      const share = counterpartyShares[i]!;
      const aliasKey = !p.partyId && p.partyAlias ? p.partyAlias.trim().toLowerCase() : null;
      const party =
        aliasKey !== null && resolvedByAliasKey.has(aliasKey)
          ? resolvedByAliasKey.get(aliasKey)!
          : await resolveOrCreateLocalParty(tx, scope, {
              partyId: p.partyId,
              partyAlias: p.partyAlias,
            });
      touchedPartiesById.set(party.id, party);
      const pNote =
        p.note !== undefined
          ? p.note && p.note.trim().length > 0
            ? p.note.trim()
            : null
          : defaultNote;
      if (pNote !== null) {
        assertNoCardSecretsInText(pNote, "note");
      }
      planned.push({
        party,
        principalMinor: share.minor,
        ownMinor: i === 0 ? splitResult.ownMinor : 0n,
        dueOn:
          p.dueOn !== undefined
            ? p.dueOn
              ? assertIsoDay(p.dueOn)
              : null
            : defaultDueOn,
        note: pNote,
      });
    }
  }

  // Enforce shared liability/rental allocation ceiling under transactions FOR UPDATE lock
  // so one inflow/outflow can never simultaneously back a rental deposit/receipt AND a personal loan.
  if (txRow) {
    let plannedSum = 0n;
    for (const item of planned) {
      plannedSum = assertPgBigInt(
        plannedSum + item.principalMinor + item.ownMinor,
        "planned personal loans sum",
      );
    }
    const ceilingRes = await tx.client.query<{
      rr_sum: string;
      dep_sum: string;
      pl_sum: string;
      ps_sum: string;
      split_rr_sum: string;
      split_pl_sum: string;
    }>(
      `SELECT
         COALESCE((
           SELECT SUM(rr.minor)
           FROM public.rent_receipts AS rr
           WHERE rr.workspace_id = $1::uuid
             AND rr.scope_id = $2::uuid
             AND rr.transaction_id = $3::uuid
         ), 0)::text AS rr_sum,
         COALESCE((
           SELECT SUM(d.minor)
           FROM public.rental_deposits AS d
           WHERE d.workspace_id = $1::uuid
             AND d.scope_id = $2::uuid
             AND d.transaction_id = $3::uuid
         ), 0)::text AS dep_sum,
         COALESCE((
           SELECT SUM(pl.principal_minor + pl.own_minor)
           FROM public.personal_loans AS pl
           WHERE pl.workspace_id = $1::uuid
             AND pl.scope_id = $2::uuid
             AND pl.transaction_id = $3::uuid
         ), 0)::text AS pl_sum,
         COALESCE((
           SELECT SUM(ps.amount_minor)
           FROM public.personal_settlements AS ps
           WHERE ps.workspace_id = $1::uuid
             AND ps.scope_id = $2::uuid
             AND ps.transaction_id = $3::uuid
         ), 0)::text AS ps_sum,
         COALESCE((
           SELECT SUM(rr.minor)
           FROM public.rent_receipts AS rr
           WHERE rr.workspace_id = $1::uuid
             AND rr.scope_id = $2::uuid
             AND rr.transaction_id = $3::uuid
             AND $4::uuid IS NOT NULL
             AND rr.split_id = $4::uuid
         ), 0)::text AS split_rr_sum,
         COALESCE((
           SELECT SUM(pl.principal_minor + pl.own_minor)
           FROM public.personal_loans AS pl
           WHERE pl.workspace_id = $1::uuid
             AND pl.scope_id = $2::uuid
             AND pl.transaction_id = $3::uuid
             AND $4::uuid IS NOT NULL
             AND pl.split_id = $4::uuid
         ), 0)::text AS split_pl_sum`,
      [scope.workspace_id, scope.scope_id, txRow.id, splitRow?.id ?? null],
    );
    const c = ceilingRes.rows[0]!;
    const rrSum = BigInt(c.rr_sum);
    const depSum = BigInt(c.dep_sum);
    const plSum = BigInt(c.pl_sum);
    const psSum = BigInt(c.ps_sum);
    const txRaw = BigInt(txRow.amount_minor);
    const txAbs = txRaw < 0n ? -txRaw : txRaw;
    if (
      (rrSum > 0n || depSum > 0n) &&
      rrSum + depSum + plSum + psSum + plannedSum > txAbs
    ) {
      throw new ConflictError(
        "Combined personal loans, personal settlements, rent receipts, and rental deposits exceed linked transaction amount",
        { code: "OVER_ALLOCATED" },
      );
    }
    if (splitRow) {
      const splitRrSum = BigInt(c.split_rr_sum);
      const splitPlSum = BigInt(c.split_pl_sum);
      const splitRaw = BigInt(splitRow.amount_minor);
      const splitAbs = splitRaw < 0n ? -splitRaw : splitRaw;
      if (splitRrSum > 0n && splitRrSum + splitPlSum + plannedSum > splitAbs) {
        throw new ConflictError(
          "Combined personal loans and rent receipts exceed linked split amount",
          { code: "OVER_ALLOCATED" },
        );
      }
    }
  }

  // Insert claims sequentially (DB trigger under transactions FOR UPDATE lock enforces
  // sign, currency, no-mix expense/lent, and over-allocation atomically)
  const insertedClaims: PersonalLoanDto[] = [];
  for (const item of planned) {
    const insRes = await tx.client.query<Omit<PersonalLoanDbRow, "party_alias">>(
      `INSERT INTO public.personal_loans (
         workspace_id,
         scope_id,
         owner_user_id,
         visibility,
         party_id,
         kind,
         principal_minor,
         currency,
         due_on,
         transaction_id,
         split_id,
         own_minor,
         occurred_on,
         note
       )
       VALUES (
         $1::uuid,
         $2::uuid,
         $3::uuid,
         $4::text,
         $5::uuid,
         $6::text,
         $7::bigint,
         $8::text,
         $9::date,
         $10::uuid,
         $11::uuid,
         $12::bigint,
         $13::date,
         $14::text
       )
       RETURNING
         id, workspace_id, scope_id, owner_user_id, visibility,
         party_id, kind, principal_minor::text AS principal_minor, currency,
         due_on::text AS due_on, transaction_id, split_id,
         own_minor::text AS own_minor, occurred_on::text AS occurred_on,
         note, created_at, updated_at, revision::text AS revision`,
      [
        scope.workspace_id,
        scope.scope_id,
        scope.owner_user_id,
        scope.visibility,
        item.party.id,
        input.kind,
        item.principalMinor.toString(10),
        currency,
        item.dueOn,
        txRow?.id ?? null,
        splitRow?.id ?? null,
        item.ownMinor.toString(10),
        occurredOn,
        item.note,
      ],
    );
    insertedClaims.push(
      mapPersonalLoanDto({
        ...insRes.rows[0]!,
        party_alias: item.party.alias,
      }),
    );
  }

  // Compute updated linked transaction perspective if linked
  let perspective: PersonalLoanTransactionPerspectiveDto | null = null;
  if (txRow && sourceAmountMinor !== null) {
    const allLinkedRes = await tx.client.query<{
      id: string;
      kind: PersonalLoanKind;
      principal_minor: string;
      own_minor: string;
    }>(
      `SELECT
         id,
         kind,
         principal_minor::text AS principal_minor,
         own_minor::text AS own_minor
       FROM public.personal_loans
       WHERE workspace_id = $1::uuid
         AND scope_id = $2::uuid
         AND transaction_id = $3::uuid
         AND split_id IS NOT DISTINCT FROM $4::uuid
       ORDER BY created_at ASC, id ASC`,
      [scope.workspace_id, scope.scope_id, txRow.id, splitRow?.id ?? null],
    );
    const persp = computePersonalExpensePerspectives({
      cashflowMinor: sourceAmountMinor,
      claims: allLinkedRes.rows.map((r) => ({
        kind: r.kind,
        principalMinor: BigInt(r.principal_minor),
        ownMinor: BigInt(r.own_minor),
      })),
    });
    perspective = {
      transactionId: txRow.id,
      splitId: splitRow?.id ?? null,
      currency,
      bookedOn: assertIsoDay(String(txRow.booked_on).slice(0, 10)),
      payee: txRow.payee,
      cashflowMinor: persp.cashflowMinor.toString(10),
      ownMinor: persp.ownStandardMinor.toString(10),
      ownStandardMinor: persp.ownStandardMinor.toString(10),
      ownCautiousMinor: persp.ownCautiousMinor.toString(10),
      receivableMinor: persp.receivableMinor.toString(10),
      payableMinor: persp.payableMinor.toString(10),
      incomeMinor: persp.incomeMinor.toString(10),
      claimIds: allLinkedRes.rows.map((r) => r.id),
    };
  }

  await recalculateScopeWealthFromDays(tx, ctx, scope, [occurredOn]);

  schedulePersonalLoanAudit(tx, auditOptions, {
    actor: ctx.user_id,
    action: "personal_loans.claim.create",
    result: "success",
    scope,
  });

  return {
    claims: insertedClaims,
    parties: [...touchedPartiesById.values()].map(mapLocalPartyDto),
    perspective,
  };
}

export async function deletePersonalLoan(
  tx: Tx,
  ctx: Ctx,
  id: Id,
  auditOptions: PersonalLoanAuditOptions = {},
): Promise<void> {
  assertWriterRole(ctx);
  if (!isUuid(id)) {
    throw new ValidationError("Invalid personal loan id: expected UUID", {
      code: "INVALID_UUID",
    });
  }

  const delRes = await tx.client.query<{
    id: string;
    workspace_id: string;
    scope_id: string;
    owner_user_id: string;
    visibility: Visibility;
    occurred_on: string;
  }>(
    `DELETE FROM public.personal_loans
     WHERE id = $1::uuid
     RETURNING id, workspace_id, scope_id, owner_user_id, visibility, occurred_on::text AS occurred_on`,
    [id],
  );
  const deleted = delRes.rows[0];
  if (!deleted) {
    throw new NotFoundError("Personal loan claim not found in active scope", {
      code: "PERSONAL_LOAN_NOT_FOUND",
    });
  }

  const deletedScope: Scope = {
    workspace_id: deleted.workspace_id,
    scope_id: deleted.scope_id,
    owner_user_id: deleted.owner_user_id,
    visibility: deleted.visibility,
  };
  await recalculateScopeWealthFromDays(tx, ctx, deletedScope, [
    assertIsoDay(String(deleted.occurred_on).slice(0, 10)),
  ]);

  schedulePersonalLoanAudit(tx, auditOptions, {
    actor: ctx.user_id,
    action: "personal_loans.claim.delete",
    result: "success",
    scope: deletedScope,
  });
}

// =============================================================================
// 3. Fastify Route Registration
// =============================================================================

export function registerPersonalLoanRoutes(
  app: FastifyInstance,
  options: RegisterPersonalLoanRoutesOptions = {},
): void {
  const baseAudit = {
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
    ...(options.auditEnabled !== undefined
      ? { auditEnabled: options.auditEnabled }
      : {}),
  };

  registerV1Route(app, {
    method: "GET",
    path: "/local-parties",
    scope: "read:transactions",
    moduleKey: "personal_loans",
    summary: "List local pseudonyms visible in the active scope view",
    tags: ["personal-loans"],
    querySchema: ListLocalPartiesQuerySchema,
    responseSchema: ListLocalPartiesResponseSchema,
    handler: async ({ query, withScope: run }) => ({
      statusCode: 200,
      body: await run((tx) => listLocalParties(tx, query)),
    }),
  });

  registerV1Route(app, {
    method: "POST",
    path: "/local-parties",
    scope: "write:transactions",
    moduleKey: "personal_loans",
    idempotent: true,
    summary:
      "Create a local pseudonym without external user account, email, phone, or automated contact",
    tags: ["personal-loans"],
    bodySchema: CreateLocalPartyBodySchema,
    responseSchema: LocalPartyResponseSchema,
    handler: async ({ request, ctx, body, withScope: run }) => {
      const party = await run((tx) =>
        createLocalParty(tx, ctx, body, {
          ...baseAudit,
          ...getRequestAuditMeta(request),
        }),
      );
      return {
        statusCode: 201,
        body: { party } satisfies LocalPartyResponseDto,
      };
    },
  });

  registerV1Route(app, {
    method: "GET",
    path: "/personal-loans",
    scope: "read:transactions",
    moduleKey: "personal_loans",
    summary:
      "List personal expense receivables and private loans with separate cashflow, standard own-cost, and cautious perspectives",
    tags: ["personal-loans"],
    querySchema: ListPersonalLoansQuerySchema,
    responseSchema: ListPersonalLoansResponseSchema,
    handler: async ({ query, withScope: run }) => ({
      statusCode: 200,
      body: await run((tx) => listPersonalLoans(tx, query)),
    }),
  });

  registerV1Route(app, {
    method: "POST",
    path: "/personal-loans",
    scope: "write:transactions",
    moduleKey: "personal_loans",
    idempotent: true,
    summary:
      "Record a shared expense split (equal, percentage/weight, or exact) or private loan linked to a transaction/split or standalone",
    tags: ["personal-loans"],
    bodySchema: CreatePersonalLoanBodySchema,
    responseSchema: CreatePersonalLoanResponseSchema,
    handler: async ({ request, ctx, body, withScope: run }) => ({
      statusCode: 201,
      body: await run((tx) =>
        createPersonalLoans(tx, ctx, body, {
          ...baseAudit,
          ...getRequestAuditMeta(request),
        }),
      ),
    }),
  });

  registerV1Route(app, {
    method: "DELETE",
    path: "/personal-loans/:id",
    scope: "write:transactions",
    moduleKey: "personal_loans",
    idempotent: true,
    summary: "Delete a personal loan or shared expense claim",
    tags: ["personal-loans"],
    paramsSchema: PersonalLoanIdParamsSchema,
    responseSchema: NoContentResponseSchema,
    handler: async ({ request, ctx, params, withScope: run }) => {
      await run((tx) =>
        deletePersonalLoan(tx, ctx, params.id, {
          ...baseAudit,
          ...getRequestAuditMeta(request),
        }),
      );
      return { statusCode: 204 };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/personal-loans/settlements",
    scope: "write:transactions",
    moduleKey: "personal_loans",
    idempotent: true,
    summary:
      "Record bank/cash repayments, mutual claim offsets, or dated write-offs with exact FX and explicit surplus handling",
    tags: ["personal-loans"],
    bodySchema: CreatePersonalLoanSettlementsBodySchema,
    responseSchema: CreatePersonalLoanSettlementsResponseSchema,
    prepare: ({ body, withScope: run }) =>
      prepareSettleClaimsFx({
        entries: (body as CreatePersonalLoanSettlementsBodyDto).entries,
        ...(options.fxOptions ? { fxOptions: options.fxOptions } : {}),
        withScope: run,
      }),
    handler: async ({ request, ctx, body, prepared, withScope: run }) => {
      const entries: Settlement[] = (
        body as CreatePersonalLoanSettlementsBodyDto
      ).entries.map((e) => ({
        day: assertIsoDay(e.day),
        kind: e.kind,
        claimId: e.claimId,
        amount: {
          minor: assertPgBigInt(BigInt(e.amountMinor), "amountMinor"),
          currency: normalizeCurrency(e.currency),
        },
        transactionId: e.transactionId ?? null,
        counterClaimId: e.counterClaimId ?? null,
        fx: e.fx
          ? {
              instrument: e.fx.instrument,
              currency: normalizeCurrency(e.fx.currency),
              value: { n: BigInt(e.fx.n), d: BigInt(e.fx.d) },
              at: e.fx.at,
              source: e.fx.source,
              basis: e.fx.basis,
            }
          : null,
        cashAccountId: e.cashAccountId ?? null,
        categoryId: e.categoryId ?? null,
        surplusDecision: e.surplusDecision ?? null,
        note: e.note ?? null,
      }));
      const result = await run((tx) =>
        settleClaimsDetailed(tx, entries, {
          ctx,
          ...(prepared ? { writeOffBaseFx: prepared } : {}),
          ...baseAudit,
          ...getRequestAuditMeta(request),
        }),
      );
      return {
        statusCode: 201,
        body: formatSettleClaimsResponse(result),
      };
    },
  });

  registerV1Route(app, {
    method: "POST",
    path: "/personal-loans/:id/valuations",
    scope: "write:transactions",
    moduleKey: "personal_loans",
    idempotent: true,
    summary:
      "Record or update an estimated recoverable value for an overdue personal receivable",
    tags: ["personal-loans"],
    paramsSchema: PersonalLoanIdParamsSchema,
    bodySchema: UpsertClaimValuationBodySchema,
    responseSchema: UpsertClaimValuationResponseSchema,
    handler: async ({ request, ctx, params, body, withScope: run }) => ({
      statusCode: 201,
      body: await run((tx) =>
        upsertClaimValuation(tx, ctx, params.id, body, {
          ...baseAudit,
          ...getRequestAuditMeta(request),
        }),
      ),
    }),
  });

  registerV1Route(app, {
    method: "POST",
    path: "/personal-loans/:id/share",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "personal_loans",
    idempotent: true,
    summary:
      "Selectively publish ONLY the confirmed shareable portion of a private claim into M2 household settlements without exposing local pseudonyms or private history",
    tags: ["personal-loans", "settlements"],
    paramsSchema: PersonalLoanIdParamsSchema,
    bodySchema: SharePersonalLoanBodySchema,
    responseSchema: SharePersonalLoanResponseSchema,
    handler: async ({ request, ctx, params, body, withScope: run }) => ({
      statusCode: 201,
      body: await run((tx) =>
        sharePersonalLoan(tx, ctx, params.id, body, {
          ...baseAudit,
          ...getRequestAuditMeta(request),
          ...(options.keyring ? { keyring: options.keyring } : {}),
          ...(options.storage ? { storage: options.storage } : {}),
          ...(options.bufferDir ? { bufferDir: options.bufferDir } : {}),
        }),
      ),
    }),
  });
}
