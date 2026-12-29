import crypto from "node:crypto";
import {
  type AllowanceEntryDto,
  AllowanceEntryParamsSchema,
  type AllowanceEntryResponseDto,
  AllowanceEntryResponseSchema,
  type AllowanceGrantResponseDto,
  AllowanceGrantResponseSchema,
  type AllowanceGuardianDto,
  AllowanceGuardianParamsSchema,
  type AllowanceGuardianResponseDto,
  AllowanceGuardianResponseSchema,
  type AllowanceJarDto,
  type AllowanceListResponseDto,
  AllowanceListResponseSchema,
  type AllowanceProgramDetailResponseDto,
  AllowanceProgramDetailResponseSchema,
  type AllowanceProgramDto,
  AllowanceProgramIdParamsSchema,
  AssignAllowanceGuardianBodySchema,
  CreateAllowanceEntryBodySchema,
  CreateAllowanceProgramBodySchema,
  GrantAllowanceBodySchema,
  ReconcileAllowanceBodySchema,
  UpdateAllowanceEntryStateBodySchema,
} from "@tresorium/contracts";
import type { Ctx } from "@tresorium/core";
import {
  type AllowanceCadence,
  type AllowanceEntryKind,
  type AllowanceEntryState,
  type AllowanceGuardianStatus,
  assertIsoDay,
  assertPgBigInt,
  computeNextAllowanceDate,
  ConflictError,
  type Day,
  formatAllowanceOccurrence,
  type Id,
  type Jar,
  type Money,
  NotFoundError,
  normalizeAllowanceAlias,
  normalizeAllowanceCurrency,
  partitionAllowanceAmount,
  type Scope,
  type SourcePart,
  ValidationError,
  validateAllowanceJarBps,
  type Visibility,
} from "@tresorium/core";
import type { Tx } from "@tresorium/db";
import type { FastifyInstance } from "fastify";
import { getTodayInTimeZone } from "./accounts.js";
import { AUDIT_ACTIONS, type AuditDb, audit } from "./audit.js";
import {
  ALLOWANCE_GRANT_JOB_KIND,
  getJobHandler,
  type JobHandler,
  registerJobHandler,
  syncAllowanceProgramGrantSchedule,
} from "./jobs.js";
import { registerV1Route } from "./routes.js";

export interface RegisterAllowanceRoutesOptions {
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
}

interface AllowanceProgramDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly alias: string;
  readonly currency: string;
  readonly guardian_id: string;
  readonly cadence: AllowanceCadence;
  readonly default_grant_minor: string | null;
  readonly next_on: Date | string | null;
  readonly archived_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly revision: string;
}

interface AllowanceJarDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly program_id: string;
  readonly name: string;
  readonly sort_order: number;
  readonly goal_minor: string | null;
  readonly bps: string;
  readonly archived_at: Date | string | null;
  readonly revision: string;
  readonly balance_minor?: string;
}

interface AllowanceGuardianDbRow {
  readonly id: string;
  readonly program_id: string;
  readonly guardian_user_id: string;
  readonly assigned_by_user_id: string;
  readonly status: AllowanceGuardianStatus;
  readonly revoked_at: Date | string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

interface AllowanceEntryDbRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly scope_id: string;
  readonly owner_user_id: string;
  readonly visibility: Visibility;
  readonly program_id: string;
  readonly jar_id: string;
  readonly entry_kind: AllowanceEntryKind;
  readonly occurrence: string | null;
  readonly occurred_on: Date | string;
  readonly minor: string;
  readonly title: string;
  readonly state: AllowanceEntryState;
  readonly transaction_id: string | null;
  readonly split_id: string | null;
  readonly created_at: Date | string;
  readonly revision: string;
}

function toIsoDay(value: Date | string): Day {
  if (value instanceof Date) {
    // Use local calendar parts because pg parses PostgreSQL DATE into local midnight
    const year = value.getFullYear().toString(10).padStart(4, "0");
    const month = (value.getMonth() + 1).toString(10).padStart(2, "0");
    const day = value.getDate().toString(10).padStart(2, "0");
    return assertIsoDay(`${year}-${month}-${day}`);
  }
  return assertIsoDay(String(value).slice(0, 10));
}

function toIsoDayOrNull(value: Date | string | null | undefined): Day | null {
  if (value === null || value === undefined) return null;
  return toIsoDay(value);
}

function toIsoTs(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toIsoTsOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toIsoTs(value);
}

function mapJarDto(row: AllowanceJarDbRow, balanceMinor: bigint): AllowanceJarDto {
  return {
    id: row.id,
    programId: row.program_id,
    name: row.name,
    sortOrder: Number(row.sort_order),
    bps: Number(row.bps),
    goalMinor: row.goal_minor !== null ? String(row.goal_minor) : null,
    balanceMinor: balanceMinor.toString(10),
    revision: String(row.revision),
  };
}

function mapGuardianDto(row: AllowanceGuardianDbRow): AllowanceGuardianDto {
  return {
    id: row.id,
    programId: row.program_id,
    guardianUserId: row.guardian_user_id,
    assignedByUserId: row.assigned_by_user_id,
    status: row.status,
    revokedAt: toIsoTsOrNull(row.revoked_at),
    createdAt: toIsoTs(row.created_at),
    revision: String(row.revision),
  };
}

function mapEntryDto(row: AllowanceEntryDbRow): AllowanceEntryDto {
  return {
    id: row.id,
    programId: row.program_id,
    jarId: row.jar_id,
    entryKind: row.entry_kind,
    occurrence: row.occurrence,
    occurredOn: toIsoDay(row.occurred_on),
    minor: String(row.minor),
    title: row.title,
    state: row.state,
    transactionId: row.transaction_id,
    splitId: row.split_id,
    createdAt: toIsoTs(row.created_at),
    revision: String(row.revision),
  };
}

function mapProgramDto(
  row: AllowanceProgramDbRow,
  totalBalanceMinor: bigint,
): AllowanceProgramDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    scopeId: row.scope_id,
    visibility: row.visibility,
    alias: row.alias,
    currency: row.currency,
    guardianId: row.guardian_id,
    cadence: row.cadence,
    defaultGrantMinor:
      row.default_grant_minor !== null ? String(row.default_grant_minor) : null,
    nextOn: toIsoDayOrNull(row.next_on),
    totalBalanceMinor: totalBalanceMinor.toString(10),
    archivedAt: toIsoTsOrNull(row.archived_at),
    createdAt: toIsoTs(row.created_at),
    updatedAt: toIsoTs(row.updated_at),
    revision: String(row.revision),
  };
}

interface GuardedAllowanceIdempotencyRecord<TResponse> {
  readonly __allowanceGuardV1: true;
  readonly programId: string;
  readonly payload: TResponse;
}

