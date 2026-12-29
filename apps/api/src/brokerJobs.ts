import {
  BrokerConnectionIdParamsSchema,
  BrokerSyncResponseSchema,
} from "@tresorium/contracts";
import {
  assertReadOnly,
  type BrokerDiff,
  type BrokerGrant,
  type BrokerRef,
  type BrokerSyncProvider,
  type Ctx,
  type Day,
  enabled,
  ForbiddenError,
  type Id,
  NotFoundError,
  type PositionObservation,
  type Scope,
} from "@tresorium/core";
import { type WithScopeOptions, withScope } from "@tresorium/db";
import { brokerProviders, DEFAULT_BROKER_MAX_PAGES } from "@tresorium/providers";
import type { FastifyInstance } from "fastify";
import { openBrokerCredential } from "./brokerConnections.js";
import { applyBrokerPage } from "./brokerEvents.js";
import { enqueueJob, registerJobHandler } from "./jobs.js";
import { registerV1Route } from "./routes.js";
import { type KekKeyring } from "./vault.js";

export const BROKER_SYNC_PULL_JOB_KIND = "broker_sync.pull" as const;

export interface SyncBrokerOptions {
  readonly pool: NonNullable<WithScopeOptions["pool"]>;
  readonly keyring?: KekKeyring;
  readonly today?: Day;
  readonly maxPages?: number;
}

export interface RegisterBrokerSyncJobRoutesOptions {
  readonly providers?: ReadonlyMap<string, BrokerSyncProvider>;
}

const OVERLAP_DAYS = 3;

function subtractDays(day: Day, days: number): Day {
  const dt = new Date(`${day}T00:00:00.000Z`);
  dt.setUTCDate(dt.getUTCDate() - days);
  return dt.toISOString().slice(0, 10) as Day;
}

/**
 * M3v2-42: Incremental broker synchronization with:
 * - live membership epoch & connection revision exclusivity,
 * - sealed credential decryption & authenticated provider session reconstruction,
 * - per-page permission re-check (`paused_drift` with revision+status guard),
 * - strict selected-account isolation (`page.account === acc.remote_ref`) and commit-time mapping revalidation,
 * - 3-day overlap window, watermark advancement ONLY on completion (`page.next === null`),
 * - cursor-loop detection BEFORE checkpoint persistence, job-wide page budget, and position observations.
 */
