import {
  assertIsoDay,
  assertPgBigInt,
  assertValidRatio,
  type Ctx,
  type Day,
  enabled,
  ForbiddenError,
  type Id,
  type Instant,
  isUuid,
  type MacroObservationKind,
  type MacroProvider,
  type Observation,
  type Ratio,
  type Scope,
  ValidationError,
  type Visibility,
} from "@tresorium/core";
import {
  createScopedMacroOverride,
  type MacroRunResult,
  type PlGusCpiProvider,
  type PlNbpReferenceProvider,
  plGusCpiProvider,
  plNbpReferenceProvider,
  type ScopedMacroOverride,
} from "@tresorium/country-packs/pl";
import {
  assertScope,
  registerAfterCommit,
  type ScopeDb,
  type Tx,
  withScope,
} from "@tresorium/db";
import type pg from "pg";
import { AUDIT_ACTIONS, type AuditDb, audit } from "./audit.js";
import {
  enqueueJob,
  type JobExecutionContext,
  type JobHandler,
  type JobRuntime,
} from "./jobs.js";

export const COUNTRY_PACKS_SYNC_MACRO_JOB_KIND =
  "country_packs.sync_macro" as const;

const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const SERIES_KIND_RE = /^[a-z][a-z0-9_]{1,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

type QueryableDb =
  | Pick<pg.Pool, "query">
  | Pick<pg.PoolClient, "query">
  | ScopeDb
  | Tx;

export interface MacroDbObservationInput extends Observation {
  readonly sourceSha256?: string | null;
}

export interface SyncMacroSeriesOptions {
  readonly country?: string;
  readonly sourceSha256?: string | null;
  readonly useWorkerRole?: boolean;
}

export interface SyncMacroSeriesResult {
  readonly insertedCount: number;
  readonly supersededCount: number;
  readonly skippedCount: number;
}

export interface ReadMacroSeriesParams {
  readonly country: string;
  readonly seriesKind?: MacroObservationKind;
  readonly asOf: Day;
  readonly includeSupersededRevisions?: boolean;
}

export interface EnqueueMacroSyncParams {
  readonly asOf: Day;
  readonly effectWindow?: string;
}

export interface EnqueueMacroSyncOptions {
  readonly tx?: Tx;
  readonly pool?: ScopeDb;
  readonly scope?: Scope;
  readonly visibility?: Visibility;
  readonly runtime?: JobRuntime | null;
}

export interface EnqueueMacroSyncResult {
  readonly enqueued: boolean;
  readonly reason: "module_disabled" | null;
  readonly jobId: Id | null;
}

type ProvenanceCapableMacroProvider = MacroProvider & {
  runWithProvenance(asOf: Day): Promise<MacroRunResult>;
};

export interface MacroSyncJobHandlerOptions {
  readonly cpiProvider?: PlGusCpiProvider | MacroProvider;
  readonly nbpProvider?: PlNbpReferenceProvider | MacroProvider;
  readonly providers?: readonly MacroProvider[];
  readonly asOf?: Day;
  readonly country?: string;
  readonly now?: () => Instant;
  readonly auditDb?: AuditDb;
}

export interface MacroSyncPrepared {
  readonly skipped: boolean;
  readonly reason: string | null;
  readonly country: string;
  readonly observations: readonly MacroDbObservationInput[];
  readonly syncedCount: number;
  readonly auditAt: Instant;
}

export interface RecordAuditedScopedMacroOverrideParams {
  readonly ctx: Ctx;
  readonly pool?: ScopeDb;
  readonly expectedEpoch?: bigint;
  readonly id?: Id;
  readonly actorUserId: Id;
  readonly scope: Scope;
  readonly kind: MacroObservationKind;
  readonly period: string;
  readonly publishedAt: Day;
  readonly effectiveFrom: Day;
  readonly valueBps: bigint;
  readonly value?: Ratio;
  readonly reason: string;
  readonly revision?: number;
  readonly createdAt?: Instant;
  readonly auditDb?: AuditDb;
  readonly auditEnabled?: boolean;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
}

interface ExistingMacroSeriesRow {
  readonly id: string;
  readonly revision: number | string;
  readonly is_current: boolean;
  readonly value_n: string;
  readonly value_d: string;
  readonly value_bps: string;
  readonly published_day: string;
  readonly effective_day: string;
  readonly source_url: string | null;
  readonly source_sha256: string | null;
}

interface MacroSeriesSelectRow {
  readonly series_kind: string;
  readonly period: string;
  readonly published_day: string;
  readonly effective_day: string;
  readonly value_n: string;
  readonly value_d: string;
  readonly value_bps: string;
  readonly source: string;
  readonly source_url: string | null;
  readonly revision: number | string;
}

function normalizeCountryCode(country: string | undefined): string {
  const normalized = (country ?? "PL").trim().toUpperCase();
  if (!COUNTRY_CODE_RE.test(normalized)) {
    throw new ValidationError(
      `Invalid ISO-3166-1 alpha-2 country code: ${country ?? ""}`,
      { code: "INVALID_COUNTRY_CODE" },
    );
  }
  return normalized;
}

function normalizeSeriesKind(kind: string): string {
  const normalized = kind.trim();
  if (!SERIES_KIND_RE.test(normalized)) {
    throw new ValidationError(`Invalid macro series kind: ${kind}`, {
      code: "INVALID_MACRO_KIND",
    });
  }
  return normalized;
}

function normalizePeriod(period: string): string {
  const normalized = period.trim();
  if (normalized.length < 4 || normalized.length > 32) {
    throw new ValidationError(`Invalid macro series period: ${period}`, {
      code: "INVALID_MACRO_PERIOD",
    });
  }
  return normalized;
}

function normalizeSource(source: string): string {
  const normalized = source.trim();
  if (normalized.length < 1 || normalized.length > 64) {
    throw new ValidationError(`Invalid macro series source: ${source}`, {
      code: "INVALID_MACRO_SOURCE",
    });
  }
  return normalized;
}

function normalizeSourceUrl(sourceUrl: string | undefined | null): string | null {
  if (sourceUrl === undefined || sourceUrl === null) return null;
  const trimmed = sourceUrl.trim();
  if (trimmed.length === 0) return null;
  if (!trimmed.startsWith("https://") || trimmed.length > 512) {
    throw new ValidationError(
      `Invalid macro sourceUrl (must be HTTPS <= 512 chars): ${trimmed}`,
      { code: "INVALID_MACRO_SOURCE" },
    );
  }
  return trimmed;
}

function normalizeSourceSha256(
  sha256: string | undefined | null,
): string | null {
  if (sha256 === undefined || sha256 === null) return null;
  const normalized = sha256.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new ValidationError("Invalid macro source SHA-256 digest", {
      code: "INVALID_MACRO_SOURCE",
    });
  }
  return normalized;
}