function makeAllowanceIdempotencyHooks<TResponse>(
  extractProgramId: (body: TResponse) => string,
) {
  return {
    storeIdempotencyResponse: async ({
      body,
    }: {
      readonly tx: Tx;
      readonly ctx: Ctx;
      readonly idempotencyRowId: string;
      readonly body: TResponse;
    }): Promise<GuardedAllowanceIdempotencyRecord<TResponse>> => ({
      __allowanceGuardV1: true,
      programId: extractProgramId(body),
      payload: body,
    }),
    restoreIdempotencyResponse: async ({
      tx,
      ctx,
      stored,
    }: {
      readonly tx: Tx;
      readonly ctx: Ctx;
      readonly idempotencyRowId: string;
      readonly stored: unknown;
    }): Promise<TResponse> => {
      if (
        typeof stored !== "object" ||
        stored === null ||
        (stored as Record<string, unknown>).__allowanceGuardV1 !== true ||
        typeof (stored as Record<string, unknown>).programId !== "string"
      ) {
        throw new NotFoundError("Allowance program not found", {
          code: "NOT_FOUND",
        });
      }
      const record = stored as GuardedAllowanceIdempotencyRecord<TResponse>;
      const authRes = await tx.client.query<{ ok: boolean | null }>(
        `SELECT app_rls.is_active_allowance_guardian($1::uuid, $2::uuid) AS ok`,
        [ctx.workspace_id, record.programId],
      );
      if (authRes.rows[0]?.ok !== true) {
        throw new NotFoundError("Allowance program not found", {
          code: "NOT_FOUND",
        });
      }
      return record.payload;
    },
  };
}

async function hasRunnableAllowanceSchedule(
  tx: Tx,
  programId: Id,
): Promise<boolean> {
  const res = await tx.client.query<{ has_sched: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM public.job_schedules AS js
       JOIN public.allowance_guardians AS ag
         ON ag.workspace_id = js.workspace_id
        AND ag.program_id = js.resource_id
        AND ag.guardian_user_id = js.actor_user_id
        AND ag.status = 'active'
        AND ag.revoked_at IS NULL
       JOIN public.memberships AS m
         ON m.workspace_id = js.workspace_id
        AND m.user_id = js.actor_user_id
        AND m.status = 'active'
        AND m.role IN ('owner', 'member')
        AND m.role = js.actor_role
        AND m.epoch = js.actor_epoch
       WHERE js.workspace_id = app_rls.ctx_workspace_id()
         AND js.kind = $1::text
         AND js.resource_id = $2::uuid
         AND js.enabled = true
     ) AS has_sched`,
    [ALLOWANCE_GRANT_JOB_KIND, programId],
  );
  return res.rows[0]?.has_sched === true;
}

async function loadProgramRowOr404(
  tx: Tx,
  programId: Id,
  forUpdate = false,
): Promise<AllowanceProgramDbRow> {
  const res = await tx.client.query<AllowanceProgramDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            alias, currency, guardian_id, cadence,
            default_grant_minor::text AS default_grant_minor,
            next_on::text AS next_on, archived_at, created_at, updated_at,
            revision::text AS revision
     FROM public.allowance_programs
     WHERE id = $1::uuid
     ${forUpdate ? "FOR UPDATE" : ""}`,
    [programId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError("Allowance program not found", {
      code: "NOT_FOUND",
    });
  }
  return row;
}

async function loadProgramJarsWithBalances(
  tx: Tx,
  programId: Id,
): Promise<{
  readonly jarRows: readonly AllowanceJarDbRow[];
  readonly jarDtos: readonly AllowanceJarDto[];
  readonly domainJars: Jar[];
  readonly totalBalanceMinor: bigint;
}> {
  const res = await tx.client.query<AllowanceJarDbRow>(
    `SELECT j.id, j.workspace_id, j.scope_id, j.owner_user_id, j.visibility,
            j.program_id, j.name, j.sort_order,
            j.goal_minor::text AS goal_minor,
            j.bps::text AS bps,
            j.archived_at,
            j.revision::text AS revision,
            COALESCE((
              SELECT SUM(e.minor)
              FROM public.allowance_entries AS e
              WHERE e.workspace_id = j.workspace_id
                AND e.scope_id = j.scope_id
                AND e.program_id = j.program_id
                AND e.jar_id = j.id
                AND e.state IN ('approved', 'reconciled')
            ), 0)::text AS balance_minor
     FROM public.allowance_jars AS j
     WHERE j.program_id = $1::uuid
       AND j.archived_at IS NULL
     ORDER BY j.sort_order ASC, j.created_at ASC, j.id ASC`,
    [programId],
  );

  let totalBalanceMinor = 0n;
  const jarDtos: AllowanceJarDto[] = [];
  const domainJars: Jar[] = [];

  for (const r of res.rows) {
    const bal = assertPgBigInt(BigInt(r.balance_minor ?? "0"), "jar.balance");
    totalBalanceMinor += bal;
    jarDtos.push(mapJarDto(r, bal));
    domainJars.push({
      id: r.id,
      bps: BigInt(r.bps),
      balance: bal,
      name: r.name,
      goalMinor: r.goal_minor !== null ? BigInt(r.goal_minor) : null,
    });
  }

  return { jarRows: res.rows, jarDtos, domainJars, totalBalanceMinor };
}

export interface GrantAllowanceOptions {
  readonly occurredOn?: Day;
  readonly title?: string;
}

export interface GrantAllowanceDetailedResult {
  readonly replayed: boolean;
  readonly domainJars: Jar[];
  readonly jarDtos: readonly AllowanceJarDto[];
  readonly entries: readonly AllowanceEntryDto[];
}