export async function syncBroker(
  ctx: Ctx,
  connectionId: Id,
  provider: BrokerSyncProvider,
  options: SyncBrokerOptions,
): Promise<BrokerDiff> {
  const today =
    options.today ?? (new Date().toISOString().slice(0, 10) as Day);
  const maxPages = options.maxPages ?? DEFAULT_BROKER_MAX_PAGES;

  // 1. Pre-flight check: verify broker_sync module enabled, connection active, live epoch, credentials, and accounts
  const preflight = await withScope(
    ctx,
    async (tx) => {
      const modOn = await enabled(tx, "broker_sync");
      if (!modOn) {
        return { skip: true as const };
      }

      const epochRes = await tx.client.query<{ epoch: string }>(
        `SELECT epoch::text AS epoch
         FROM public.memberships
         WHERE workspace_id = $1::uuid
           AND user_id = $2::uuid
           AND status = 'active'
         LIMIT 1`,
        [ctx.workspace_id, ctx.user_id],
      );
      const epochRow = epochRes.rows[0];
      if (!epochRow) {
        return { skip: true as const };
      }
      const expectedEpoch = BigInt(epochRow.epoch);

      const connRes = await tx.client.query<{
        id: string;
        provider: string;
        status: string;
        scope_id: string;
        revision: string;
      }>(
        `SELECT id, provider, status, scope_id, revision::text AS revision
         FROM public.broker_connections
         WHERE workspace_id = $1::uuid
           AND id = $2::uuid
           AND owner_user_id = $3::uuid`,
        [ctx.workspace_id, connectionId, ctx.user_id],
      );
      const conn = connRes.rows[0];
      if (!conn || conn.status !== "active") {
        return { skip: true as const };
      }

      let openedGrant: BrokerGrant | null = null;
      let storedRef: BrokerRef = { id: connectionId, provider: conn.provider };
      try {
        const opened = await openBrokerCredential(
          tx,
          ctx,
          connectionId,
          conn.provider,
          { ...(options.keyring ? { keyring: options.keyring } : {}) },
        );
        openedGrant = opened.grant;
        storedRef = opened.ref;
      } catch (err) {
        if (!(err instanceof NotFoundError)) {
          throw err;
        }
      }

      const accRes = await tx.client.query<{
        id: string;
        remote_ref: string;
        portfolio_id: string | null;
      }>(
        `SELECT id, remote_ref, portfolio_id
         FROM public.broker_accounts
         WHERE workspace_id = $1::uuid
           AND connection_id = $2::uuid
           AND owner_user_id = $3::uuid
           AND active = true
           AND portfolio_id IS NOT NULL
         ORDER BY remote_ref ASC`,
        [ctx.workspace_id, connectionId, ctx.user_id],
      );

      const cpRes = await tx.client.query<{
        broker_account_id: string;
        cursor: string | null;
        watermark: Date | string | null;
      }>(
        `SELECT broker_account_id, cursor, watermark
         FROM public.broker_checkpoints
         WHERE workspace_id = $1::uuid
           AND owner_user_id = $2::uuid
           AND stream = 'fills'`,
        [ctx.workspace_id, ctx.user_id],
      );
      const cpByAcc = new Map<
        string,
        { cursor: string | null; watermark: Day | null }
      >();
      for (const row of cpRes.rows) {
        const wm =
          row.watermark instanceof Date
            ? (row.watermark.toISOString().slice(0, 10) as Day)
            : typeof row.watermark === "string"
              ? (row.watermark.slice(0, 10) as Day)
              : null;
        cpByAcc.set(row.broker_account_id, {
          cursor: row.cursor,
          watermark: wm,
        });
      }

      return {
        skip: false as const,
        expectedEpoch,
        conn,
        openedGrant,
        storedRef,
        accounts: accRes.rows,
        cpByAcc,
      };
    },
    { pool: options.pool },
  );

  let totalAdded = 0;
  let totalLinked = 0;
  let totalRevised = 0;
  const unresolved: string[] = [];
  const basisMissing: Id[] = [];

  if (preflight.skip || preflight.accounts.length === 0) {
    if (!preflight.skip && preflight.openedGrant) {
      preflight.openedGrant.secret.fill(0);
    }
    return {
      added: 0,
      linked: 0,
      revised: 0,
      unresolved,
      basisMissing,
    };
  }

  // Reconstruct authenticated provider session outside DB locks & zero secret immediately
  let ref: BrokerRef = preflight.storedRef;
  if (preflight.openedGrant) {
    try {
      ref = await provider.connect(ctx, preflight.openedGrant);
    } finally {
      preflight.openedGrant.secret.fill(0);
    }
  }

  const expectedEpoch = preflight.expectedEpoch;
  let expectedRevision = BigInt(preflight.conn.revision);
  let drifted = false;
  let totalPagesFetched = 0;

  for (const acc of preflight.accounts) {
    if (drifted || !acc.portfolio_id || totalPagesFetched >= maxPages) break;

    const cp = preflight.cpByAcc.get(acc.id);
    const prevWatermark: Day | null = cp?.watermark ?? null;
    const fromDay: Day = prevWatermark
      ? subtractDays(prevWatermark, OVERLAP_DAYS)
      : (provider.capabilities().historyFrom ?? ("2020-01-01" as Day));

    let cursor: string | null = cp?.cursor ?? null;
    const seenCursors = new Set<string>();
    if (cursor !== null) seenCursors.add(cursor);

    while (totalPagesFetched < maxPages) {
      // Re-verify proven read-only permissions BEFORE EVERY SINGLE PAGE!
      const proof = await provider.verifyPermissions(ctx, ref);
      try {
        assertReadOnly(proof, {
          expectedRef: ref,
          requiredAccounts: [acc.remote_ref],
        });
      } catch {
        // Permission drift detected -> halt immediately & mark connection paused_drift
        // Guarded by active status + expectedRevision so concurrent revoke is never overwritten!
        drifted = true;
        await withScope(
          ctx,
          async (tx) => {
            await tx.client.query(
              `UPDATE public.broker_connections
               SET status = 'paused_drift',
                   checked_at = now(),
                   updated_at = now(),
                   revision = revision + 1
               WHERE workspace_id = $1::uuid
                 AND id = $2::uuid
                 AND owner_user_id = $3::uuid
                 AND status = 'active'
                 AND revision = $4::bigint`,
              [ctx.workspace_id, connectionId, ctx.user_id, expectedRevision.toString()],
            );
          },
          { pool: options.pool, expectedEpoch },
        );
        break;
      }

      const page = await provider.pullEvents(
        ctx,
        ref,
        acc.remote_ref,
        { from: fromDay, to: today },
        cursor,
      );
      totalPagesFetched += 1;

      // Strict selected-account isolation: reject any page belonging to a different account
      if (page.account !== acc.remote_ref) {
        throw new ForbiddenError(
          `Broker provider returned events for unselected account '${page.account}' (expected '${acc.remote_ref}')`,
          { code: "BROKER_ACCOUNT_MISMATCH" },
        );
      }

      // Detect cursor loop BEFORE persisting checkpoint so a subsequent run never replays the loop!
      const isCursorLoop = page.next !== null && seenCursors.has(page.next);
      const nextCursorToSave = isCursorLoop ? null : page.next;
      // Only advance watermark to `today` when the stream completes (`page.next === null`)
      const watermarkToSave: Day | null =
        page.next === null ? today : prevWatermark;

      // Optionally pull control positions when completing the account stream
      let observations: PositionObservation[] | undefined;
      if (page.next === null && provider.pullPositions) {
        try {
          const posRows = await provider.pullPositions(ctx, ref, acc.remote_ref);
          if (posRows.length > 0) {
            observations = posRows.map((p) => ({
              instrumentId: p.instrument,
              atoms: p.qty.atoms,
              scale: p.qty.scale,
            }));
          }
        } catch {
          // Non-fatal: control position check is best-effort
        }
      }

      // Atomically commit page events + checkpoint in a single scoped transaction,
      // re-verifying module enabled, active connection status + revision, account mapping, and membership epoch
      const commitOutcome = await withScope(
        ctx,
        async (tx) => {
          const stillOn = await enabled(tx, "broker_sync");
          if (!stillOn) return { committed: false as const };

          const cCheck = await tx.client.query<{
            status: string;
            revision: string;
          }>(
            `SELECT status, revision::text AS revision
             FROM public.broker_connections
             WHERE workspace_id = $1::uuid
               AND id = $2::uuid
               AND owner_user_id = $3::uuid
             FOR UPDATE`,
            [ctx.workspace_id, connectionId, ctx.user_id],
          );
          const curConn = cCheck.rows[0];
          if (
            !curConn ||
            curConn.status !== "active" ||
            BigInt(curConn.revision) !== expectedRevision
          ) {
            return { committed: false as const };
          }

          // Revalidate account active flag & portfolio mapping at commit time
          const aCheck = await tx.client.query<{
            active: boolean;
            portfolio_id: string | null;
          }>(
            `SELECT active, portfolio_id
             FROM public.broker_accounts
             WHERE workspace_id = $1::uuid
               AND id = $2::uuid
               AND owner_user_id = $3::uuid
             FOR UPDATE`,
            [ctx.workspace_id, acc.id, ctx.user_id],
          );
          const curAcc = aCheck.rows[0];
          if (
            !curAcc ||
            !curAcc.active ||
            curAcc.portfolio_id !== acc.portfolio_id
          ) {
            return { committed: false as const };
          }

          const diff = await applyBrokerPage(tx, acc.portfolio_id!, page, {
            brokerAccountId: acc.id,
            recordCoverage: page.next === null,
            ...(observations ? { observations } : {}),
          });

          await tx.client.query(
            `INSERT INTO public.broker_checkpoints (
               workspace_id, scope_id, owner_user_id, visibility,
               broker_account_id, stream, cursor, watermark
             )
             VALUES ($1::uuid, $2::uuid, $3::uuid, 'private', $4::uuid, 'fills', $5, $6::date)
             ON CONFLICT (workspace_id, broker_account_id, stream)
             DO UPDATE SET
               cursor = EXCLUDED.cursor,
               watermark = EXCLUDED.watermark,
               updated_at = now(),
               revision = public.broker_checkpoints.revision + 1`,
            [
              ctx.workspace_id,
              preflight.conn.scope_id,
              ctx.user_id,
              acc.id,
              nextCursorToSave,
              watermarkToSave,
            ],
          );

          const revRes = await tx.client.query<{ revision: string }>(
            `UPDATE public.broker_connections
             SET checked_at = $4::timestamptz,
                 proof_version = proof_version + 1,
                 updated_at = now(),
                 revision = revision + 1
             WHERE workspace_id = $1::uuid
               AND id = $2::uuid
               AND owner_user_id = $3::uuid
             RETURNING revision::text AS revision`,
            [ctx.workspace_id, connectionId, ctx.user_id, proof.checkedAt],
          );

          return {
            committed: true as const,
            diff,
            newRevision: BigInt(revRes.rows[0]!.revision),
          };
        },
        { pool: options.pool, expectedEpoch },
      );

      if (!commitOutcome.committed) {
        break;
      }

      expectedRevision = commitOutcome.newRevision;
      totalAdded += commitOutcome.diff.added;
      totalLinked += commitOutcome.diff.linked;
      totalRevised += commitOutcome.diff.revised;
      unresolved.push(...commitOutcome.diff.unresolved);
      basisMissing.push(...commitOutcome.diff.basisMissing);

      if (!page.next || isCursorLoop) {
        break;
      }
      seenCursors.add(page.next);
      cursor = page.next;
    }
  }

  return {
    added: totalAdded,
    linked: totalLinked,
    revised: totalRevised,
    unresolved,
    basisMissing,
  };
}