async function runQuery<T extends pg.QueryResultRow>(
  db: QueryableDb,
  sql: string,
  params: readonly unknown[],
): Promise<pg.QueryResult<T>> {
  if ("client" in db) {
    return await db.client.query<T>(sql, [...params]);
  }
  return await (db as Pick<pg.Pool, "query">).query<T>(sql, [...params]);
}

function hasRunWithProvenance(
  provider: MacroProvider,
): provider is ProvenanceCapableMacroProvider {
  return (
    typeof (provider as Partial<ProvenanceCapableMacroProvider>)
      .runWithProvenance === "function"
  );
}

async function resolveDefaultScopeInTx(
  tx: Tx,
  ctx: Ctx,
  visibility: Visibility,
): Promise<Scope> {
  const res =
    visibility === "private"
      ? await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: Visibility;
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid
             AND visibility = 'private'
             AND owner_user_id = $2::uuid
           LIMIT 1`,
          [ctx.workspace_id, ctx.user_id],
        )
      : await tx.client.query<{
          workspace_id: string;
          id: string;
          owner_user_id: string;
          visibility: Visibility;
        }>(
          `SELECT workspace_id, id, owner_user_id, visibility
           FROM public.scopes
           WHERE workspace_id = $1::uuid
             AND visibility = 'shared'
           LIMIT 1`,
          [ctx.workspace_id],
        );

  const row = res.rows[0];
  if (!row) {
    throw new ValidationError(
      "Unable to resolve scope for macro data synchronization",
      { code: "INVALID_SCOPE" },
    );
  }
  return {
    workspace_id: row.workspace_id,
    scope_id: row.id,
    owner_user_id: row.owner_user_id,
    visibility: row.visibility,
  };
}

interface NormalizedDbObservation {
  readonly country: string;
  readonly seriesKind: string;
  readonly period: string;
  readonly publishedDay: Day;
  readonly effectiveDay: Day;
  readonly valueNStr: string;
  readonly valueDStr: string;
  readonly valueBpsStr: string;
  readonly source: string;
  readonly sourceUrl: string | null;
  readonly sourceSha256: string | null;
  readonly requestedRevision: number;
}

function compareStringsAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeAndSortObservationsForDb(
  observations: readonly MacroDbObservationInput[],
  country: string,
  defaultSha256: string | null,
): NormalizedDbObservation[] {
  const normalized: NormalizedDbObservation[] = [];

  for (const obs of observations) {
    const seriesKind = normalizeSeriesKind(obs.kind);
    const period = normalizePeriod(obs.period);
    const publishedDay = assertIsoDay(obs.publishedAt);
    const effectiveDay = assertIsoDay(obs.effectiveFrom);
    const ratio = assertValidRatio(obs.value);
    const valueBps = assertPgBigInt(obs.valueBps, "observation.valueBps");
    const source = normalizeSource(obs.source);
    const sourceUrl = normalizeSourceUrl(obs.sourceUrl);
    const sourceSha256 =
      normalizeSourceSha256(obs.sourceSha256) ?? defaultSha256;
    const requestedRevision = obs.revision ?? 1;
    if (!Number.isSafeInteger(requestedRevision) || requestedRevision < 1) {
      throw new ValidationError(
        `Macro observation revision must be a positive integer (got ${String(obs.revision)})`,
        { code: "INVALID_REVISION" },
      );
    }

    normalized.push({
      country,
      seriesKind,
      period,
      publishedDay,
      effectiveDay,
      valueNStr: ratio.n.toString(),
      valueDStr: ratio.d.toString(),
      valueBpsStr: valueBps.toString(),
      source,
      sourceUrl,
      sourceSha256,
      requestedRevision,
    });
  }

  normalized.sort(
    (a, b) =>
      compareStringsAsc(a.seriesKind, b.seriesKind) ||
      compareStringsAsc(a.period, b.period) ||
      compareStringsAsc(a.source, b.source) ||
      a.requestedRevision - b.requestedRevision ||
      compareStringsAsc(a.publishedDay, b.publishedDay) ||
      compareStringsAsc(a.effectiveDay, b.effectiveDay),
  );

  return normalized;
}

async function syncMacroSeriesWithClient(
  client: Pick<pg.PoolClient, "query">,
  observations: readonly MacroDbObservationInput[],
  options: {
    readonly country?: string;
    readonly sourceSha256?: string | null;
  } = {},
): Promise<SyncMacroSeriesResult> {
  const country = normalizeCountryCode(options.country);
  const defaultSha256 = normalizeSourceSha256(options.sourceSha256);

  if (observations.length === 0) {
    return { insertedCount: 0, supersededCount: 0, skippedCount: 0 };
  }

  const sorted = normalizeAndSortObservationsForDb(
    observations,
    country,
    defaultSha256,
  );

  let insertedCount = 0;
  let supersededCount = 0;
  let skippedCount = 0;

  for (const item of sorted) {
    const existingRes = await client.query<ExistingMacroSeriesRow>(
      `SELECT id,
              revision,
              is_current,
              value_n::text AS value_n,
              value_d::text AS value_d,
              value_bps::text AS value_bps,
              to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS published_day,
              to_char(effective_from, 'YYYY-MM-DD') AS effective_day,
              source_url,
              source_sha256
       FROM public.macro_series
       WHERE country = $1
         AND series_kind = $2
         AND period = $3
         AND source = $4
       ORDER BY revision DESC
       FOR UPDATE`,
      [item.country, item.seriesKind, item.period, item.source],
    );

    const existing = existingRes.rows;

    // Compare economic values and effective/publication dates only so monthly
    // GUS filename changes or snapshot fallback do not supersede unchanged periods.
    const matchesMaterially = (row: ExistingMacroSeriesRow): boolean =>
      row.value_n === item.valueNStr &&
      row.value_d === item.valueDStr &&
      row.value_bps === item.valueBpsStr &&
      row.published_day === item.publishedDay &&
      row.effective_day === item.effectiveDay;

    const currentRow = existing.find((row) => row.is_current);
    const exactMatch = existing.find(matchesMaterially);

    if (
      exactMatch &&
      (exactMatch.is_current ||
        (currentRow !== undefined &&
          Number(currentRow.revision) > Number(exactMatch.revision)))
    ) {
      skippedCount += 1;
      continue;
    }

    if (currentRow) {
      const currentRev = Number(currentRow.revision);
      const isStaleIncoming =
        (item.requestedRevision < currentRev &&
          item.publishedDay <= currentRow.published_day) ||
        (item.requestedRevision <= currentRev &&
          item.publishedDay < currentRow.published_day);
      if (isStaleIncoming) {
        skippedCount += 1;
        continue;
      }
    }

    const maxRevision = existing.reduce(
      (max, row) => Math.max(max, Number(row.revision)),
      0,
    );

    if (currentRow) {
      await client.query(
        `UPDATE public.macro_series
         SET is_current = false,
             superseded_at = now()
         WHERE id = $1::uuid`,
        [currentRow.id],
      );
      supersededCount += 1;
    }

    const nextRevision = Math.max(item.requestedRevision, maxRevision + 1);
    await client.query(
      `INSERT INTO public.macro_series (
         country,
         series_kind,
         period,
         published_at,
         effective_from,
         value_n,
         value_d,
         value_bps,
         source,
         source_url,
         source_sha256,
         revision,
         is_current,
         superseded_at
       )
       VALUES (
         $1::text,
         $2::text,
         $3::text,
         ($4 || 'T00:00:00.000Z')::timestamptz,
         $5::date,
         $6::numeric,
         $7::numeric,
         $8::bigint,
         $9::text,
         $10::text,
         $11::text,
         $12::integer,
         true,
         NULL
       )`,
      [
        item.country,
        item.seriesKind,
        item.period,
        item.publishedDay,
        item.effectiveDay,
        item.valueNStr,
        item.valueDStr,
        item.valueBpsStr,
        item.source,
        item.sourceUrl,
        item.sourceSha256,
        nextRevision,
      ],
    );
    insertedCount += 1;
  }

  return { insertedCount, supersededCount, skippedCount };
}

/**
 * Inserts verified immutable macro observations into `public.macro_series`
 * using the `tresorium_worker` role, superseding modified series rows without
 * mutating historical immutable revisions.
 */
export async function syncMacroSeriesToDb(
  workerPool: pg.Pool,
  observations: readonly MacroDbObservationInput[],
  options: SyncMacroSeriesOptions = {},
): Promise<SyncMacroSeriesResult> {
  const country = normalizeCountryCode(options.country);
  const defaultSha256 = normalizeSourceSha256(options.sourceSha256);
  const useWorkerRole = options.useWorkerRole !== false;

  if (observations.length === 0) {
    return { insertedCount: 0, supersededCount: 0, skippedCount: 0 };
  }

  const client = await workerPool.connect();

  try {
    await client.query("BEGIN");
    if (useWorkerRole) {
      await client.query("SET LOCAL ROLE tresorium_worker");
    }

    const result = await syncMacroSeriesWithClient(client, observations, {
      country,
      sourceSha256: defaultSha256,
    });

    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Reads `public.macro_series` strictly respecting point-in-time anti-lookahead
 * (`published_at <= asOf`) so unreleased revisions or periods remain invisible.
 */
export async function readMacroSeriesFromDb(
  db: QueryableDb,
  params: ReadMacroSeriesParams,
): Promise<Observation[]> {
  const country = normalizeCountryCode(params.country);
  const asOfDay = assertIsoDay(params.asOf);
  const seriesKind =
    params.seriesKind !== undefined
      ? normalizeSeriesKind(params.seriesKind)
      : null;

  const queryParams: unknown[] = [country, asOfDay];
  let seriesFilter = "";
  if (seriesKind !== null) {
    queryParams.push(seriesKind);
    seriesFilter = "AND series_kind = $3";
  }

  const sql = params.includeSupersededRevisions
    ? `SELECT series_kind,
              period,
              to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS published_day,
              to_char(effective_from, 'YYYY-MM-DD') AS effective_day,
              value_n::text AS value_n,
              value_d::text AS value_d,
              value_bps::text AS value_bps,
              source,
              source_url,
              revision
       FROM public.macro_series
       WHERE country = $1
         AND (published_at AT TIME ZONE 'UTC')::date <= $2::date
         ${seriesFilter}
       ORDER BY series_kind ASC, period ASC, published_at ASC, revision ASC`
    : `SELECT series_kind,
              period,
              published_day,
              effective_day,
              value_n,
              value_d,
              value_bps,
              source,
              source_url,
              revision
       FROM (
         SELECT DISTINCT ON (series_kind, period, source)
                series_kind,
                period,
                to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS published_day,
                to_char(effective_from, 'YYYY-MM-DD') AS effective_day,
                value_n::text AS value_n,
                value_d::text AS value_d,
                value_bps::text AS value_bps,
                source,
                source_url,
                revision
         FROM public.macro_series
         WHERE country = $1
           AND (published_at AT TIME ZONE 'UTC')::date <= $2::date
           ${seriesFilter}
         ORDER BY series_kind ASC, period ASC, source ASC, revision DESC
       ) latest_visible
       ORDER BY series_kind ASC, period ASC, published_day ASC, revision ASC`;

  const res = await runQuery<MacroSeriesSelectRow>(db, sql, queryParams);

  return res.rows.map((row) => ({
    kind: row.series_kind,
    period: row.period,
    publishedAt: assertIsoDay(row.published_day),
    effectiveFrom: assertIsoDay(row.effective_day),
    value: {
      n: BigInt(row.value_n),
      d: BigInt(row.value_d),
    },
    valueBps: BigInt(row.value_bps),
    source: row.source,
    ...(row.source_url ? { sourceUrl: row.source_url } : {}),
    revision: Number(row.revision),
  }));
}

/**
 * Enqueues a `country_packs.sync_macro` job via the M2-04 outbox when the
 * workspace `country_packs` module is enabled; performs zero enqueues and
 * zero fetches when disabled.
 */
export async function enqueueMacroSync(
  ctx: Ctx,
  params: EnqueueMacroSyncParams,
  options: EnqueueMacroSyncOptions = {},
): Promise<EnqueueMacroSyncResult> {
  const asOfDay = assertIsoDay(params.asOf);
  const effectWindow = (params.effectWindow ?? asOfDay).trim();

  const runInTx = async (tx: Tx): Promise<EnqueueMacroSyncResult> => {
    const isEnabled = await enabled(tx, "country_packs");
    if (!isEnabled) {
      return { enqueued: false, reason: "module_disabled", jobId: null };
    }

    const targetScope =
      options.scope ??
      (await resolveDefaultScopeInTx(tx, ctx, options.visibility ?? "shared"));

    const record = await enqueueJob(
      COUNTRY_PACKS_SYNC_MACRO_JOB_KIND,
      targetScope.scope_id,
      effectWindow,
      {
        tx,
        scope: targetScope,
        moduleKey: "country_packs",
        ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
      },
    );
    return { enqueued: true, reason: null, jobId: record.id };
  };

  if (options.tx) {
    return await runInTx(options.tx);
  }
  return await withScope(
    ctx,
    runInTx,
    options.pool ? { pool: options.pool } : {},
  );
}

/**
 * Builds the `country_packs.sync_macro` worker handler executed via M2-04.
 * Runs macro provider HTTP fetches strictly in `prepare()` outside DB locks,
 * validates `country_packs` module enablement before fetching and inside
 * atomic `commit()`, and syncs immutable series into `public.macro_series`.
 */
export function createMacroSyncJobHandler(
  options: MacroSyncJobHandlerOptions = {},
): JobHandler<MacroSyncPrepared> {
  return {
    moduleKey: "country_packs",
    allowedRoles: ["owner", "member"],
    prepare: async (exec: JobExecutionContext): Promise<MacroSyncPrepared> => {
      const now = options.now ?? (() => new Date().toISOString());
      const country = normalizeCountryCode(options.country);
      const moduleActive = await withScope(
        exec.ctx,
        async (tx) => await enabled(tx, "country_packs"),
        {
          pool: exec.pool,
          role: "tresorium_worker",
          expectedEpoch: exec.actorEpoch,
        },
      );

      if (!moduleActive) {
        return {
          skipped: true,
          reason: "module_disabled",
          country,
          observations: [],
          syncedCount: 0,
          auditAt: now(),
        };
      }

      const asOfDay: Day = options.asOf
        ? assertIsoDay(options.asOf)
        : ISO_DAY_RE.test(exec.effectWindow.trim())
          ? assertIsoDay(exec.effectWindow.trim())
          : assertIsoDay(now().slice(0, 10));

      const providers: readonly MacroProvider[] = options.providers ?? [
        options.cpiProvider ?? plGusCpiProvider,
        options.nbpProvider ?? plNbpReferenceProvider,
      ];

      const collected: MacroDbObservationInput[] = [];
      for (const provider of providers) {
        if (exec.signal.aborted) {
          break;
        }
        if (hasRunWithProvenance(provider)) {
          const result = await provider.runWithProvenance(asOfDay);
          const sourceSha256 =
            result.provenance.origin === "repo_snapshot" &&
            SHA256_HEX_RE.test(result.provenance.repoSha256)
              ? result.provenance.repoSha256
              : null;
          for (const obs of result.observations) {
            collected.push({ ...obs, sourceSha256 });
          }
        } else {
          const observations = await provider.run(asOfDay);
          for (const obs of observations) {
            collected.push({ ...obs, sourceSha256: null });
          }
        }
      }

      return {
        skipped: false,
        reason: null,
        country,
        observations: collected,
        syncedCount: collected.length,
        auditAt: now(),
      };
    },
    commit: async (tx, exec, prepared): Promise<void> => {
      if (prepared.skipped) {
        return;
      }

      // Executed inside runJobWithResult()'s atomic withScope(tresorium_worker)
      // transaction after enabled('country_packs') + job_effects deduplication.
      await syncMacroSeriesWithClient(tx.client, prepared.observations, {
        country: prepared.country,
      });

      if (options.auditDb) {
        const auditDb = options.auditDb;
        registerAfterCommit(tx, async () => {
          await audit(
            {
              actor: exec.ctx.user_id,
              action: AUDIT_ACTIONS.MACRO_SERIES_SYNC,
              result: "success",
              ip: null,
              userAgent: null,
              at: prepared.auditAt,
              scope: exec.scope,
            },
            { db: auditDb },
          );
        });
      }
    },
  };
}

/**
 * Verifies live non-viewer workspace membership and target scope authorization,
 * then records an audited, scope-isolated manual macroeconomic override without
 * mutating shared `public.macro_series` or affecting any other workspace/scope.
 */
export async function recordAuditedScopedMacroOverride(
  params: RecordAuditedScopedMacroOverrideParams,
): Promise<ScopedMacroOverride> {
  if (!isUuid(params.actorUserId)) {
    throw new ValidationError("actorUserId must be a valid UUID", {
      code: "INVALID_ACTOR_ID",
    });
  }
  if (
    !params.ctx ||
    !isUuid(params.ctx.workspace_id) ||
    !isUuid(params.ctx.user_id)
  ) {
    throw new ForbiddenError(
      "Scoped macro override requires an active workspace context",
      { code: "INVALID_SCOPE_CONTEXT" },
    );
  }
  if (
    params.ctx.user_id !== params.actorUserId ||
    params.ctx.workspace_id !== params.scope.workspace_id
  ) {
    throw new ForbiddenError(
      "Actor context does not match scoped macro override target",
      { code: "FORBIDDEN" },
    );
  }
  if (params.ctx.role === "viewer") {
    throw new ForbiddenError(
      "Viewers cannot record manual macroeconomic overrides",
      { code: "FORBIDDEN" },
    );
  }

  const override = createScopedMacroOverride({
    ...(params.id !== undefined ? { id: params.id } : {}),
    workspaceId: params.scope.workspace_id,
    scopeId: params.scope.scope_id,
    actorUserId: params.actorUserId,
    kind: params.kind,
    period: params.period,
    publishedAt: params.publishedAt,
    effectiveFrom: params.effectiveFrom,
    valueBps: params.valueBps,
    ...(params.value !== undefined ? { value: params.value } : {}),
    reason: params.reason,
    ...(params.revision !== undefined ? { revision: params.revision } : {}),
    ...(params.createdAt !== undefined ? { createdAt: params.createdAt } : {}),
  });

  await withScope(
    params.ctx,
    async (tx) => {
      const roleCheck = await tx.client.query<{ ok: boolean | null }>(
        "SELECT app_rls.verify_context(ARRAY['owner', 'member']) AS ok",
      );
      if (roleCheck.rows[0]?.ok !== true) {
        throw new ForbiddenError(
          "Only active workspace owners or members may record macro overrides",
          { code: "FORBIDDEN" },
        );
      }
      await assertScope(tx, params.scope);
    },
    {
      ...(params.pool ? { pool: params.pool } : {}),
      ...(params.expectedEpoch !== undefined
        ? { expectedEpoch: params.expectedEpoch }
        : {}),
    },
  );

  if (params.auditEnabled !== false) {
    await audit(
      {
        actor: params.actorUserId,
        action: AUDIT_ACTIONS.MACRO_SCOPE_OVERRIDE,
        result: "success",
        ip: params.ip ?? null,
        userAgent: params.userAgent ?? null,
        at: override.createdAt,
        scope: params.scope,
      },
      params.auditDb ? { db: params.auditDb } : {},
    );
  }

  return override;
}