export async function grantAllowanceDetailed(
  tx: Tx,
  programId: Id,
  amount: Money,
  occurrence: string,
  options: GrantAllowanceOptions = {},
): Promise<GrantAllowanceDetailedResult> {
  const safeOccurrence = occurrence.trim();
  if (safeOccurrence.length < 1 || safeOccurrence.length > 64) {
    throw new ValidationError(
      "Allowance grant occurrence must be between 1 and 64 characters",
      { code: "INVALID_ALLOWANCE_OCCURRENCE" },
    );
  }
  const safeAmount = assertPgBigInt(amount.minor, "allowance.amountMinor");
  if (safeAmount <= 0n) {
    throw new ValidationError("Allowance grant amount must be positive", {
      code: "INVALID_ALLOWANCE_AMOUNT",
    });
  }
  const currency = normalizeAllowanceCurrency(amount.currency);

  const program = await loadProgramRowOr404(tx, programId, true);
  if (program.archived_at !== null) {
    throw new ConflictError("Allowance program is archived", {
      code: "ALLOWANCE_PROGRAM_ARCHIVED",
    });
  }
  if (program.currency !== currency) {
    throw new ValidationError(
      `Allowance grant currency (${currency}) must match program currency (${program.currency})`,
      { code: "ALLOWANCE_CURRENCY_MISMATCH" },
    );
  }

  // Check if this (program, occurrence) was already granted (strict idempotency!)
  const existingGrantRes = await tx.client.query<AllowanceEntryDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            program_id, jar_id, entry_kind, occurrence, occurred_on::text AS occurred_on,
            minor::text AS minor, title, state, transaction_id, split_id,
            created_at, revision::text AS revision
     FROM public.allowance_entries
     WHERE program_id = $1::uuid
       AND entry_kind = 'grant'
       AND occurrence = $2::text
       AND state <> 'voided'
     ORDER BY created_at ASC, id ASC`,
    [programId, safeOccurrence],
  );
  if (existingGrantRes.rows.length > 0) {
    const loaded = await loadProgramJarsWithBalances(tx, programId);
    return {
      replayed: true,
      domainJars: loaded.domainJars,
      jarDtos: loaded.jarDtos,
      entries: existingGrantRes.rows.map(mapEntryDto),
    };
  }

  const jarsLoaded = await loadProgramJarsWithBalances(tx, programId);
  if (jarsLoaded.jarRows.length === 0) {
    throw new ValidationError("Allowance program has no active jars", {
      code: "INVALID_ALLOWANCE_JARS",
    });
  }

  const jarBps = jarsLoaded.jarRows.map((j) => BigInt(j.bps));
  const allocations = partitionAllowanceAmount(safeAmount, jarBps);

  let occurredOn: Day;
  if (options.occurredOn !== undefined) {
    occurredOn = assertIsoDay(options.occurredOn);
  } else {
    const tzRes = await tx.client.query<{ timezone: string }>(
      `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
    );
    occurredOn = getTodayInTimeZone(tzRes.rows[0]?.timezone?.trim() || "UTC");
  }

  const baseTitle =
    options.title?.trim() || `Allowance grant (${safeOccurrence})`;

  const createdEntries: AllowanceEntryDto[] = [];
  for (let i = 0; i < jarsLoaded.jarRows.length; i += 1) {
    const jar = jarsLoaded.jarRows[i]!;
    const partMinor = allocations[i]!;
    if (partMinor === 0n) continue;

    const entryId = crypto.randomUUID();
    const inserted = await tx.client.query<AllowanceEntryDbRow>(
      `INSERT INTO public.allowance_entries (
         id, workspace_id, scope_id, owner_user_id, visibility,
         program_id, jar_id, entry_kind, occurrence, occurred_on,
         minor, title, state
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
         $6::uuid, $7::uuid, 'grant', $8::text, $9::date,
         $10::bigint, $11::text, 'approved'
       )
       RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                 program_id, jar_id, entry_kind, occurrence, occurred_on::text AS occurred_on,
                 minor::text AS minor, title, state, transaction_id, split_id,
                 created_at, revision::text AS revision`,
      [
        entryId,
        program.workspace_id,
        program.scope_id,
        program.owner_user_id,
        program.visibility,
        program.id,
        jar.id,
        safeOccurrence,
        occurredOn,
        partMinor.toString(10),
        baseTitle,
      ],
    );
    createdEntries.push(mapEntryDto(inserted.rows[0]!));
  }

  const finalJars = await loadProgramJarsWithBalances(tx, programId);
  return {
    replayed: false,
    domainJars: finalJars.domainJars,
    jarDtos: finalJars.jarDtos,
    entries: createdEntries,
  };
}

/**
 * M3v2-53 public contract: partitions an allowance grant across program jars
 * using exact largest-remainder bigint arithmetic with strict `(program, occurrence, jar)`
 * idempotency and zero impact on household `accounts` or `wealth_days`.
 */
export async function grantAllowance(
  tx: Tx,
  programId: Id,
  amount: Money,
  occurrence: string,
  options: GrantAllowanceOptions = {},
): Promise<Jar[]> {
  const result = await grantAllowanceDetailed(
    tx,
    programId,
    amount,
    occurrence,
    options,
  );
  return result.domainJars;
}

/**
 * M3v2-53 public contract: reconciles a single allowance entry with one real
 * bank transaction or split (`SourcePart`) in the caller's visible scope.
 * - Prevents double-coverage on both the allowance entry AND the bank tx/split (409).
 * - Never elevates transaction visibility: foreign/private transactions return 404.
 */
export async function reconcileAllowance(
  tx: Tx,
  entryId: Id,
  part: SourcePart,
): Promise<void> {
  const safeMinor = assertPgBigInt(part.minor, "allowance.reconcile.minor");
  if (safeMinor <= 0n) {
    throw new ValidationError("Reconciled allowance amount must be positive", {
      code: "INVALID_ALLOWANCE_AMOUNT",
    });
  }

  const entryRes = await tx.client.query<AllowanceEntryDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            program_id, jar_id, entry_kind, occurrence, occurred_on::text AS occurred_on,
            minor::text AS minor, title, state, transaction_id, split_id,
            created_at, revision::text AS revision
     FROM public.allowance_entries
     WHERE id = $1::uuid
     FOR UPDATE`,
    [entryId],
  );
  const entry = entryRes.rows[0];
  if (!entry) {
    throw new NotFoundError("Allowance entry not found", { code: "NOT_FOUND" });
  }

  if (entry.state === "reconciled" || entry.transaction_id !== null) {
    throw new ConflictError("Allowance entry is already reconciled", {
      code: "ALLOWANCE_ALREADY_RECONCILED",
    });
  }
  if (entry.state === "rejected" || entry.state === "voided") {
    throw new ConflictError(
      `Allowance entry in state '${entry.state}' cannot be reconciled`,
      { code: "ALLOWANCE_INVALID_STATE" },
    );
  }

  const entryRawMinor = BigInt(entry.minor);
  const entryAbsMinor = entryRawMinor < 0n ? -entryRawMinor : entryRawMinor;
  if (safeMinor !== entryAbsMinor) {
    throw new ValidationError(
      `Reconciled minor (${safeMinor.toString(10)}) must match allowance entry amount (${entryAbsMinor.toString(10)})`,
      { code: "ALLOWANCE_AMOUNT_MISMATCH" },
    );
  }

  const program = await loadProgramRowOr404(tx, entry.program_id, false);

  // Query public.transactions strictly under caller's own RLS (never elevates visibility!)
  const txRes = await tx.client.query<{
    id: string;
    scope_id: string;
    currency: string;
    amount_minor: string;
    status: string;
  }>(
    `SELECT id, scope_id, currency, amount_minor::text AS amount_minor, status
     FROM public.transactions
     WHERE id = $1::uuid
       AND scope_id = $2::uuid
     FOR UPDATE`,
    [part.transactionId, entry.scope_id],
  );
  const bankTx = txRes.rows[0];
  if (!bankTx) {
    throw new NotFoundError(
      "Referenced transaction was not found in the allowance program scope",
      { code: "NOT_FOUND" },
    );
  }
  if (bankTx.status !== "posted") {
    throw new ConflictError(
      "Only posted transactions can be reconciled with allowance entries",
      { code: "TRANSACTION_NOT_POSTED" },
    );
  }
  if (bankTx.currency !== program.currency) {
    throw new ValidationError(
      `Transaction currency (${bankTx.currency}) must match allowance program currency (${program.currency})`,
      { code: "ALLOWANCE_CURRENCY_MISMATCH" },
    );
  }

  let availableSourceMinor: bigint;
  let sourceRawMinor: bigint;
  if (part.splitId !== null) {
    const splitRes = await tx.client.query<{
      id: string;
      transaction_id: string;
      amount_minor: string;
    }>(
      `SELECT id, transaction_id, amount_minor::text AS amount_minor
       FROM public.splits
       WHERE id = $1::uuid
         AND scope_id = $2::uuid
       FOR UPDATE`,
      [part.splitId, entry.scope_id],
    );
    const split = splitRes.rows[0];
    if (!split || split.transaction_id !== bankTx.id) {
      throw new NotFoundError(
        "Referenced transaction split was not found in the allowance program scope",
        { code: "NOT_FOUND" },
      );
    }
    sourceRawMinor = BigInt(split.amount_minor);
    availableSourceMinor = sourceRawMinor < 0n ? -sourceRawMinor : sourceRawMinor;

    // Prevent double-coverage: neither the whole transaction nor this split may already be linked
    const conflictRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.allowance_entries
       WHERE scope_id = $1::uuid
         AND state = 'reconciled'
         AND (
           (transaction_id = $2::uuid AND split_id IS NULL)
           OR split_id = $3::uuid
         )
       LIMIT 1`,
      [entry.scope_id, bankTx.id, split.id],
    );
    if (conflictRes.rows.length > 0) {
      throw new ConflictError(
        "Referenced transaction or split is already reconciled with an allowance entry",
        { code: "ALLOWANCE_SOURCE_ALREADY_RECONCILED" },
      );
    }
  } else {
    sourceRawMinor = BigInt(bankTx.amount_minor);
    availableSourceMinor = sourceRawMinor < 0n ? -sourceRawMinor : sourceRawMinor;

    // Prevent double-coverage: neither the whole tx nor any of its splits may already be linked
    const conflictRes = await tx.client.query<{ id: string }>(
      `SELECT id
       FROM public.allowance_entries
       WHERE scope_id = $1::uuid
         AND state = 'reconciled'
         AND transaction_id = $2::uuid
       LIMIT 1`,
      [entry.scope_id, bankTx.id],
    );
    if (conflictRes.rows.length > 0) {
      throw new ConflictError(
        "Referenced transaction is already reconciled with an allowance entry",
        { code: "ALLOWANCE_SOURCE_ALREADY_RECONCILED" },
      );
    }
  }

  // Enforce cashflow direction compatibility (expense/payout requires outflow; grant/positive requires inflow) (I9)
  if (
    !((entryRawMinor < 0n && sourceRawMinor < 0n) || (entryRawMinor > 0n && sourceRawMinor > 0n))
  ) {
    throw new ValidationError(
      "Reconciled bank transaction or split direction must match allowance entry sign",
      { code: "ALLOWANCE_SIGN_MISMATCH" },
    );
  }

  if (safeMinor > availableSourceMinor) {
    throw new ValidationError(
      "Reconciled allowance amount exceeds the referenced transaction or split amount",
      { code: "ALLOWANCE_EXCEEDS_SOURCE" },
    );
  }

  try {
    await tx.client.query(
      `UPDATE public.allowance_entries
       SET state = 'reconciled',
           transaction_id = $2::uuid,
           split_id = $3::uuid,
           updated_at = now(),
           revision = revision + 1
       WHERE id = $1::uuid`,
      [entry.id, bankTx.id, part.splitId],
    );
  } catch (err) {
    const pgCode = (err as { code?: string } | null)?.code;
    if (pgCode === "23505") {
      throw new ConflictError(
        "Referenced transaction or split is already reconciled with an allowance entry",
        { code: "ALLOWANCE_SOURCE_ALREADY_RECONCILED" },
      );
    }
    if (pgCode === "23514") {
      throw new ValidationError(
        "Reconciled transaction or split is not compatible with this allowance entry",
        { code: "ALLOWANCE_RECONCILE_INVALID" },
      );
    }
    throw err;
  }
}