let registeredBrokerProviders: ReadonlyMap<string, BrokerSyncProvider> =
  brokerProviders;
let brokerSyncHandlerRegistered = false;

/**
 * Registers the built-in M3v2-42 worker handler for `broker_sync.pull` lazily
 * (avoids circular top-level initialization with `jobs.ts` <-> `routes.ts`).
 * Executes the real `syncBroker()` lifecycle inside `prepare` (outside DB locks)
 * whenever the connection's provider is active in the configured registry (C1).
 */
export function ensureBrokerSyncJobHandlerRegistered(
  options: { readonly providers?: ReadonlyMap<string, BrokerSyncProvider> } = {},
): void {
  if (options.providers) {
    registeredBrokerProviders = options.providers;
  }
  if (brokerSyncHandlerRegistered) return;
  brokerSyncHandlerRegistered = true;
  registerJobHandler(BROKER_SYNC_PULL_JOB_KIND, {
    moduleKey: "broker_sync",
    allowedRoles: ["owner", "member"],
    prepare: async (exec) => {
      const lookup = await withScope(
        exec.ctx,
        async (tx) => {
          const stillOn = await enabled(tx, "broker_sync");
          if (!stillOn) return null;
          const connRes = await tx.client.query<{
            provider: string;
            status: string;
          }>(
            `SELECT provider, status
             FROM public.broker_connections
             WHERE workspace_id = $1::uuid
               AND id = $2::uuid
               AND owner_user_id = $3::uuid`,
            [exec.ctx.workspace_id, exec.resourceId, exec.ctx.user_id],
          );
          const conn = connRes.rows[0];
          if (!conn || conn.status !== "active") return null;
          return conn.provider;
        },
        {
          pool: exec.pool,
          role: "tresorium_worker",
          expectedEpoch: exec.actorEpoch,
        },
      );
      if (!lookup) return;
      const provider = registeredBrokerProviders.get(lookup);
      if (!provider) {
        // Provider is in file-only mode (not active in public registry)
        return;
      }
      await syncBroker(exec.ctx, exec.resourceId, provider, {
        pool: exec.pool,
      });
    },
    commit: async (_tx, _exec) => {
      // Each page + checkpoint is committed atomically inside syncBroker() with epoch & revision checks.
    },
  });
}