export async function runDueAllowanceGrantForProgram(
  tx: Tx,
  programId: Id,
  options: { readonly asOf?: Day; readonly auditDb?: AuditDb } = {},
): Promise<{ readonly granted: boolean; readonly occurrence: string | null }> {
  const res = await tx.client.query<AllowanceProgramDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            alias, currency, guardian_id, cadence,
            default_grant_minor::text AS default_grant_minor,
            next_on::text AS next_on, archived_at, created_at, updated_at,
            revision::text AS revision
     FROM public.allowance_programs
     WHERE id = $1::uuid
     FOR UPDATE`,
    [programId],
  );
  const program = res.rows[0];
  if (!program || program.archived_at !== null) {
    return { granted: false, occurrence: null };
  }
  if (
    program.cadence === "none" ||
    program.default_grant_minor === null ||
    program.next_on === null
  ) {
    return { granted: false, occurrence: null };
  }

  const tzRes = await tx.client.query<{ timezone: string }>(
    `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
  );
  const today: Day =
    options.asOf !== undefined
      ? assertIsoDay(options.asOf)
      : getTodayInTimeZone(tzRes.rows[0]?.timezone?.trim() || "UTC");

  const dueDay = toIsoDay(program.next_on);
  if (dueDay > today) {
    return { granted: false, occurrence: null };
  }

  const occurrence = formatAllowanceOccurrence(dueDay, program.cadence);
  const grantResult = await grantAllowanceDetailed(
    tx,
    program.id,
    { minor: BigInt(program.default_grant_minor), currency: program.currency },
    occurrence,
    { occurredOn: dueDay },
  );

  const nextDay = computeNextAllowanceDate(dueDay, program.cadence);
  await tx.client.query(
    `UPDATE public.allowance_programs
     SET next_on = $2::date,
         updated_at = now(),
         revision = revision + 1
     WHERE id = $1::uuid`,
    [program.id, nextDay],
  );

  if (options.auditDb && !grantResult.replayed) {
    await audit(
      {
        actor: program.guardian_id,
        action: AUDIT_ACTIONS.ALLOWANCE_GRANT,
        result: "success",
        ip: null,
        userAgent: "worker/family_allowances.grant",
        at: new Date().toISOString(),
        scope: {
          workspace_id: program.workspace_id,
          scope_id: program.scope_id,
          owner_user_id: program.owner_user_id,
          visibility: program.visibility,
        },
      },
      { db: options.auditDb },
    );
  }

  return { granted: !grantResult.replayed, occurrence };
}

async function resolveAllowanceWritableScope(
  tx: Tx,
  ctx: Ctx,
  visibility: Visibility,
): Promise<Scope> {
  const res = await tx.client.query<{
    id: string;
    owner_user_id: string;
    visibility: Visibility;
  }>(
    visibility === "private"
      ? `SELECT id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = 'private'
           AND owner_user_id = $2::uuid
         LIMIT 1`
      : `SELECT id, owner_user_id, visibility
         FROM public.scopes
         WHERE workspace_id = $1::uuid
           AND visibility = 'shared'
         LIMIT 1`,
    visibility === "private"
      ? [ctx.workspace_id, ctx.user_id]
      : [ctx.workspace_id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new NotFoundError(
      `Writable ${visibility} scope not found in active workspace`,
      { code: "SCOPE_NOT_FOUND" },
    );
  }
  return {
    workspace_id: ctx.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

export function createAllowanceGrantJobHandler(
  options: { readonly auditDb?: AuditDb } = {},
): JobHandler<void> {
  return {
    moduleKey: "family_allowances",
    allowedRoles: ["owner", "member"],
    commit: async (tx, exec) => {
      const programId = exec.resourceId;
      if (!programId) return;
      await runDueAllowanceGrantForProgram(tx, programId, {
        ...(options.auditDb ? { auditDb: options.auditDb } : {}),
      });
    },
  };
}

export function ensureAllowanceGrantJobHandlerRegistered(
  options: { readonly auditDb?: AuditDb } = {},
): void {
  if (!getJobHandler(ALLOWANCE_GRANT_JOB_KIND) || options.auditDb) {
    registerJobHandler(
      ALLOWANCE_GRANT_JOB_KIND,
      createAllowanceGrantJobHandler(options),
    );
  }
}

async function loadProgramDetail(
  tx: Tx,
  programId: Id,
): Promise<AllowanceProgramDetailResponseDto> {
  const program = await loadProgramRowOr404(tx, programId, false);
  const { jarDtos, totalBalanceMinor } = await loadProgramJarsWithBalances(
    tx,
    programId,
  );
  const guardiansRes = await tx.client.query<AllowanceGuardianDbRow>(
    `SELECT id, program_id, guardian_user_id, assigned_by_user_id,
            status, revoked_at, created_at, revision::text AS revision
     FROM public.allowance_guardians
     WHERE program_id = $1::uuid
     ORDER BY created_at ASC, id ASC`,
    [programId],
  );
  const entriesRes = await tx.client.query<AllowanceEntryDbRow>(
    `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
            program_id, jar_id, entry_kind, occurrence, occurred_on::text AS occurred_on,
            minor::text AS minor, title, state, transaction_id, split_id,
            created_at, revision::text AS revision
     FROM public.allowance_entries
     WHERE program_id = $1::uuid
     ORDER BY occurred_on DESC, created_at DESC, id DESC
     LIMIT 200`,
    [programId],
  );

  return {
    program: mapProgramDto(program, totalBalanceMinor),
    jars: [...jarDtos],
    guardians: guardiansRes.rows.map(mapGuardianDto),
    entries: entriesRes.rows.map(mapEntryDto),
  };
}

export function registerAllowanceRoutes(
  app: FastifyInstance,
  options: RegisterAllowanceRoutesOptions = {},
): void {
  ensureAllowanceGrantJobHandlerRegistered({
    ...(options.auditDb ? { auditDb: options.auditDb } : {}),
  });

  const shouldAudit = options.auditEnabled ?? Boolean(options.auditDb);
  const safeAudit = async (params: {
    actor: Id;
    action: string;
    scope: Scope;
  }) => {
    if (!shouldAudit) return;
    await audit(
      {
        actor: params.actor,
        action: params.action,
        result: "success",
        ip: null,
        userAgent: null,
        at: new Date().toISOString(),
        scope: params.scope,
      },
      options.auditDb ? { db: options.auditDb } : {},
    );
  };

  // GET /api/v1/allowances
  registerV1Route(app, {
    method: "GET",
    path: "/allowances",
    scope: "read:finance",
    idempotent: false,
    responseSchema: AllowanceListResponseSchema,
    summary:
      "List guardian-assigned virtual family allowance programs, jar balances, and aggregate summary (unassigned owners/members see 0 programs and 0 aggregates)",
    tags: ["family-allowances"],
    handler: async ({ withScope: runScoped }) => {
      const body = await runScoped(async (tx) => {
        const progRes = await tx.client.query<AllowanceProgramDbRow>(
          `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                  alias, currency, guardian_id, cadence,
                  default_grant_minor::text AS default_grant_minor,
                  next_on::text AS next_on, archived_at, created_at, updated_at,
                  revision::text AS revision
           FROM public.allowance_programs
           WHERE archived_at IS NULL
           ORDER BY created_at ASC, id ASC`,
        );

        const totalsByCurrencyMap = new Map<string, bigint>();
        let activeScheduleCount = 0;
        const programs: AllowanceListResponseDto["programs"] = [];

        for (const p of progRes.rows) {
          const { jarDtos, totalBalanceMinor } =
            await loadProgramJarsWithBalances(tx, p.id);
          const gRes = await tx.client.query<{ cnt: string }>(
            `SELECT app_rls.count_eligible_active_guardians($1::uuid)::text AS cnt`,
            [p.id],
          );
          totalsByCurrencyMap.set(
            p.currency,
            (totalsByCurrencyMap.get(p.currency) ?? 0n) + totalBalanceMinor,
          );
          if (
            p.cadence !== "none" &&
            p.default_grant_minor !== null &&
            p.next_on !== null &&
            (await hasRunnableAllowanceSchedule(tx, p.id))
          ) {
            activeScheduleCount += 1;
          }
          programs.push({
            id: p.id,
            alias: p.alias,
            currency: p.currency,
            visibility: p.visibility,
            cadence: p.cadence,
            defaultGrantMinor:
              p.default_grant_minor !== null
                ? String(p.default_grant_minor)
                : null,
            nextOn: toIsoDayOrNull(p.next_on),
            totalBalanceMinor: totalBalanceMinor.toString(10),
            jars: [...jarDtos],
            activeGuardianCount: Number(gRes.rows[0]?.cnt ?? "0"),
            revision: String(p.revision),
          });
        }

        const totalsByCurrency = [...totalsByCurrencyMap.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([currency, total]) => ({
            currency,
            totalMinor: total.toString(10),
          }));

        return {
          programs,
          summary: {
            programCount: programs.length,
            totalsByCurrency,
            activeScheduleCount,
          },
        };
      });

      return { statusCode: 200, body };
    },
  });

  // POST /api/v1/allowances
  registerV1Route(app, {
    method: "POST",
    path: "/allowances",
    scope: "write:finance",
    moduleKey: "family_allowances",
    idempotent: true,
    bodySchema: CreateAllowanceProgramBodySchema,
    responseSchema: AllowanceProgramDetailResponseSchema,
    ...makeAllowanceIdempotencyHooks<AllowanceProgramDetailResponseDto>(
      (res) => res.program.id,
    ),
    summary:
      "Atomically create a virtual family allowance program with split jars (summing to 10000 bps) and register the caller as first active guardian (requires family_allowances module)",
    tags: ["family-allowances"],
    handler: async ({ ctx, tx, body }) => {
      const alias = normalizeAllowanceAlias(body.alias);
      const currency = normalizeAllowanceCurrency(body.currency);
      validateAllowanceJarBps(body.jars.map((j) => BigInt(j.bps)));

      const scope = await resolveAllowanceWritableScope(tx!, ctx, body.visibility);
      const programId = crypto.randomUUID();
      const defaultGrantMinor =
        body.defaultGrantMinor !== undefined && body.defaultGrantMinor !== null
          ? assertPgBigInt(
              BigInt(body.defaultGrantMinor),
              "allowance.defaultGrantMinor",
            ).toString(10)
          : null;
      const nextOn =
        body.nextOn !== undefined && body.nextOn !== null
          ? assertIsoDay(body.nextOn)
          : null;

      if (
        body.cadence !== "none" &&
        (defaultGrantMinor === null || nextOn === null)
      ) {
        throw new ValidationError(
          "Recurring allowance programs require both defaultGrantMinor and nextOn",
          { code: "INVALID_ALLOWANCE_SCHEDULE" },
        );
      }

      // INSERT without RETURNING so AFTER INSERT trigger atomically registers
      // caller as first active guardian in public.allowance_guardians before
      // any subsequent SELECT/INSERT evaluates is_active_allowance_guardian().
      await tx!.client.query(
        `INSERT INTO public.allowance_programs (
           id, workspace_id, scope_id, owner_user_id, visibility,
           alias, currency, guardian_id, cadence, default_grant_minor, next_on
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
           $6::text, $7::text, $8::uuid, $9::text, $10::bigint, $11::date
         )`,
        [
          programId,
          scope.workspace_id,
          scope.scope_id,
          scope.owner_user_id,
          scope.visibility,
          alias,
          currency,
          ctx.user_id,
          body.cadence,
          defaultGrantMinor,
          nextOn,
        ],
      );

      for (let i = 0; i < body.jars.length; i += 1) {
        const jarInput = body.jars[i]!;
        const jarId = crypto.randomUUID();
        const goalMinor =
          jarInput.goalMinor !== undefined && jarInput.goalMinor !== null
            ? assertPgBigInt(
                BigInt(jarInput.goalMinor),
                "allowance.jar.goalMinor",
              ).toString(10)
            : null;
        await tx!.client.query(
          `INSERT INTO public.allowance_jars (
             id, workspace_id, scope_id, owner_user_id, visibility,
             program_id, name, sort_order, goal_minor, bps
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
             $6::uuid, $7::text, $8::integer, $9::bigint, $10::bigint
           )`,
          [
            jarId,
            scope.workspace_id,
            scope.scope_id,
            scope.owner_user_id,
            scope.visibility,
            programId,
            jarInput.name.trim(),
            i,
            goalMinor,
            String(jarInput.bps),
          ],
        );
      }

      if (
        body.cadence !== "none" &&
        defaultGrantMinor !== null &&
        nextOn !== null
      ) {
        await syncAllowanceProgramGrantSchedule(tx!, scope, programId, {
          enabled: true,
        });
      }

      await safeAudit({
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.ALLOWANCE_PROGRAM_CREATE,
        scope,
      });

      const detail = await loadProgramDetail(tx!, programId);
      return { statusCode: 201, body: detail };
    },
  });

  // GET /api/v1/allowances/:id
  registerV1Route(app, {
    method: "GET",
    path: "/allowances/:id",
    scope: "read:finance",
    idempotent: false,
    paramsSchema: AllowanceProgramIdParamsSchema,
    responseSchema: AllowanceProgramDetailResponseSchema,
    summary:
      "Read a single guardian-assigned family allowance program with jars, guardians, and entry history (404 for unassigned owners/members)",
    tags: ["family-allowances"],
    handler: async ({ params, withScope: runScoped }) => {
      const detail = await runScoped((tx) => loadProgramDetail(tx, params.id));
      return { statusCode: 200, body: detail };
    },
  });

  // POST /api/v1/allowances/:id/grants
  registerV1Route(app, {
    method: "POST",
    path: "/allowances/:id/grants",
    scope: "write:finance",
    moduleKey: "family_allowances",
    idempotent: true,
    paramsSchema: AllowanceProgramIdParamsSchema,
    bodySchema: GrantAllowanceBodySchema,
    responseSchema: AllowanceGrantResponseSchema,
    ...makeAllowanceIdempotencyHooks<AllowanceGrantResponseDto>(
      (res) => res.programId,
    ),
    summary:
      "Partition and record an idempotent virtual allowance grant across jars by largest-remainder bigint math (unique per program/occurrence/jar, 0 wealth delta)",
    tags: ["family-allowances"],
    handler: async ({ ctx, tx, params, body }) => {
      const program = await loadProgramRowOr404(tx!, params.id, false);
      const res = await grantAllowanceDetailed(
        tx!,
        params.id,
        { minor: BigInt(body.amountMinor), currency: body.currency },
        body.occurrence,
        {
          ...(body.occurredOn !== undefined
            ? { occurredOn: body.occurredOn }
            : {}),
          ...(body.title !== undefined ? { title: body.title } : {}),
        },
      );

      if (!res.replayed) {
        await safeAudit({
          actor: ctx.user_id,
          action: AUDIT_ACTIONS.ALLOWANCE_GRANT,
          scope: {
            workspace_id: program.workspace_id,
            scope_id: program.scope_id,
            owner_user_id: program.owner_user_id,
            visibility: program.visibility,
          },
        });
      }

      const responseBody: AllowanceGrantResponseDto = {
        programId: params.id,
        occurrence: body.occurrence.trim(),
        replayed: res.replayed,
        jars: [...res.jarDtos],
        entries: [...res.entries],
      };
      return { statusCode: 200, body: responseBody };
    },
  });

  // POST /api/v1/allowances/:id/entries
  registerV1Route(app, {
    method: "POST",
    path: "/allowances/:id/entries",
    scope: "write:finance",
    moduleKey: "family_allowances",
    idempotent: true,
    paramsSchema: AllowanceProgramIdParamsSchema,
    bodySchema: CreateAllowanceEntryBodySchema,
    responseSchema: AllowanceEntryResponseSchema,
    ...makeAllowanceIdempotencyHooks<AllowanceEntryResponseDto>(
      (res) => res.entry.programId,
    ),
    summary:
      "Record a virtual allowance expense draft/approval, cash payout, or adjustment on a jar",
    tags: ["family-allowances"],
    handler: async ({ tx, params, body }) => {
      const program = await loadProgramRowOr404(tx!, params.id, true);
      if (program.archived_at !== null) {
        throw new ConflictError("Allowance program is archived", {
          code: "ALLOWANCE_PROGRAM_ARCHIVED",
        });
      }

      const jarRes = await tx!.client.query<{ id: string }>(
        `SELECT id FROM public.allowance_jars
         WHERE id = $1::uuid AND program_id = $2::uuid AND archived_at IS NULL`,
        [body.jarId, program.id],
      );
      if (!jarRes.rows[0]) {
        throw new NotFoundError("Allowance jar not found", {
          code: "NOT_FOUND",
        });
      }

      const rawAmount = assertPgBigInt(
        BigInt(body.amountMinor),
        "allowance.entry.amountMinor",
      );
      if (rawAmount === 0n) {
        throw new ValidationError("Allowance entry amount must be non-zero", {
          code: "INVALID_ALLOWANCE_AMOUNT",
        });
      }
      // Expenses and cash payouts store negative minor amounts (deductions from virtual jar)
      const signedMinor =
        body.entryKind === "expense" || body.entryKind === "cash_payout"
          ? rawAmount > 0n
            ? -rawAmount
            : rawAmount
          : rawAmount;

      let occurredOn: Day;
      if (body.occurredOn !== undefined) {
        occurredOn = assertIsoDay(body.occurredOn);
      } else {
        const tzRes = await tx!.client.query<{ timezone: string }>(
          `SELECT timezone FROM public.workspaces WHERE id = app_rls.ctx_workspace_id() LIMIT 1`,
        );
        occurredOn = getTodayInTimeZone(tzRes.rows[0]?.timezone?.trim() || "UTC");
      }

      const state: AllowanceEntryState = body.approveImmediately
        ? "approved"
        : "draft";
      const entryId = crypto.randomUUID();
      const inserted = await tx!.client.query<AllowanceEntryDbRow>(
        `INSERT INTO public.allowance_entries (
           id, workspace_id, scope_id, owner_user_id, visibility,
           program_id, jar_id, entry_kind, occurrence, occurred_on,
           minor, title, state
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
           $6::uuid, $7::uuid, $8::text, NULL, $9::date,
           $10::bigint, $11::text, $12::text
         )
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   program_id, jar_id, entry_kind, occurrence, occurred_on::text AS occurred_on,
                   minor::text AS minor, title, state, transaction_id, split_id,
                   created_at, revision::text AS revision`,
        [
          entryId,
          program.workspace_id,
          program.scope_id,
          program.owner_user_id,
          program.visibility,
          program.id,
          body.jarId,
          body.entryKind,
          occurredOn,
          signedMinor.toString(10),
          body.title.trim(),
          state,
        ],
      );

      const { jarDtos } = await loadProgramJarsWithBalances(tx!, program.id);
      const responseBody: AllowanceEntryResponseDto = {
        entry: mapEntryDto(inserted.rows[0]!),
        jars: [...jarDtos],
      };
      return { statusCode: 201, body: responseBody };
    },
  });

  // PATCH /api/v1/allowances/:id/entries/:entryId
  registerV1Route(app, {
    method: "PATCH",
    path: "/allowances/:id/entries/:entryId",
    scope: "write:finance",
    moduleKey: "family_allowances",
    idempotent: true,
    paramsSchema: AllowanceEntryParamsSchema,
    bodySchema: UpdateAllowanceEntryStateBodySchema,
    responseSchema: AllowanceEntryResponseSchema,
    ...makeAllowanceIdempotencyHooks<AllowanceEntryResponseDto>(
      (res) => res.entry.programId,
    ),
    summary:
      "Approve, reject, or void a virtual allowance entry while preserving immutable history",
    tags: ["family-allowances"],
    handler: async ({ tx, params, body }) => {
      await loadProgramRowOr404(tx!, params.id, false);
      const entryRes = await tx!.client.query<AllowanceEntryDbRow>(
        `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                program_id, jar_id, entry_kind, occurrence, occurred_on::text AS occurred_on,
                minor::text AS minor, title, state, transaction_id, split_id,
                created_at, revision::text AS revision
         FROM public.allowance_entries
         WHERE id = $1::uuid AND program_id = $2::uuid
         FOR UPDATE`,
        [params.entryId, params.id],
      );
      const entry = entryRes.rows[0];
      if (!entry) {
        throw new NotFoundError("Allowance entry not found", {
          code: "NOT_FOUND",
        });
      }
      if (
        body.expectedRevision !== undefined &&
        String(entry.revision) !== body.expectedRevision
      ) {
        throw new ConflictError("Allowance entry revision mismatch", {
          code: "REVISION_CONFLICT",
        });
      }

      let nextState: AllowanceEntryState;
      if (body.action === "approve") {
        if (entry.state !== "draft") {
          throw new ConflictError("Only draft allowance entries can be approved", {
            code: "ALLOWANCE_INVALID_STATE",
          });
        }
        nextState = "approved";
      } else if (body.action === "reject") {
        if (entry.state !== "draft") {
          throw new ConflictError("Only draft allowance entries can be rejected", {
            code: "ALLOWANCE_INVALID_STATE",
          });
        }
        nextState = "rejected";
      } else {
        if (entry.state === "reconciled") {
          throw new ConflictError(
            "Reconciled allowance entries cannot be voided without unlinking",
            { code: "ALLOWANCE_INVALID_STATE" },
          );
        }
        nextState = "voided";
      }

      const updated = await tx!.client.query<AllowanceEntryDbRow>(
        `UPDATE public.allowance_entries
         SET state = $2::text,
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid
         RETURNING id, workspace_id, scope_id, owner_user_id, visibility,
                   program_id, jar_id, entry_kind, occurrence, occurred_on::text AS occurred_on,
                   minor::text AS minor, title, state, transaction_id, split_id,
                   created_at, revision::text AS revision`,
        [entry.id, nextState],
      );

      const { jarDtos } = await loadProgramJarsWithBalances(tx!, params.id);
      return {
        statusCode: 200,
        body: {
          entry: mapEntryDto(updated.rows[0]!),
          jars: [...jarDtos],
        },
      };
    },
  });

  // POST /api/v1/allowances/:id/reconcile
  registerV1Route(app, {
    method: "POST",
    path: "/allowances/:id/reconcile",
    scope: "write:finance",
    moduleKey: "family_allowances",
    idempotent: true,
    paramsSchema: AllowanceProgramIdParamsSchema,
    bodySchema: ReconcileAllowanceBodySchema,
    responseSchema: AllowanceEntryResponseSchema,
    ...makeAllowanceIdempotencyHooks<AllowanceEntryResponseDto>(
      (res) => res.entry.programId,
    ),
    summary:
      "Reconcile a virtual allowance entry with a single real bank transaction or split without double-coverage or elevating transaction visibility",
    tags: ["family-allowances"],
    handler: async ({ ctx, tx, params, body }) => {
      const program = await loadProgramRowOr404(tx!, params.id, false);
      const entryBelongsRes = await tx!.client.query<{ id: string }>(
        `SELECT id FROM public.allowance_entries
         WHERE id = $1::uuid AND program_id = $2::uuid`,
        [body.entryId, params.id],
      );
      if (!entryBelongsRes.rows[0]) {
        throw new NotFoundError("Allowance entry not found", {
          code: "NOT_FOUND",
        });
      }

      await reconcileAllowance(tx!, body.entryId, {
        transactionId: body.transactionId,
        splitId: body.splitId,
        minor: BigInt(body.minor),
      });

      const entryRes = await tx!.client.query<AllowanceEntryDbRow>(
        `SELECT id, workspace_id, scope_id, owner_user_id, visibility,
                program_id, jar_id, entry_kind, occurrence, occurred_on::text AS occurred_on,
                minor::text AS minor, title, state, transaction_id, split_id,
                created_at, revision::text AS revision
         FROM public.allowance_entries
         WHERE id = $1::uuid`,
        [body.entryId],
      );
      const { jarDtos } = await loadProgramJarsWithBalances(tx!, params.id);

      await safeAudit({
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.ALLOWANCE_RECONCILE,
        scope: {
          workspace_id: program.workspace_id,
          scope_id: program.scope_id,
          owner_user_id: program.owner_user_id,
          visibility: program.visibility,
        },
      });

      return {
        statusCode: 200,
        body: {
          entry: mapEntryDto(entryRes.rows[0]!),
          jars: [...jarDtos],
        },
      };
    },
  });

  // POST /api/v1/allowances/:id/guardians
  registerV1Route(app, {
    method: "POST",
    path: "/allowances/:id/guardians",
    scope: "write:finance",
    moduleKey: "family_allowances",
    idempotent: true,
    paramsSchema: AllowanceProgramIdParamsSchema,
    bodySchema: AssignAllowanceGuardianBodySchema,
    responseSchema: AllowanceGuardianResponseSchema,
    ...makeAllowanceIdempotencyHooks<AllowanceGuardianResponseDto>(
      (res) => res.guardian.programId,
    ),
    summary:
      "Assign an active workspace owner or member as co-guardian of a shared allowance program",
    tags: ["family-allowances"],
    handler: async ({ ctx, tx, params, body }) => {
      // Lock target membership FOR SHARE via narrow SECURITY DEFINER helper BEFORE locking
      // allowance_programs / allowance_guardians: works for BOTH owner and member guardians
      // (bypassing memberships' owner-only UPDATE RLS on locking SELECTs) while preserving
      // change_member_role lock order (memberships -> allowance_guardians) (I5).
      const memberRes = await tx!.client.query<{ eligible: boolean }>(
        `SELECT app_rls.lock_eligible_allowance_guardian_membership($1::uuid) AS eligible`,
        [body.guardianUserId],
      );
      if (memberRes.rows[0]?.eligible !== true) {
        throw new ValidationError(
          "Guardian must be an active owner or member of this workspace",
          { code: "INVALID_ALLOWANCE_GUARDIAN" },
        );
      }

      const program = await loadProgramRowOr404(tx!, params.id, true);
      if (program.visibility !== "shared") {
        throw new ValidationError(
          "Co-guardians can only be assigned to shared allowance programs",
          { code: "ALLOWANCE_PRIVATE_NO_COGUARDIAN" },
        );
      }

      const existingRes = await tx!.client.query<AllowanceGuardianDbRow>(
        `SELECT id, program_id, guardian_user_id, assigned_by_user_id,
                status, revoked_at, created_at, revision::text AS revision
         FROM public.allowance_guardians
         WHERE program_id = $1::uuid AND guardian_user_id = $2::uuid
         FOR UPDATE`,
        [program.id, body.guardianUserId],
      );

      let guardianRow: AllowanceGuardianDbRow;
      if (existingRes.rows[0]) {
        if (existingRes.rows[0].status === "active") {
          guardianRow = existingRes.rows[0];
        } else {
          const reactivated = await tx!.client.query<AllowanceGuardianDbRow>(
            `UPDATE public.allowance_guardians
             SET status = 'active',
                 revoked_at = NULL,
                 assigned_by_user_id = $2::uuid,
                 updated_at = now(),
                 revision = revision + 1
             WHERE id = $1::uuid
             RETURNING id, program_id, guardian_user_id, assigned_by_user_id,
                       status, revoked_at, created_at, revision::text AS revision`,
            [existingRes.rows[0].id, ctx.user_id],
          );
          guardianRow = reactivated.rows[0]!;
        }
      } else {
        const inserted = await tx!.client.query<AllowanceGuardianDbRow>(
          `INSERT INTO public.allowance_guardians (
             workspace_id, scope_id, owner_user_id, visibility,
             program_id, guardian_user_id, assigned_by_user_id, status
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, $6::uuid, $7::uuid, 'active'
           )
           RETURNING id, program_id, guardian_user_id, assigned_by_user_id,
                     status, revoked_at, created_at, revision::text AS revision`,
          [
            program.workspace_id,
            program.scope_id,
            program.owner_user_id,
            program.visibility,
            program.id,
            body.guardianUserId,
            ctx.user_id,
          ],
        );
        guardianRow = inserted.rows[0]!;
      }

      // If recurring program has no active runnable schedule (e.g. previous scheduler left workspace), restore under caller
      if (
        program.archived_at === null &&
        program.cadence !== "none" &&
        program.default_grant_minor !== null &&
        program.next_on !== null &&
        !(await hasRunnableAllowanceSchedule(tx!, program.id))
      ) {
        await syncAllowanceProgramGrantSchedule(
          tx!,
          {
            workspace_id: program.workspace_id,
            scope_id: program.scope_id,
            owner_user_id: program.owner_user_id,
            visibility: program.visibility,
          },
          program.id,
          { enabled: true },
        );
      }

      await safeAudit({
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.ALLOWANCE_GUARDIAN_ASSIGN,
        scope: {
          workspace_id: program.workspace_id,
          scope_id: program.scope_id,
          owner_user_id: program.owner_user_id,
          visibility: program.visibility,
        },
      });

      const responseBody: AllowanceGuardianResponseDto = {
        guardian: mapGuardianDto(guardianRow),
        cancelledSchedules: 0,
      };
      return { statusCode: 201, body: responseBody };
    },
  });

  // POST /api/v1/allowances/:id/guardians/:guardianUserId/revoke
  registerV1Route(app, {
    method: "POST",
    path: "/allowances/:id/guardians/:guardianUserId/revoke",
    scope: "write:finance",
    moduleKey: "family_allowances",
    idempotent: true,
    paramsSchema: AllowanceGuardianParamsSchema,
    responseSchema: AllowanceGuardianResponseSchema,
    ...makeAllowanceIdempotencyHooks<AllowanceGuardianResponseDto>(
      (res) => res.guardian.programId,
    ),
    summary:
      "Revoke a guardian assignment, immediately cancelling their scheduled family_allowances.grant jobs while preserving program history",
    tags: ["family-allowances"],
    handler: async ({ ctx, tx, params }) => {
      const program = await loadProgramRowOr404(tx!, params.id, true);

      const allActiveRes = await tx!.client.query<AllowanceGuardianDbRow>(
        `SELECT id, program_id, guardian_user_id, assigned_by_user_id,
                status, revoked_at, created_at, revision::text AS revision
         FROM public.allowance_guardians
         WHERE program_id = $1::uuid AND status = 'active' AND revoked_at IS NULL
         FOR UPDATE`,
        [program.id],
      );
      const target = allActiveRes.rows.find(
        (g) => g.guardian_user_id === params.guardianUserId,
      );
      if (!target) {
        throw new NotFoundError("Active allowance guardian assignment not found", {
          code: "NOT_FOUND",
        });
      }

      // Count ONLY guardians with active eligible owner/member workspace memberships (I5)
      const eligibleRes = await tx!.client.query<{ cnt: number }>(
        `SELECT app_rls.count_eligible_active_guardians($1::uuid) AS cnt`,
        [program.id],
      );
      const eligibleCount = Number(eligibleRes.rows[0]?.cnt ?? 0);
      if (eligibleCount <= 1) {
        throw new ValidationError(
          "Cannot revoke the last remaining eligible active guardian of an allowance program",
          { code: "ALLOWANCE_LAST_GUARDIAN" },
        );
      }

      const revokedRes = await tx!.client.query<AllowanceGuardianDbRow>(
        `UPDATE public.allowance_guardians
         SET status = 'revoked',
             revoked_at = now(),
             updated_at = now(),
             revision = revision + 1
         WHERE id = $1::uuid
         RETURNING id, program_id, guardian_user_id, assigned_by_user_id,
                   status, revoked_at, created_at, revision::text AS revision`,
        [target.id],
      );
      const revokedRow = revokedRes.rows[0]!;

      // Cancel ALL scheduled & pending family_allowances.grant jobs belonging to this revoked guardian!
      const cancelRes = await tx!.client.query<{ cancelled: number }>(
        `SELECT app_rls.cancel_revoked_allowance_guardian_jobs($1::uuid, $2::uuid) AS cancelled`,
        [program.id, params.guardianUserId],
      );
      const cancelledSchedules = Number(cancelRes.rows[0]?.cancelled ?? 0);

      // Re-home recurring grant schedule under the revoking active guardian if none remains (I6)
      if (
        ctx.user_id !== params.guardianUserId &&
        program.archived_at === null &&
        program.cadence !== "none" &&
        program.default_grant_minor !== null &&
        program.next_on !== null &&
        !(await hasRunnableAllowanceSchedule(tx!, program.id))
      ) {
        await syncAllowanceProgramGrantSchedule(
          tx!,
          {
            workspace_id: program.workspace_id,
            scope_id: program.scope_id,
            owner_user_id: program.owner_user_id,
            visibility: program.visibility,
          },
          program.id,
          { enabled: true },
        );
      }

      await safeAudit({
        actor: ctx.user_id,
        action: AUDIT_ACTIONS.ALLOWANCE_GUARDIAN_REVOKE,
        scope: {
          workspace_id: program.workspace_id,
          scope_id: program.scope_id,
          owner_user_id: program.owner_user_id,
          visibility: program.visibility,
        },
      });

      const responseBody: AllowanceGuardianResponseDto = {
        guardian: mapGuardianDto(revokedRow),
        cancelledSchedules,
      };
      return { statusCode: 200, body: responseBody };
    },
  });
}