export function registerBrokerSyncJobRoutes(
  app: FastifyInstance,
  options: RegisterBrokerSyncJobRoutesOptions = {},
): void {
  ensureBrokerSyncJobHandlerRegistered(options);
  registerV1Route(app, {
    method: "POST",
    path: "/brokers/:id/sync",
    scope: "write:transactions",
    requireSessionOnly: true,
    moduleKey: "broker_sync",
    idempotent: true,
    summary:
      "Enqueue incremental broker synchronization (broker_sync.pull) with per-page permission re-check",
    tags: ["broker-sync"],
    paramsSchema: BrokerConnectionIdParamsSchema,
    responseSchema: BrokerSyncResponseSchema,
    handler: async ({ withScope: runScoped, ctx, params }) => {
      const outcome = await runScoped(async (tx) => {
        const res = await tx.client.query<{
          id: string;
          status: string;
          scope_id: string;
          revision: string;
        }>(
          `SELECT id, status, scope_id, revision::text AS revision
           FROM public.broker_connections
           WHERE workspace_id = $1::uuid
             AND id = $2::uuid
             AND owner_user_id = $3::uuid`,
          [ctx.workspace_id, params.id, ctx.user_id],
        );
        const row = res.rows[0];
        if (!row) {
          throw new NotFoundError("Broker connection not found");
        }
        if (row.status !== "active") {
          return { id: row.id, status: row.status, enqueued: false };
        }

        const privateScope: Scope = {
          scope_id: row.scope_id,
          workspace_id: ctx.workspace_id,
          owner_user_id: ctx.user_id,
          visibility: "private",
        };
        await enqueueJob(
          BROKER_SYNC_PULL_JOB_KIND,
          row.id,
          `broker-sync:${row.id}:${row.revision}:${Date.now()}`,
          {
            tx,
            scope: privateScope,
            moduleKey: "broker_sync",
          },
        );
        return { id: row.id, status: row.status, enqueued: true };
      });
      return {
        statusCode: 200,
        body: {
          connectionId: outcome.id,
          status: outcome.status,
          enqueued: outcome.enqueued,
        },
      };
    },
  });
}
