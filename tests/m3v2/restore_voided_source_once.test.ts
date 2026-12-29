import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backfill, publish } from "../../apps/api/src/backfill.js";
import {
  finalizeRestoredBatch,
  restoreSource,
} from "../../apps/api/src/reimport.js";
import {
  blockers,
  planRollback,
  reverseBatch,
} from "../../apps/api/src/rollback.js";
import { buildServer } from "../../apps/api/src/server.js";
import { syncDetailed } from "../../apps/api/src/sync.js";
import { createKeyring, seal } from "../../apps/api/src/vault.js";
import {
  balance,
  type BankSyncProvider,
  type Ctx,
  reconcileDetailed,
  type Scope,
} from "../../packages/core/src/index.js";
import { migrate, withScope } from "../../packages/db/src/index.js";
import { ENABLE_BANKING_PROVIDER_ID } from "../../packages/providers/src/enable.js";
import { assertM3v2Namespaces } from "../locales.js";
import { createTestDatabase, type TestDatabase } from "../pg.js";

function extractSetCookies(
  raw: string | string[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = entry.split(";")[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

function toCookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function toBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

const CUSTOM_CSV_MAPPING = {
  delimiter: ";" as const,
  headerRowIndex: 0,
  firstDataRowIndex: 1,
  columns: {
    booked: 0,
    payee: 1,
    title: 2,
    amount: 3,
    currency: 4,
    sourceId: 5,
  },
  amountMode: "signed" as const,
  decimalSeparator: "." as const,
  dateFormat: "YYYY-MM-DD" as const,
  defaultCurrency: "PLN",
};

function makeCustomCsv(
  rows: ReadonlyArray<readonly [string, string, string, string, string, string]>,
): string {
  const header = "Booked;Payee;Title;Amount;Currency;SourceId";
  return [header, ...rows.map((r) => r.join(";"))].join("\n");
}

interface PreviewVoidedSource {
  readonly transactionId: string;
  readonly sourceId: string;
  readonly currentRevision: string;
  readonly eligible: boolean;
  readonly effectId: string | null;
  readonly expectedRevision: string | null;
  readonly previousBatchId: string | null;
  readonly previousReversalId: string | null;
  readonly rejectionReason: string | null;
  readonly blockerReasons: readonly string[];
}

interface PreviewResponseBody {
  readonly status: "ready";
  readonly batch: {
    readonly id: string;
    readonly revision: string;
    readonly inputHash: string;
    readonly status: string;
  };
  readonly summary: {
    readonly totalRows: number;
    readonly importCount: number;
    readonly duplicateCount: number;
    readonly conflictCount: number;
    readonly voidedConflictCount: number;
    readonly restorableCount: number;
    readonly skipCount: number;
    readonly errorCount: number;
  };
  readonly rows: Array<{
    readonly rowId: string;
    readonly rowIndex: number;
    readonly decision: string;
    readonly reason: string | null;
    readonly errorCode: string | null;
    readonly transactionId: string | null;
    readonly sourceId: string | null;
    readonly voidedSource: PreviewVoidedSource | null;
  }>;
  readonly opening: {
    readonly accountRevision: string;
    readonly currency: string;
    readonly mode: string;
    readonly current: {
      readonly state: "known" | "unknown";
      readonly on: string;
      readonly minor: string | null;
    };
    readonly proposed: {
      readonly state: "known" | "unknown";
      readonly on: string;
      readonly minor: string | null;
    };
    readonly equation: {
      readonly currency: string;
      readonly anchorMinor: string | null;
      readonly existingPostedMinor: string;
      readonly newImportMinor: string;
      readonly deltaMinor: string;
      readonly openingMinor: string | null;
    };
    readonly changed: boolean;
    readonly requiresAcceptance: boolean;
  };
}

interface CommitResponseBody {
  readonly batch: {
    readonly id: string;
    readonly status: string;
    readonly revision: string;
  };
  readonly postedIds: string[];
  readonly postedCount: number;
  readonly restoredIds: string[];
  readonly restoredCount: number;
  readonly duplicateIds: string[];
  readonly duplicateCount: number;
  readonly skippedCount: number;
  readonly transferPairs: Array<{
    readonly id: string;
    readonly status: string;
    readonly leftTransactionId: string;
    readonly rightTransactionId: string;
  }>;
  readonly decisions: Array<{
    readonly rowIndex: number;
    readonly decision: string;
    readonly reason: string | null;
    readonly transactionId: string | null;
  }>;
  readonly opening: {
    readonly accountRevision: string;
    readonly state: "known" | "unknown";
    readonly on: string;
    readonly minor: string | null;
    readonly delta: string;
    readonly changed: boolean;
  };
}

describe("M3v2-09 · Controlled restoration of rollback-voided sources (restore_voided_source_once)", () => {
  const baseUrl = "http://localhost:3109";
  let db: TestDatabase;
  let adminPool: ReturnType<TestDatabase["createPool"]>;
  let appPool: ReturnType<TestDatabase["createPool"]>;
  let authPool: ReturnType<TestDatabase["createPool"]>;
  let bootstrapPool: ReturnType<TestDatabase["createPool"]>;
  let auditPool: ReturnType<TestDatabase["createPool"]>;
  let keyring: ReturnType<typeof createKeyring>;
  let app: Awaited<ReturnType<typeof buildServer>>;

  interface AuthedUser {
    readonly userId: string;
    readonly workspaceId: string;
    readonly jar: Map<string, string>;
    readonly csrfToken: string;
    readonly ctx: Ctx;
  }

  async function signUpUser(name: string): Promise<AuthedUser> {
    const email = `${name.toLowerCase().replace(/[^a-z0-9]/g, "")}-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: baseUrl, "content-type": "application/json" },
      payload: { email, password: "Str0ng!Password123", name },
    });
    expect(res.statusCode).toBe(200);
    const jar = extractSetCookies(res.headers["set-cookie"]);
    const userId = (res.json() as { user: { id: string } }).user.id;

    const csrfRes = await app.inject({
      method: "GET",
      url: "/api/security/csrf",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(csrfRes.statusCode).toBe(200);
    for (const [k, v] of extractSetCookies(csrfRes.headers["set-cookie"])) {
      jar.set(k, v);
    }
    const csrfToken = (csrfRes.json() as { csrfToken: string }).csrfToken;

    const prefRes = await app.inject({
      method: "GET",
      url: "/api/v1/preferences",
      headers: { cookie: toCookieHeader(jar) },
    });
    expect(prefRes.statusCode).toBe(200);
    const workspaceId = (prefRes.json() as { workspaceId: string }).workspaceId;

    return {
      userId,
      workspaceId,
      jar,
      csrfToken,
      ctx: { workspace_id: workspaceId, user_id: userId, role: "owner" },
    };
  }

  function writeHeaders(
    user: AuthedUser,
    idempotencyKey?: string,
  ): Record<string, string> {
    return {
      origin: baseUrl,
      cookie: toCookieHeader(user.jar),
      "x-csrf-token": user.csrfToken,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    };
  }

  function readHeaders(user: AuthedUser): Record<string, string> {
    return {
      cookie: toCookieHeader(user.jar),
    };
  }

  async function createAccount(
    user: AuthedUser,
    input: {
      readonly name: string;
      readonly currency?: string;
      readonly openingBalanceMinor?: string;
      readonly openingBalanceOn: string;
      readonly visibility?: "shared" | "private";
    },
  ): Promise<{ id: string; scopeId: string; revision: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/accounts",
      headers: writeHeaders(user, `acc-${crypto.randomUUID()}`),
      payload: {
        name: input.name,
        kind: "checking",
        currency: input.currency ?? "PLN",
        openingBalanceOn: input.openingBalanceOn,
        openingState: "known",
        openingBalanceMinor: input.openingBalanceMinor ?? "100000",
        visibility: input.visibility ?? "shared",
      },
    });
    expect(res.statusCode).toBe(201);
    return (
      res.json() as {
        account: { id: string; scopeId: string; revision: string };
      }
    ).account;
  }

  async function previewCsv(
    user: AuthedUser,
    accountId: string,
    rows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    >,
    opts?: {
      readonly openingAnchor?:
        | { readonly kind: "before" | "after" | "on"; readonly day: string; readonly minor: string }
        | { readonly kind: "unknown" };
      readonly restoreRowIndices?: readonly number[];
    },
  ): Promise<PreviewResponseBody> {
    const csv = makeCustomCsv(rows);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/imports/preview",
      headers: writeHeaders(user),
      payload: {
        accountId,
        format: "csv",
        fileBase64: toBase64(csv),
        mapping: CUSTOM_CSV_MAPPING,
        ...(opts?.openingAnchor ? { openingAnchor: opts.openingAnchor } : {}),
        ...(opts?.restoreRowIndices
          ? { restoreRowIndices: [...opts.restoreRowIndices] }
          : {}),
      },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as PreviewResponseBody;
  }

  async function fullRollback(
    user: AuthedUser,
    batchId: string,
  ): Promise<{
    reversalId: string;
    voidedIds: string[];
    rejectedProposalIds: string[];
  }> {
    const planRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${batchId}/rollback`,
      headers: readHeaders(user),
    });
    expect(planRes.statusCode).toBe(200);
    const plan = planRes.json() as {
      digest: string;
      canFullRollback: boolean;
    };
    expect(plan.canFullRollback).toBe(true);

    const execRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${batchId}/rollback`,
      headers: writeHeaders(user, `rb-${crypto.randomUUID()}`),
      payload: { digest: plan.digest, mode: "full" },
    });
    expect(execRes.statusCode).toBe(200);
    return execRes.json() as {
      reversalId: string;
      voidedIds: string[];
      rejectedProposalIds: string[];
    };
  }

  async function getPostedAndDelta(
    user: AuthedUser,
    accountId: string,
    openingMinor: bigint,
    asOfDay: string,
  ): Promise<[number, bigint]> {
    return withScope(
      user.ctx,
      async (tx) => {
        const cntRes = await tx.client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
           FROM public.transactions
           WHERE account_id = $1::uuid
             AND status = 'posted'`,
          [accountId],
        );
        const bal = await balance(tx, accountId, asOfDay);
        return [Number(cntRes.rows[0]!.cnt), bal.minor - openingMinor];
      },
      { pool: appPool },
    );
  }

  beforeAll(async () => {
    db = await createTestDatabase();
    await migrate({ connectionString: db.connectionString });

    const appUrl = await db.createRestrictedLoginUrl(["tresorium_app"]);
    const authUrl = await db.createRestrictedLoginUrl(["tresorium_auth"]);
    const bootstrapUrl = await db.createRestrictedLoginUrl([
      "tresorium_bootstrap",
    ]);
    const auditUrl = await db.createRestrictedLoginUrl(["tresorium_audit"]);

    adminPool = db.createPool(db.connectionString);
    appPool = db.createPool(appUrl);
    authPool = db.createPool(authUrl);
    bootstrapPool = db.createPool(bootstrapUrl);
    auditPool = db.createPool(auditUrl);

    keyring = createKeyring({
      activeVersion: 1,
      keys: { 1: crypto.randomBytes(32) },
      authKey: crypto.randomBytes(32),
    });

    app = await buildServer({
      logger: false,
      staticDir: false,
      pool: appPool,
      verifyMigrations: false,
      rateLimit: false,
      authOptions: {
        baseURL: baseUrl,
        trustedOrigins: [baseUrl],
        rpID: "localhost",
        rpName: "Tresorium",
        authPool,
        bootstrapDb: bootstrapPool,
        auditDb: auditPool,
        keyring,
        rateLimitEnabled: false,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.cleanup();
  }, 60_000);

  it("restore_voided_source_once: full rollback of -4299n -> re-upload proposes restoration -> commit without consent 409 -> commit with consent twice yields [posted, delta] = [1, -4299n] with exact same UUID, source_id, source, and recalculated wealth_days", async () => {
    const user = await signUpUser("RestoreOnce");
    const openingMinor = 100_000n;
    const acc = await createAccount(user, {
      name: "Main Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: openingMinor.toString(10),
    });

    const scope: Scope = {
      workspace_id: user.workspaceId,
      scope_id: acc.scopeId,
      owner_user_id: user.userId,
      visibility: "shared",
    };

    // Publish an active wealth valuation run before import so we verify live wealth recalculation
    const initialRunId = await backfill(user.ctx, scope, "2026-03-01", "2026-03-10", {
      baseCurrency: "PLN",
      pool: appPool,
    });
    await publish(initialRunId, { ctx: user.ctx, pool: appPool });

    const rows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-03-05", "Biedronka", "Groceries", "-42.99", "PLN", "SRC-4299-A"]];

    // 1. Initial import & commit (Batch 1)
    const preview1 = await previewCsv(user, acc.id, rows);
    expect(preview1.summary.importCount).toBe(1);
    const commit1Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview1.batch.id}/commit`,
      headers: writeHeaders(user, `c1-${crypto.randomUUID()}`),
      payload: {
        revision: preview1.batch.revision,
        inputHash: preview1.batch.inputHash,
      },
    });
    expect(commit1Res.statusCode).toBe(200);
    const commit1 = commit1Res.json() as CommitResponseBody;
    expect(commit1.postedIds).toHaveLength(1);
    const originalTxId = commit1.postedIds[0]!;

    const originalTxRow = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{
          id: string;
          source: string;
          source_id: string | null;
          fingerprint: string | null;
          status: string;
          revision: string;
        }>(
          `SELECT id, source, source_id, fingerprint, status, revision::text AS revision
           FROM public.transactions
           WHERE id = $1::uuid`,
          [originalTxId],
        );
        return res.rows[0]!;
      },
      { pool: appPool },
    );
    expect(originalTxRow.source_id).toBe("SRC-4299-A");
    expect(await getPostedAndDelta(user, acc.id, openingMinor, "2026-03-10")).toEqual([
      1,
      -4299n,
    ]);

    // 2. Full rollback of Batch 1 -> voids -4299n
    const rb1 = await fullRollback(user, preview1.batch.id);
    expect(rb1.voidedIds).toEqual([originalTxId]);
    expect(await getPostedAndDelta(user, acc.id, openingMinor, "2026-03-10")).toEqual([
      0,
      0n,
    ]);

    // 3. Re-upload the exact same file (Batch 2) -> preview proposes controlled restoration
    const preview2 = await previewCsv(user, acc.id, rows);
    expect(preview2.status).toBe("ready");
    expect(preview2.summary.conflictCount).toBe(1);
    expect(preview2.summary.voidedConflictCount).toBe(1);
    expect(preview2.summary.restorableCount).toBe(1);
    expect(preview2.rows).toHaveLength(1);

    const row2 = preview2.rows[0]!;
    expect(row2.decision).toBe("conflict");
    expect(row2.reason).toBe("VOIDED_SOURCE_ID_CONFLICT");
    expect(row2.transactionId).toBe(originalTxId);
    expect(row2.voidedSource).not.toBeNull();
    expect(row2.voidedSource!.eligible).toBe(true);
    expect(row2.voidedSource!.transactionId).toBe(originalTxId);
    expect(row2.voidedSource!.sourceId).toBe("SRC-4299-A");
    expect(row2.voidedSource!.effectId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(row2.voidedSource!.expectedRevision).toBe("2");
    expect(row2.voidedSource!.previousBatchId).toBe(preview1.batch.id);
    expect(row2.voidedSource!.previousReversalId).toBe(rb1.reversalId);
    expect(row2.voidedSource!.rejectionReason).toBeNull();
    expect(row2.voidedSource!.blockerReasons).toEqual([]);

    // 4. Commit WITHOUT consent -> 409 (zero DB writes!)
    const noConsentRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview2.batch.id}/commit`,
      headers: writeHeaders(user, `no-consent-${crypto.randomUUID()}`),
      payload: {
        revision: preview2.batch.revision,
        inputHash: preview2.batch.inputHash,
      },
    });
    expect(noConsentRes.statusCode).toBe(409);

    // Attempting to bypass via resolutions: { "0": "import" } -> ALSO 409!
    const bypassRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview2.batch.id}/commit`,
      headers: writeHeaders(user, `bypass-${crypto.randomUUID()}`),
      payload: {
        revision: preview2.batch.revision,
        inputHash: preview2.batch.inputHash,
        resolutions: { "0": "import" },
      },
    });
    expect(bypassRes.statusCode).toBe(409);
    expect(await getPostedAndDelta(user, acc.id, openingMinor, "2026-03-10")).toEqual([
      0,
      0n,
    ]);

    // 5. Commit WITH explicit consent TWICE (same Idempotency-Key + second re-upload of same file)
    const restoreIdemKey = `restore-once-${crypto.randomUUID()}`;
    const commitPayload = {
      revision: preview2.batch.revision,
      inputHash: preview2.batch.inputHash,
      restores: [
        {
          rowIndex: 0,
          effectId: row2.voidedSource!.effectId!,
          expectedRevision: row2.voidedSource!.expectedRevision!,
        },
      ],
    };

    const restore1Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview2.batch.id}/commit`,
      headers: writeHeaders(user, restoreIdemKey),
      payload: commitPayload,
    });
    expect(restore1Res.statusCode).toBe(200);
    const restore1 = restore1Res.json() as CommitResponseBody;
    expect(restore1.batch.status).toBe("committed");
    expect(restore1.restoredIds).toEqual([originalTxId]);
    expect(restore1.restoredCount).toBe(1);
    expect(restore1.postedIds).toEqual([]);
    expect(restore1.postedCount).toBe(0);

    // Second submission with the SAME Idempotency-Key replays cleanly
    const restoreReplayRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview2.batch.id}/commit`,
      headers: writeHeaders(user, restoreIdemKey),
      payload: commitPayload,
    });
    expect(restoreReplayRes.statusCode).toBe(200);
    expect(restoreReplayRes.json()).toEqual(restore1);

    // Re-uploading the exact same file again after restore deduplicates cleanly
    const preview3 = await previewCsv(user, acc.id, rows);
    expect(preview3.summary.duplicateCount).toBe(1);
    expect(preview3.summary.conflictCount).toBe(0);
    expect(preview3.rows[0]!.voidedSource).toBeNull();
    const commit3Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${preview3.batch.id}/commit`,
      headers: writeHeaders(user, `c3-${crypto.randomUUID()}`),
      payload: {
        revision: preview3.batch.revision,
        inputHash: preview3.batch.inputHash,
      },
    });
    expect(commit3Res.statusCode).toBe(200);
    const commit3 = commit3Res.json() as CommitResponseBody;
    expect(commit3.postedCount).toBe(0);
    expect(commit3.restoredCount).toBe(0);
    expect(commit3.duplicateIds).toEqual([originalTxId]);

    // Core assertion from brief: [posted, delta] === [1, -4299n]
    const [posted, delta] = await getPostedAndDelta(
      user,
      acc.id,
      openingMinor,
      "2026-03-10",
    );
    expect([posted, delta]).toEqual([1, -4299n]);

    // Verify exact same UUID, source_id, source, status = 'posted', voided_at = NULL, revision = 3, 'restored' effect & wealth_days!
    const dbCheck = await withScope(
      user.ctx,
      async (tx) => {
        const txRows = await tx.client.query<{
          id: string;
          source: string;
          source_id: string | null;
          status: string;
          voided_at: Date | null;
          revision: string;
        }>(
          `SELECT id, source, source_id, status, voided_at, revision::text AS revision
           FROM public.transactions
           WHERE account_id = $1::uuid`,
          [acc.id],
        );
        const effRows = await tx.client.query<{
          kind: string;
          transaction_id: string | null;
          row_id: string | null;
          after_revision: string;
          after_digest: string;
        }>(
          `SELECT kind, transaction_id, row_id, after_revision::text AS after_revision, after_digest
           FROM public.import_effects
           WHERE batch_id = $1::uuid`,
          [preview2.batch.id],
        );
        const wealthRes = await tx.client.query<{
          day: string;
          cash_minor: string;
        }>(
          `SELECT wd.day::text AS day, wd.cash_minor::text AS cash_minor
           FROM public.wealth_days AS wd
           JOIN public.valuation_runs AS vr
             ON vr.workspace_id = wd.workspace_id
            AND vr.scope_id = wd.scope_id
            AND vr.id = wd.run_id
           WHERE vr.scope_id = $1::uuid
             AND vr.state = 'published'
             AND vr.is_active = true
             AND wd.day IN ('2026-03-04', '2026-03-05', '2026-03-10')
           ORDER BY wd.day ASC`,
          [acc.scopeId],
        );
        const uidxRes = await adminPool.query<{ indexname: string }>(
          `SELECT indexname
           FROM pg_indexes
           WHERE schemaname = 'public'
             AND indexname = 'transactions_ws_scope_account_source_id_uidx'`,
        );
        return {
          txRows: txRows.rows,
          effRows: effRows.rows,
          wealthDays: wealthRes.rows,
          hasUidx: uidxRes.rows.length === 1,
        };
      },
      { pool: appPool },
    );

    expect(dbCheck.hasUidx).toBe(true);
    expect(dbCheck.txRows).toHaveLength(1);
    expect(dbCheck.txRows[0]!.id).toBe(originalTxId);
    expect(dbCheck.txRows[0]!.source).toBe(originalTxRow.source);
    expect(dbCheck.txRows[0]!.source_id).toBe("SRC-4299-A");
    expect(dbCheck.txRows[0]!.status).toBe("posted");
    expect(dbCheck.txRows[0]!.voided_at).toBeNull();
    expect(dbCheck.txRows[0]!.revision).toBe("3");

    expect(dbCheck.effRows).toEqual([
      expect.objectContaining({
        kind: "restored",
        transaction_id: originalTxId,
        row_id: row2.rowId,
        after_revision: "3",
      }),
    ]);
    expect(dbCheck.effRows[0]!.after_digest).toMatch(/^[0-9a-f]{64}$/);

    // Wealth history reflects 100000 before 2026-03-05 and 95701 from 2026-03-05 onward
    expect(
      dbCheck.wealthDays.map((w) => [w.day.slice(0, 10), w.cash_minor]),
    ).toEqual([
      ["2026-03-04", "100000"],
      ["2026-03-05", "95701"],
      ["2026-03-10", "95701"],
    ]);
  });

  it("reverses ONLY the reactivation when rolling back the new batch, re-runs transfer detection on restore, protects edited restored rows, and permits subsequent controlled restoration against the new restored effect", async () => {
    const user = await signUpUser("RollbackReactivation");
    const openingMinor = 100_000n;
    const accA = await createAccount(user, {
      name: "Checking A",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: openingMinor.toString(10),
    });
    const accB = await createAccount(user, {
      name: "Savings B",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "50000",
    });

    const scope: Scope = {
      workspace_id: user.workspaceId,
      scope_id: accA.scopeId,
      owner_user_id: user.userId,
      visibility: "shared",
    };
    const runId = await backfill(user.ctx, scope, "2026-03-01", "2026-03-10", {
      baseCurrency: "PLN",
      pool: appPool,
    });
    await publish(runId, { ctx: user.ctx, pool: appPool });

    const rowsA: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-03-05", "Own Transfer", "To Savings", "-42.99", "PLN", "SRC-TRF-4299"]];

    // Batch 1 imports -4299n on accA, then full rollback
    const p1 = await previewCsv(user, accA.id, rowsA);
    const c1 = (
      await app.inject({
        method: "POST",
        url: `/api/v1/imports/${p1.batch.id}/commit`,
        headers: writeHeaders(user, `rb-c1-${crypto.randomUUID()}`),
        payload: { revision: p1.batch.revision, inputHash: p1.batch.inputHash },
      })
    ).json() as CommitResponseBody;
    const txId = c1.postedIds[0]!;
    await fullRollback(user, p1.batch.id);

    // Seed a fee-bearing counterpart (+41.00 PLN) on accB so restoring -42.99 PLN triggers a proposed transfer!
    const manualInflowRes = await app.inject({
      method: "POST",
      url: "/api/v1/transactions",
      headers: writeHeaders(user, `trf-in-${crypto.randomUUID()}`),
      payload: {
        accountId: accB.id,
        bookedOn: "2026-03-05",
        amountMinor: "4100",
        payee: "Own Transfer",
        title: "From Checking A",
      },
    });
    expect(manualInflowRes.statusCode).toBe(201);

    // Batch 2 restores txId on accA -> transfer detection proposes pair!
    const p2 = await previewCsv(user, accA.id, rowsA);
    expect(p2.rows[0]!.voidedSource!.eligible).toBe(true);
    const c2Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p2.batch.id}/commit`,
      headers: writeHeaders(user, `rb-c2-${crypto.randomUUID()}`),
      payload: {
        revision: p2.batch.revision,
        inputHash: p2.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: p2.rows[0]!.voidedSource!.effectId!,
            expectedRevision: p2.rows[0]!.voidedSource!.expectedRevision!,
          },
        ],
      },
    });
    expect(c2Res.statusCode).toBe(200);
    const c2 = c2Res.json() as CommitResponseBody;
    expect(c2.restoredIds).toEqual([txId]);
    expect(c2.transferPairs).toHaveLength(1);
    expect(c2.transferPairs[0]!.status).toBe("proposed");
    const proposedPairId = c2.transferPairs[0]!.id;

    // Roll back Batch 2 -> voids ONLY reactivation of txId AND rejects the batch-2 proposal!
    const rb2 = await fullRollback(user, p2.batch.id);
    expect(rb2.voidedIds).toEqual([txId]);
    expect(rb2.rejectedProposalIds).toEqual([proposedPairId]);
    expect(await getPostedAndDelta(user, accA.id, openingMinor, "2026-03-10")).toEqual([
      0,
      0n,
    ]);

    // Verify Batch 1's reversal is completely untouched and txId is at revision 4
    const p3 = await previewCsv(user, accA.id, rowsA);
    expect(p3.rows[0]!.voidedSource!.eligible).toBe(true);
    expect(p3.rows[0]!.voidedSource!.expectedRevision).toBe("4");
    expect(p3.rows[0]!.voidedSource!.previousBatchId).toBe(p2.batch.id);

    // Stale effectId/revision from Batch 1 MUST be rejected with 409!
    const staleRestoreRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p3.batch.id}/commit`,
      headers: writeHeaders(user, `stale-e1-${crypto.randomUUID()}`),
      payload: {
        revision: p3.batch.revision,
        inputHash: p3.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: p2.rows[0]!.voidedSource!.effectId!,
            expectedRevision: "2",
          },
        ],
      },
    });
    expect(staleRestoreRes.statusCode).toBe(409);

    // Restoring with fresh Batch 2 effectId & revision 4 succeeds!
    const c3Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p3.batch.id}/commit`,
      headers: writeHeaders(user, `rb-c3-${crypto.randomUUID()}`),
      payload: {
        revision: p3.batch.revision,
        inputHash: p3.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: p3.rows[0]!.voidedSource!.effectId!,
            expectedRevision: "4",
          },
        ],
      },
    });
    expect(c3Res.statusCode).toBe(200);
    const c3 = c3Res.json() as CommitResponseBody;
    // [Block A2 I1] Rollback-rejected proposal from Batch 2 is cleanly rediscovered on Batch 3 restore!
    expect(c3.transferPairs).toHaveLength(1);
    expect(c3.transferPairs[0]!.status).toBe("proposed");
    expect(c3.transferPairs[0]!.id).not.toBe(proposedPairId);
    const rediscoveredPairId = c3.transferPairs[0]!.id;
    expect(await getPostedAndDelta(user, accA.id, openingMinor, "2026-03-10")).toEqual([
      1,
      -4299n,
    ]);

    // Edit the restored transaction -> Batch 3 rollback protects both the edited tx and its dependent proposal!
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${txId}`,
      headers: writeHeaders(user, `edit-restored-${crypto.randomUUID()}`),
      payload: { revision: "5", title: "Edited after second restore" },
    });
    expect(patchRes.statusCode).toBe(200);

    const planAfterEditRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${p3.batch.id}/rollback`,
      headers: readHeaders(user),
    });
    expect(planAfterEditRes.statusCode).toBe(200);
    const planAfterEdit = planAfterEditRes.json() as {
      canFullRollback: boolean;
      blocked: Array<{ id: string; reason: string }>;
    };
    expect(planAfterEdit.canFullRollback).toBe(false);
    expect(planAfterEdit.blocked).toHaveLength(2);
    expect(planAfterEdit.blocked).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: txId, reason: "TRANSACTION_MODIFIED" }),
        expect.objectContaining({
          id: rediscoveredPairId,
          reason: "PROPOSAL_MODIFIED",
        }),
      ]),
    );
  }, 60_000);

  it("rejects manual void, mismatched amount/date/fingerprint, stale revision, and direct restoreSource violations with 409", async () => {
    const user = await signUpUser("RejectGuards");
    const acc = await createAccount(user, {
      name: "Guard Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    // A. Manual void (NOT rolled back via import_reversals) -> 409
    const manualRows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-03-05", "Cafe", "Espresso", "-42.99", "PLN", "SRC-MANUAL-VOID"]];
    const pm1 = await previewCsv(user, acc.id, manualRows);
    const cm1 = (
      await app.inject({
        method: "POST",
        url: `/api/v1/imports/${pm1.batch.id}/commit`,
        headers: writeHeaders(user, `mv-c1-${crypto.randomUUID()}`),
        payload: { revision: pm1.batch.revision, inputHash: pm1.batch.inputHash },
      })
    ).json() as CommitResponseBody;
    const manualTxId = cm1.postedIds[0]!;

    // Manually void the transaction
    const voidRes = await app.inject({
      method: "POST",
      url: `/api/v1/transactions/${manualTxId}/void`,
      headers: writeHeaders(user, `mv-void-${crypto.randomUUID()}`),
      payload: { revision: "1" },
    });
    expect(voidRes.statusCode).toBe(200);

    const manualCreatedEffectId = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.import_effects WHERE batch_id = $1::uuid AND kind = 'created'`,
          [pm1.batch.id],
        );
        return res.rows[0]!.id;
      },
      { pool: appPool },
    );

    const pm2 = await previewCsv(user, acc.id, manualRows);
    expect(pm2.summary.voidedConflictCount).toBe(1);
    expect(pm2.summary.restorableCount).toBe(0);
    expect(pm2.rows[0]!.voidedSource!.eligible).toBe(false);
    expect(pm2.rows[0]!.voidedSource!.rejectionReason).toBe(
      "MANUAL_VOID_NOT_PROVEN",
    );
    expect(pm2.rows[0]!.voidedSource!.effectId).toBeNull();

    // Commit attempting to force-restore manually voided tx with its created effectId -> 409!
    const forgedManualRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pm2.batch.id}/commit`,
      headers: writeHeaders(user, `mv-forge-${crypto.randomUUID()}`),
      payload: {
        revision: pm2.batch.revision,
        inputHash: pm2.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: manualCreatedEffectId,
            expectedRevision: "2",
          },
        ],
      },
    });
    expect(forgedManualRes.statusCode).toBe(409);

    // B. Rollback-proven voided tx tested against amount, date, fingerprint, and revision mismatches -> 409
    const baseRows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-03-05", "Biedronka", "Milk", "-42.99", "PLN", "SRC-MISMATCH-1"]];
    const pb1 = await previewCsv(user, acc.id, baseRows);
    const cb1 = (
      await app.inject({
        method: "POST",
        url: `/api/v1/imports/${pb1.batch.id}/commit`,
        headers: writeHeaders(user, `mm-c1-${crypto.randomUUID()}`),
        payload: { revision: pb1.batch.revision, inputHash: pb1.batch.inputHash },
      })
    ).json() as CommitResponseBody;
    const mismatchTxId = cb1.postedIds[0]!;
    await fullRollback(user, pb1.batch.id);

    const provenEffectId = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{ id: string }>(
          `SELECT id FROM public.import_effects WHERE batch_id = $1::uuid AND kind = 'created'`,
          [pb1.batch.id],
        );
        return res.rows[0]!.id;
      },
      { pool: appPool },
    );

    // B1: Mismatched amount (-43.00 vs -42.99) -> 409
    const pAmount = await previewCsv(user, acc.id, [
      ["2026-03-05", "Biedronka", "Milk", "-43.00", "PLN", "SRC-MISMATCH-1"],
    ]);
    expect(pAmount.rows[0]!.voidedSource!.eligible).toBe(false);
    expect(pAmount.rows[0]!.voidedSource!.rejectionReason).toBe("AMOUNT_MISMATCH");
    const cAmount = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pAmount.batch.id}/commit`,
      headers: writeHeaders(user, `mm-amt-${crypto.randomUUID()}`),
      payload: {
        revision: pAmount.batch.revision,
        inputHash: pAmount.batch.inputHash,
        restores: [
          { rowIndex: 0, effectId: provenEffectId, expectedRevision: "2" },
        ],
      },
    });
    expect(cAmount.statusCode).toBe(409);

    // B2: Mismatched booked date (2026-03-06 vs 2026-03-05) -> 409
    const pDate = await previewCsv(user, acc.id, [
      ["2026-03-06", "Biedronka", "Milk", "-42.99", "PLN", "SRC-MISMATCH-1"],
    ]);
    expect(pDate.rows[0]!.voidedSource!.eligible).toBe(false);
    expect(pDate.rows[0]!.voidedSource!.rejectionReason).toBe(
      "BOOKED_DATE_MISMATCH",
    );
    const cDate = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pDate.batch.id}/commit`,
      headers: writeHeaders(user, `mm-date-${crypto.randomUUID()}`),
      payload: {
        revision: pDate.batch.revision,
        inputHash: pDate.batch.inputHash,
        restores: [
          { rowIndex: 0, effectId: provenEffectId, expectedRevision: "2" },
        ],
      },
    });
    expect(cDate.statusCode).toBe(409);

    // B3: Mismatched fingerprint (different payee/title) -> 409
    const pFp = await previewCsv(user, acc.id, [
      ["2026-03-05", "Lidl", "Milk", "-42.99", "PLN", "SRC-MISMATCH-1"],
    ]);
    expect(pFp.rows[0]!.voidedSource!.eligible).toBe(false);
    expect(pFp.rows[0]!.voidedSource!.rejectionReason).toBe(
      "FINGERPRINT_MISMATCH",
    );
    const cFp = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pFp.batch.id}/commit`,
      headers: writeHeaders(user, `mm-fp-${crypto.randomUUID()}`),
      payload: {
        revision: pFp.batch.revision,
        inputHash: pFp.batch.inputHash,
        restores: [
          { rowIndex: 0, effectId: provenEffectId, expectedRevision: "2" },
        ],
      },
    });
    expect(cFp.statusCode).toBe(409);

    // B4: Stale revision (expectedRevision = "1" instead of "2") -> 409
    const pExact = await previewCsv(user, acc.id, baseRows);
    const cStaleRev = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pExact.batch.id}/commit`,
      headers: writeHeaders(user, `mm-rev-${crypto.randomUUID()}`),
      payload: {
        revision: pExact.batch.revision,
        inputHash: pExact.batch.inputHash,
        restores: [
          { rowIndex: 0, effectId: provenEffectId, expectedRevision: "1" },
        ],
      },
    });
    expect(cStaleRev.statusCode).toBe(409);

    // C. Cross-account mismatch -> 409
    const otherAcc = await createAccount(user, {
      name: "Other Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "50000",
    });
    const pOtherAcc = await previewCsv(user, otherAcc.id, baseRows);
    const cOtherAcc = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pOtherAcc.batch.id}/commit`,
      headers: writeHeaders(user, `mm-acc-${crypto.randomUUID()}`),
      payload: {
        revision: pOtherAcc.batch.revision,
        inputHash: pOtherAcc.batch.inputHash,
        restores: [
          { rowIndex: 0, effectId: provenEffectId, expectedRevision: "2" },
        ],
      },
    });
    expect(cOtherAcc.statusCode).toBe(409);

    // D. Direct restoreSource(tx, batchId, rowId, effectId, expectedRevision) contract check
    //    First verify currency mismatch -> 409, then exact restore succeeds and returns mismatchTxId!
    await expect(
      withScope(
        user.ctx,
        async (tx) => {
          await tx.client.query(
            `UPDATE public.import_rows SET currency = 'EUR' WHERE id = $1::uuid`,
            [pExact.rows[0]!.rowId],
          );
          await restoreSource(
            tx,
            pExact.batch.id,
            pExact.rows[0]!.rowId,
            provenEffectId,
            2n,
          );
        },
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "RESTORE_CURRENCY_MISMATCH" });

    const restoredId = await withScope(
      user.ctx,
      (tx) =>
        restoreSource(
          tx,
          pExact.batch.id,
          pExact.rows[0]!.rowId,
          provenEffectId,
          2n,
        ),
      { pool: appPool },
    );
    expect(restoredId).toBe(mismatchTxId);

    // [Block A2 I2] Single-row standalone restoreSource auto-finalizes the batch to 'committed'
    // (immediately rollback-eligible without raw SQL hacks), so subsequent commit or duplicate restore
    // cleanly fails with 409 IMPORT_BATCH_COMMITTED.
    const commitAfterAutoFinalize = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pExact.batch.id}/commit`,
      headers: writeHeaders(user, `stale-after-standalone-${crypto.randomUUID()}`),
      payload: {
        revision: pExact.batch.revision,
        inputHash: pExact.batch.inputHash,
      },
    });
    expect(commitAfterAutoFinalize.statusCode).toBe(409);
    expect(commitAfterAutoFinalize.json()).toMatchObject({
      code: "IMPORT_BATCH_COMMITTED",
    });

    await expect(
      withScope(
        user.ctx,
        (tx) =>
          restoreSource(
            tx,
            pExact.batch.id,
            pExact.rows[0]!.rowId,
            provenEffectId,
            2n,
          ),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "IMPORT_BATCH_COMMITTED",
    });

    // Verify rollback immediately succeeds on the auto-finalized standalone batch!
    await fullRollback(user, pExact.batch.id);
    const pExactRevoided = await previewCsv(user, acc.id, [
      ...baseRows,
      ["2026-03-06", "Empik", "Second row", "-15.00", "PLN", "SRC-GUARD-SECOND"],
    ]);
    const latestEffId = pExactRevoided.rows[0]!.voidedSource!.effectId!;
    const latestExpectedRev = BigInt(
      pExactRevoided.rows[0]!.voidedSource!.expectedRevision!,
    );

    // Multi-row standalone restoreSource keeps batch in 'preview' while row 1 remains unprocessed:
    // increments revision -> stale commit hits REVISION_CONFLICT, bumped commit hits IMPORT_BATCH_NOT_EDITABLE,
    // duplicate restoreSource on same (batchId, rowId) hits RESTORE_ROW_ALREADY_EFFECTED, and
    // finalizeRestoredBatch(tx, batchId) cleanly commits the batch for rollback!
    const multiRestoredId = await withScope(
      user.ctx,
      (tx) =>
        restoreSource(
          tx,
          pExactRevoided.batch.id,
          pExactRevoided.rows[0]!.rowId,
          latestEffId,
          latestExpectedRev,
        ),
      { pool: appPool },
    );
    expect(multiRestoredId).toBe(mismatchTxId);

    const staleCommitMulti = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pExactRevoided.batch.id}/commit`,
      headers: writeHeaders(user, `stale-multi-${crypto.randomUUID()}`),
      payload: {
        revision: pExactRevoided.batch.revision,
        inputHash: pExactRevoided.batch.inputHash,
      },
    });
    expect(staleCommitMulti.statusCode).toBe(409);
    expect(staleCommitMulti.json()).toMatchObject({
      code: "REVISION_CONFLICT",
    });

    const bumpedCommitMulti = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pExactRevoided.batch.id}/commit`,
      headers: writeHeaders(user, `bumped-multi-${crypto.randomUUID()}`),
      payload: {
        revision: String(BigInt(pExactRevoided.batch.revision) + 1n),
        inputHash: pExactRevoided.batch.inputHash,
      },
    });
    expect(bumpedCommitMulti.statusCode).toBe(409);
    expect(bumpedCommitMulti.json()).toMatchObject({
      code: "IMPORT_BATCH_NOT_EDITABLE",
    });

    await expect(
      withScope(
        user.ctx,
        (tx) =>
          restoreSource(
            tx,
            pExactRevoided.batch.id,
            pExactRevoided.rows[0]!.rowId,
            latestEffId,
            latestExpectedRev,
          ),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "RESTORE_ROW_ALREADY_EFFECTED",
    });

    await withScope(
      user.ctx,
      (tx) => finalizeRestoredBatch(tx, pExactRevoided.batch.id),
      { pool: appPool },
    );

    const finalizedPlan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, pExactRevoided.batch.id),
      { pool: appPool },
    );
    expect(finalizedPlan.safe).toEqual([mismatchTxId]);
    expect(finalizedPlan.blocked).toEqual([]);

    // Calling restoreSource from a DIFFERENT preview batch on the already-restored tx fails with 409 RESTORE_NOT_VOIDED!
    const pAfterRestore = await previewCsv(user, acc.id, baseRows);
    await expect(
      withScope(
        user.ctx,
        (tx) =>
          restoreSource(
            tx,
            pAfterRestore.batch.id,
            pAfterRestore.rows[0]!.rowId,
            provenEffectId,
            2n,
          ),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "RESTORE_NOT_VOIDED" });
  }, 60_000);

  it("supports controlled restoration after safe partial rollback (keeping edited sibling untouched) and matches live OpenAPI 3.0.3 contract", async () => {
    const user = await signUpUser("PartialRollbackRestore");
    const openingMinor = 100_000n;
    const acc = await createAccount(user, {
      name: "Partial Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: openingMinor.toString(10),
    });

    const p1 = await previewCsv(user, acc.id, [
      ["2026-03-05", "Biedronka", "Clean Row", "-42.99", "PLN", "PART-CLEAN-1"],
      ["2026-03-06", "Empik", "Edited Row", "-20.00", "PLN", "PART-EDIT-1"],
    ]);
    const c1 = (
      await app.inject({
        method: "POST",
        url: `/api/v1/imports/${p1.batch.id}/commit`,
        headers: writeHeaders(user, `part-c1-${crypto.randomUUID()}`),
        payload: { revision: p1.batch.revision, inputHash: p1.batch.inputHash },
      })
    ).json() as CommitResponseBody;
    expect(c1.postedIds).toHaveLength(2);

    const txRows = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{ id: string; source_id: string }>(
          `SELECT id, source_id FROM public.transactions WHERE id = ANY($1::uuid[])`,
          [c1.postedIds],
        );
        return res.rows;
      },
      { pool: appPool },
    );
    const cleanTxId = txRows.find((r) => r.source_id === "PART-CLEAN-1")!.id;
    const editedTxId = txRows.find((r) => r.source_id === "PART-EDIT-1")!.id;

    // Edit PART-EDIT-1 so only PART-CLEAN-1 is rolled back in safe mode
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/transactions/${editedTxId}`,
      headers: writeHeaders(user, `part-edit-${crypto.randomUUID()}`),
      payload: { revision: "1", title: "Edited sibling" },
    });
    expect(patchRes.statusCode).toBe(200);

    const planRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${p1.batch.id}/rollback`,
      headers: readHeaders(user),
    });
    const plan = planRes.json() as { digest: string; canSafeRollback: boolean };
    expect(plan.canSafeRollback).toBe(true);

    const safeRbRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p1.batch.id}/rollback`,
      headers: writeHeaders(user, `part-safe-rb-${crypto.randomUUID()}`),
      payload: { digest: plan.digest, mode: "safe" },
    });
    expect(safeRbRes.statusCode).toBe(200);

    // Re-upload the SAME 2-row file: PART-CLEAN-1 proposes restore, PART-EDIT-1 is duplicate/conflict (title edited -> payload conflict, skipped)
    const p2 = await previewCsv(user, acc.id, [
      ["2026-03-05", "Biedronka", "Clean Row", "-42.99", "PLN", "PART-CLEAN-1"],
      ["2026-03-06", "Empik", "Edited Row", "-20.00", "PLN", "PART-EDIT-1"],
    ]);
    expect(p2.rows[0]!.voidedSource!.eligible).toBe(true);
    expect(p2.rows[0]!.voidedSource!.transactionId).toBe(cleanTxId);

    const c2Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p2.batch.id}/commit`,
      headers: writeHeaders(user, `part-c2-${crypto.randomUUID()}`),
      payload: {
        revision: p2.batch.revision,
        inputHash: p2.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: p2.rows[0]!.voidedSource!.effectId!,
            expectedRevision: p2.rows[0]!.voidedSource!.expectedRevision!,
          },
        ],
        resolutions: { "1": "skip" },
      },
    });
    expect(c2Res.statusCode).toBe(200);
    const c2 = c2Res.json() as CommitResponseBody;
    expect(c2.restoredIds).toEqual([cleanTxId]);

    // Rolling back Batch 2 reverses ONLY the reactivation of PART-CLEAN-1; PART-EDIT-1 stays posted!
    const rb2 = await fullRollback(user, p2.batch.id);
    expect(rb2.voidedIds).toEqual([cleanTxId]);
    expect(await getPostedAndDelta(user, acc.id, openingMinor, "2026-03-10")).toEqual([
      1,
      -2000n,
    ]);

    // Verify OpenAPI 3.0.3 parity between live server and committed packages/contracts/openapi.json
    const openapiRes = await app.inject({
      method: "GET",
      url: "/api/v1/openapi.json",
      headers: readHeaders(user),
    });
    expect(openapiRes.statusCode).toBe(200);
    const committedSpec = JSON.parse(
      fs.readFileSync(
        path.resolve(import.meta.dirname, "../../packages/contracts/openapi.json"),
        "utf8",
      ),
    );
    expect(openapiRes.json()).toEqual(committedSpec);
  }, 60_000);

  it("never auto-restores a voided transaction during PSD2 syncDetailed and preserves EN/PL day0 locale parity", async () => {
    // Verify EN/PL locale parity across all 24 namespaces (including day0.reimport)
    assertM3v2Namespaces();

    const user = await signUpUser("Psd2NoAutoRestore");
    const openingMinor = 100_000n;
    const acc = await createAccount(user, {
      name: "PSD2 Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: openingMinor.toString(10),
    });

    const rows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-03-05", "Biedronka", "Groceries", "-42.99", "PLN", "PSD2-SRC-4299"]];

    const p1 = await previewCsv(user, acc.id, rows);
    const c1 = (
      await app.inject({
        method: "POST",
        url: `/api/v1/imports/${p1.batch.id}/commit`,
        headers: writeHeaders(user, `psd2-c1-${crypto.randomUUID()}`),
        payload: { revision: p1.batch.revision, inputHash: p1.batch.inputHash },
      })
    ).json() as CommitResponseBody;
    const txId = c1.postedIds[0]!;
    await fullRollback(user, p1.batch.id);

    // Seed an active bank_connections + bank_account_links pointing to acc.id
    const connId = crypto.randomUUID();
    const remoteUid = `remote-uid-${crypto.randomUUID()}`;
    const connScope: Scope = {
      workspace_id: user.workspaceId,
      scope_id: acc.scopeId,
      owner_user_id: user.userId,
      visibility: "shared",
    };
    const connectionId = await withScope(
      user.ctx,
      async (tx) => {
        const envelope = await seal(
          tx,
          connScope,
          connId,
          new Uint8Array(
            Buffer.from(
              JSON.stringify({
                v: 1,
                provider: ENABLE_BANKING_PROVIDER_ID,
                sessionId: "sess-test-1",
                aspspName: "TestBank",
                aspspCountry: "PL",
                psuType: "personal",
                authorizedAt: "2026-03-01T10:00:00.000Z",
              }),
              "utf8",
            ),
          ),
          { keyring },
        );
        await tx.client.query(
          `INSERT INTO public.bank_connections (
             id, workspace_id, scope_id, owner_user_id, visibility,
             connected_by_user_id, provider, aspsp_name, aspsp_country, psu_type,
             status, valid_until,
             session_key_id, session_dek_version, session_nonce, session_tag, session_ciphertext
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text,
             $6::uuid, $7::text, 'TestBank', 'PL', 'personal',
             'active', now() + interval '60 days',
             $8::uuid, $9::integer, $10::bytea, $11::bytea, $12::bytea
           )`,
          [
            connId,
            connScope.workspace_id,
            connScope.scope_id,
            connScope.owner_user_id,
            connScope.visibility,
            user.userId,
            ENABLE_BANKING_PROVIDER_ID,
            envelope.keyId,
            envelope.version,
            Buffer.from(envelope.nonce),
            Buffer.from(envelope.tag),
            Buffer.from(envelope.ciphertext),
          ],
        );
        await tx.client.query(
          `INSERT INTO public.bank_account_links (
             workspace_id, scope_id, owner_user_id, visibility,
             bank_connection_id, remote_account_uid, account_id,
             iban_masked, account_name, currency, active
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::text,
             $5::uuid, $6::text, $7::uuid,
             'PL**1234', 'PSD2 Checking', 'PLN', true
           )`,
          [
            connScope.workspace_id,
            connScope.scope_id,
            connScope.owner_user_id,
            connScope.visibility,
            connId,
            remoteUid,
            acc.id,
          ],
        );
        return connId;
      },
      { pool: appPool },
    );

    const mockProvider: BankSyncProvider = {
      async begin() {
        throw new Error("not used");
      },
      async complete() {
        throw new Error("not used");
      },
      async pull() {
        return {
          rows: [
            {
              sourceId: "PSD2-SRC-4299",
              booked: "2026-03-05",
              occurred: null,
              amount: { minor: -4299n, currency: "PLN" },
              payee: "Biedronka",
              title: "Groceries",
            },
          ],
          balance: null,
          next: null,
        };
      },
      async revoke() {},
    };

    const syncRes = await syncDetailed(
      user.ctx,
      { id: connectionId, provider: ENABLE_BANKING_PROVIDER_ID },
      {
        pool: appPool,
        keyring,
        bankSyncProvider: mockProvider,
        now: () => new Date("2026-03-10T12:00:00.000Z"),
      },
    );

    expect(syncRes.bookedCount).toBe(0);
    expect(syncRes.duplicateCount).toBe(0);
    expect(await getPostedAndDelta(user, acc.id, openingMinor, "2026-03-10")).toEqual([
      0,
      0n,
    ]);

    const afterPsd2 = await withScope(
      user.ctx,
      async (tx) => {
        const tRes = await tx.client.query<{
          status: string;
          voided_at: Date | null;
          revision: string;
        }>(
          `SELECT status, voided_at, revision::text AS revision
           FROM public.transactions
           WHERE id = $1::uuid`,
          [txId],
        );
        const cRes = await tx.client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
           FROM public.booking_confirmations
           WHERE transaction_id = $1::uuid`,
          [txId],
        );
        return {
          tx: tRes.rows[0]!,
          confirmations: Number(cRes.rows[0]!.cnt),
        };
      },
      { pool: appPool },
    );

    expect(afterPsd2.tx.status).toBe("voided");
    expect(afterPsd2.tx.voided_at).not.toBeNull();
    expect(afterPsd2.tx.revision).toBe("2");
    expect(afterPsd2.confirmations).toBe(0);
  });

  it("marks duplicate identical lines for the same voided source in one batch as DUPLICATE_IN_BATCH, restores once without self-confirmation, and keeps the new batch rollbackable", async () => {
    const user = await signUpUser("DuplicateInBatchVoided");
    const openingMinor = 100_000n;
    const acc = await createAccount(user, {
      name: "DupInBatch Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: openingMinor.toString(10),
    });

    const singleRow: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-03-05", "Biedronka", "Groceries", "-42.99", "PLN", "DUP-BATCH-4299"]];

    const p1 = await previewCsv(user, acc.id, singleRow);
    const c1 = (
      await app.inject({
        method: "POST",
        url: `/api/v1/imports/${p1.batch.id}/commit`,
        headers: writeHeaders(user, `dup-c1-${crypto.randomUUID()}`),
        payload: { revision: p1.batch.revision, inputHash: p1.batch.inputHash },
      })
    ).json() as CommitResponseBody;
    const txId = c1.postedIds[0]!;
    await fullRollback(user, p1.batch.id);

    // Re-upload a CSV containing two identical lines sharing the voided source_id
    const p2 = await previewCsv(user, acc.id, [singleRow[0]!, singleRow[0]!]);
    expect(p2.summary.voidedConflictCount).toBe(2);
    expect(p2.summary.restorableCount).toBe(1);
    expect(p2.rows).toHaveLength(2);
    expect(p2.rows[0]!.voidedSource!.eligible).toBe(true);
    expect(p2.rows[0]!.voidedSource!.transactionId).toBe(txId);
    expect(p2.rows[1]!.voidedSource!.eligible).toBe(false);
    expect(p2.rows[1]!.voidedSource!.rejectionReason).toBe("DUPLICATE_IN_BATCH");
    expect(p2.rows[1]!.voidedSource!.effectId).toBeNull();

    const c2Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p2.batch.id}/commit`,
      headers: writeHeaders(user, `dup-c2-${crypto.randomUUID()}`),
      payload: {
        revision: p2.batch.revision,
        inputHash: p2.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: p2.rows[0]!.voidedSource!.effectId!,
            expectedRevision: p2.rows[0]!.voidedSource!.expectedRevision!,
          },
        ],
      },
    });
    expect(c2Res.statusCode).toBe(200);
    const c2 = c2Res.json() as CommitResponseBody;
    expect(c2.restoredIds).toEqual([txId]);
    expect(c2.restoredCount).toBe(1);
    expect(c2.postedCount).toBe(0);
    expect(c2.duplicateIds).toEqual([txId]);
    expect(await getPostedAndDelta(user, acc.id, openingMinor, "2026-03-10")).toEqual([
      1,
      -4299n,
    ]);

    // Verify no self-confirmation was written to booking_confirmations
    const confirmations = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
           FROM public.booking_confirmations
           WHERE transaction_id = $1::uuid`,
          [txId],
        );
        return Number(res.rows[0]!.cnt);
      },
      { pool: appPool },
    );
    expect(confirmations).toBe(0);

    // Rolling back Batch 2 still succeeds cleanly (no EXTERNAL_BOOKING_CONFIRMATION blocker!)
    const rb2 = await fullRollback(user, p2.batch.id);
    expect(rb2.voidedIds).toEqual([txId]);
    expect(await getPostedAndDelta(user, acc.id, openingMinor, "2026-03-10")).toEqual([
      0,
      0n,
    ]);
  });

  it("[Finding #1] aligns opening-balance preview and commit when restoring pre-opening rows or combining restores with an explicit openingAnchor", async () => {
    const user = await signUpUser("OpeningParityRestore");
    const acc = await createAccount(user, {
      name: "Opening Parity Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    // --- Part A: Pre-opening transaction (2026-02-20 < 2026-03-01) ---
    const preOpeningRows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-02-20", "Biedronka", "Early purchase", "-42.99", "PLN", "SRC-PRE-4299"]];

    const p1 = await previewCsv(user, acc.id, preOpeningRows);
    expect(p1.opening.mode).toBe("rebase_backward");
    expect(p1.opening.proposed).toEqual({
      state: "known",
      on: "2026-02-20",
      minor: "104299",
    });
    expect(p1.opening.requiresAcceptance).toBe(true);

    const c1Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p1.batch.id}/commit`,
      headers: writeHeaders(user, `pre-c1-${crypto.randomUUID()}`),
      payload: {
        revision: p1.batch.revision,
        inputHash: p1.batch.inputHash,
        acceptOpeningChange: true,
        expectedOpening: p1.opening.proposed,
      },
    });
    expect(c1Res.statusCode).toBe(200);
    const c1 = c1Res.json() as CommitResponseBody;
    const preTxId = c1.postedIds[0]!;
    expect(c1.opening.on).toBe("2026-02-20");
    expect(c1.opening.minor).toBe("104299");

    // Full rollback reverts BOTH the transaction AND opening_balance_on back to 2026-03-01 / 100000
    await fullRollback(user, p1.batch.id);

    // Re-upload WITHOUT restoreRowIndices -> opening preview does NOT include unchecked voided row
    const p2WithoutRestore = await previewCsv(user, acc.id, preOpeningRows);
    expect(p2WithoutRestore.rows[0]!.voidedSource!.eligible).toBe(true);
    expect(p2WithoutRestore.opening.mode).toBe("keep");
    expect(p2WithoutRestore.opening.requiresAcceptance).toBe(false);
    expect(p2WithoutRestore.opening.proposed).toEqual({
      state: "known",
      on: "2026-03-01",
      minor: "100000",
    });

    // Attempting to commit with stale previewed expectedOpening (100000 @ 2026-03-01) -> 409 OPENING_PREVIEW_MISMATCH!
    const mismatchPreRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p2WithoutRestore.batch.id}/commit`,
      headers: writeHeaders(user, `pre-mismatch-${crypto.randomUUID()}`),
      payload: {
        revision: p2WithoutRestore.batch.revision,
        inputHash: p2WithoutRestore.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: p2WithoutRestore.rows[0]!.voidedSource!.effectId!,
            expectedRevision: p2WithoutRestore.rows[0]!.voidedSource!.expectedRevision!,
          },
        ],
        acceptOpeningChange: true,
        expectedOpening: p2WithoutRestore.opening.proposed,
      },
    });
    expect(mismatchPreRes.statusCode).toBe(409);
    expect(mismatchPreRes.json()).toMatchObject({
      code: "OPENING_PREVIEW_MISMATCH",
    });

    // Re-preview WITH restoreRowIndices: [0] -> opening preview computes exact backward rebase!
    const p2WithRestore = await previewCsv(user, acc.id, preOpeningRows, {
      restoreRowIndices: [0],
    });
    expect(p2WithRestore.opening.mode).toBe("rebase_backward");
    expect(p2WithRestore.opening.changed).toBe(true);
    expect(p2WithRestore.opening.requiresAcceptance).toBe(true);
    expect(p2WithRestore.opening.proposed).toEqual({
      state: "known",
      on: "2026-02-20",
      minor: "104299",
    });

    // Commit WITH matching expectedOpening + acceptOpeningChange: true succeeds and rebases opening!
    const c2Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p2WithRestore.batch.id}/commit`,
      headers: writeHeaders(user, `pre-c2-${crypto.randomUUID()}`),
      payload: {
        revision: p2WithRestore.batch.revision,
        inputHash: p2WithRestore.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: p2WithRestore.rows[0]!.voidedSource!.effectId!,
            expectedRevision: p2WithRestore.rows[0]!.voidedSource!.expectedRevision!,
          },
        ],
        acceptOpeningChange: true,
        expectedOpening: p2WithRestore.opening.proposed,
      },
    });
    expect(c2Res.statusCode).toBe(200);
    const c2 = c2Res.json() as CommitResponseBody;
    expect(c2.restoredIds).toEqual([preTxId]);
    expect(c2.opening.on).toBe("2026-02-20");
    expect(c2.opening.minor).toBe("104299");
    expect(c2.opening.changed).toBe(true);

    // Rolling back Batch 2 cleanly reverts BOTH the reactivation and the backward rebase
    await fullRollback(user, p2WithRestore.batch.id);

    // --- Part B: Explicit openingAnchor ('after') combined with restored voided rows ---
    const anchorAcc = await createAccount(user, {
      name: "Anchor Parity Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });
    const anchorRows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-03-05", "Biedronka", "Anchor row", "-42.99", "PLN", "SRC-ANCHOR-4299"]];

    const pa1 = await previewCsv(user, anchorAcc.id, anchorRows);
    const ca1 = (
      await app.inject({
        method: "POST",
        url: `/api/v1/imports/${pa1.batch.id}/commit`,
        headers: writeHeaders(user, `anc-c1-${crypto.randomUUID()}`),
        payload: { revision: pa1.batch.revision, inputHash: pa1.batch.inputHash },
      })
    ).json() as CommitResponseBody;
    const anchorTxId = ca1.postedIds[0]!;
    await fullRollback(user, pa1.batch.id);

    const anchor = { kind: "after" as const, day: "2026-03-10", minor: "150000" };

    // Preview with anchor WITHOUT restoreRowIndices omits -4299n -> proposed 150000
    const pa2NoRestore = await previewCsv(user, anchorAcc.id, anchorRows, {
      openingAnchor: anchor,
    });
    expect(pa2NoRestore.opening.equation.newImportMinor).toBe("0");
    expect(pa2NoRestore.opening.proposed.minor).toBe("150000");

    // Committing with restores + anchor + stale expectedOpening (150000) is REJECTED (409)!
    const mismatchAnchorRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pa2NoRestore.batch.id}/commit`,
      headers: writeHeaders(user, `anc-mismatch-${crypto.randomUUID()}`),
      payload: {
        revision: pa2NoRestore.batch.revision,
        inputHash: pa2NoRestore.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: pa2NoRestore.rows[0]!.voidedSource!.effectId!,
            expectedRevision: pa2NoRestore.rows[0]!.voidedSource!.expectedRevision!,
          },
        ],
        openingAnchor: anchor,
        acceptOpeningChange: true,
        expectedOpening: pa2NoRestore.opening.proposed,
      },
    });
    expect(mismatchAnchorRes.statusCode).toBe(409);
    expect(mismatchAnchorRes.json()).toMatchObject({
      code: "OPENING_PREVIEW_MISMATCH",
    });

    // Preview WITH restoreRowIndices: [0] + openingAnchor includes -4299n -> proposed 154299
    const pa2WithRestore = await previewCsv(user, anchorAcc.id, anchorRows, {
      openingAnchor: anchor,
      restoreRowIndices: [0],
    });
    expect(pa2WithRestore.opening.equation.newImportMinor).toBe("-4299");
    expect(pa2WithRestore.opening.proposed).toEqual({
      state: "known",
      on: "2026-03-05",
      minor: "154299",
    });
    expect(pa2WithRestore.opening.requiresAcceptance).toBe(true);

    const ca2Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pa2WithRestore.batch.id}/commit`,
      headers: writeHeaders(user, `anc-c2-${crypto.randomUUID()}`),
      payload: {
        revision: pa2WithRestore.batch.revision,
        inputHash: pa2WithRestore.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: pa2WithRestore.rows[0]!.voidedSource!.effectId!,
            expectedRevision: pa2WithRestore.rows[0]!.voidedSource!.expectedRevision!,
          },
        ],
        openingAnchor: anchor,
        acceptOpeningChange: true,
        expectedOpening: pa2WithRestore.opening.proposed,
      },
    });
    expect(ca2Res.statusCode).toBe(200);
    const ca2 = ca2Res.json() as CommitResponseBody;
    expect(ca2.restoredIds).toEqual([anchorTxId]);
    expect(ca2.opening.on).toBe("2026-03-05");
    expect(ca2.opening.minor).toBe("154299");
    expect(await getPostedAndDelta(user, anchorAcc.id, 154_299n, "2026-03-10")).toEqual([
      1,
      -4299n,
    ]);
  });

  it("[Findings #2 & #3] deterministically orders import_effects by after_revision DESC under identical transaction timestamps and reports EXTERNAL_BOOKING_CONFIRMATION on restored rows at the same timestamp", async () => {
    const user = await signUpUser("OrderAndBlockerFixes");
    const acc = await createAccount(user, {
      name: "OrderBlocker Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    // Use 8 distinct rows so across two same-transaction restore->rollback cycles we have
    // identical created_at timestamps AND multiple UUIDv4 pairs where eff3.id > eff5.id!
    const rows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = Array.from({ length: 8 }, (_, idx) => [
      "2026-03-05",
      `Shop ${idx}`,
      `Item ${idx}`,
      `-${(10 + idx).toFixed(2)}`,
      "PLN",
      `SRC-ORD-${idx}`,
    ]);

    // Cycle 1: Batch 1 creates all 8 txs (after_revision = 1), full rollback voids all 8 (rev = 2)
    const p1 = await previewCsv(user, acc.id, rows);
    const c1 = (
      await app.inject({
        method: "POST",
        url: `/api/v1/imports/${p1.batch.id}/commit`,
        headers: writeHeaders(user, `ord-c1-${crypto.randomUUID()}`),
        payload: { revision: p1.batch.revision, inputHash: p1.batch.inputHash },
      })
    ).json() as CommitResponseBody;
    expect(c1.postedIds).toHaveLength(8);
    await fullRollback(user, p1.batch.id);

    // Stage two active preview batches (p2 & p3) so we can execute BOTH restore->rollback cycles
    // inside ONE PostgreSQL transaction (sharing the exact same now() created_at timestamp!).
    const p2 = await previewCsv(user, acc.id, rows);
    const p3 = await previewCsv(user, acc.id, rows);

    const sameTxResult = await withScope(
      user.ctx,
      async (tx) => {
        // Restore all 8 via p2 (after_revision = 3, created_at = T); final row auto-finalizes p2 to 'committed'!
        for (const r of p2.rows) {
          await restoreSource(
            tx,
            p2.batch.id,
            r.rowId,
            r.voidedSource!.effectId!,
            2n,
          );
        }
        const plan2 = await planRollback(tx, p2.batch.id);
        expect(plan2.blocked).toEqual([]);
        await reverseBatch(tx, user.ctx, p2.batch.id, plan2.digest, "full");

        // Fetch p2's 'restored' effect IDs (after_revision = 3)
        const p2EffsRes = await tx.client.query<{
          id: string;
          transaction_id: string;
          created_at: string;
        }>(
          `SELECT id, transaction_id, created_at::text AS created_at
           FROM public.import_effects
           WHERE batch_id = $1::uuid AND kind = 'restored'`,
          [p2.batch.id],
        );
        const p2EffByTx = new Map(
          p2EffsRes.rows.map((e) => [e.transaction_id, e]),
        );

        // Restore all 8 via p3 (after_revision = 5, EXACT SAME created_at = T!); final row auto-finalizes p3!
        for (const r of p3.rows) {
          const txId = r.voidedSource!.transactionId;
          const p2Eff = p2EffByTx.get(txId)!;
          await restoreSource(tx, p3.batch.id, r.rowId, p2Eff.id, 4n);
        }
        const plan3 = await planRollback(tx, p3.batch.id);
        expect(plan3.blocked).toEqual([]);
        await reverseBatch(tx, user.ctx, p3.batch.id, plan3.digest, "full");

        const p3EffsRes = await tx.client.query<{
          id: string;
          transaction_id: string;
          created_at: string;
        }>(
          `SELECT id, transaction_id, created_at::text AS created_at
           FROM public.import_effects
           WHERE batch_id = $1::uuid AND kind = 'restored'`,
          [p3.batch.id],
        );
        const p3EffByTx = new Map(
          p3EffsRes.rows.map((e) => [e.transaction_id, e]),
        );

        // Prove every single transaction has IDENTICAL created_at on p2 (after_revision=3) and p3 (after_revision=5)
        for (const [txId, eff2] of p2EffByTx) {
          const eff3 = p3EffByTx.get(txId)!;
          expect(eff3.created_at).toBe(eff2.created_at);
        }

        return { p3EffByTx };
      },
      { pool: appPool },
    );

    // Preview p4 MUST deterministically pick p3's effectId (after_revision=5) & expectedRevision="6" for ALL 8 rows!
    const p4 = await previewCsv(user, acc.id, rows);
    expect(p4.summary.restorableCount).toBe(8);
    for (const r of p4.rows) {
      const expectedEff = sameTxResult.p3EffByTx.get(
        r.voidedSource!.transactionId,
      )!;
      expect(r.voidedSource!.eligible).toBe(true);
      expect(r.voidedSource!.effectId).toBe(expectedEff.id);
      expect(r.voidedSource!.expectedRevision).toBe("6");
    }

    // Finding #3 + Block A2 Minor #16: Restore rows 0 and 1 in p4 AND inside the EXACT SAME
    // PostgreSQL transaction (identical created_at === now()):
    // - row 0 gets an external booking_confirmation + later batch row reference from p5
    // - row 1 gets a same-timestamp active unreversed import_effects row from p6 (Query 10 LATER_BATCH_EFFECT!)
    const targetRow = p4.rows[0]!;
    const targetTxId = targetRow.voidedSource!.transactionId;
    const secondRow = p4.rows[1]!;
    const secondTxId = secondRow.voidedSource!.transactionId;
    const p5 = await previewCsv(user, acc.id, [rows[0]!]);
    const p6 = await previewCsv(user, acc.id, [rows[1]!]);

    await withScope(
      user.ctx,
      async (tx) => {
        await restoreSource(
          tx,
          p4.batch.id,
          targetRow.rowId,
          targetRow.voidedSource!.effectId!,
          6n,
        );
        await restoreSource(
          tx,
          p4.batch.id,
          secondRow.rowId,
          secondRow.voidedSource!.effectId!,
          6n,
        );
        await finalizeRestoredBatch(tx, p4.batch.id);

        // Same-transaction external booking confirmation & later batch row reference from p5 on row 0
        // via the supported reconcileDetailed(batchId) commit flow (zero raw SQL batch status overrides!)
        const p5Commit = await reconcileDetailed(
          tx,
          acc.id,
          [
            {
              sourceId: rows[0]![5],
              booked: rows[0]![0],
              occurred: null,
              amount: { minor: -1000n, currency: "PLN" },
              payee: rows[0]![1],
              title: rows[0]![2],
            },
          ],
          {
            batchId: p5.batch.id,
            source: "import:csv",
            onConflict: "throw",
          },
        );
        expect(p5Commit.duplicateIds).toEqual([targetTxId]);

        // Same-transaction active unreversed import_effects row from p6 on restored row 1 (Query 10!)
        await tx.client.query(
          `INSERT INTO public.import_effects (
             workspace_id, scope_id, owner_user_id, visibility,
             batch_id, kind, transaction_id, after_revision, after_digest
           )
           SELECT workspace_id, scope_id, owner_user_id, visibility,
                  $2::uuid, 'bank_match', $1::uuid, 7, $3::text
           FROM public.import_batches
           WHERE id = $2::uuid`,
          [secondTxId, p6.batch.id, "a".repeat(64)],
        );
      },
      { pool: appPool },
    );

    // Rollback plan on p4 MUST report EXTERNAL_BOOKING_CONFIRMATION on row 0 AND
    // LATER_BATCH_EFFECT on row 1 (same-timestamp Query 10, never exempted like source_backfill!)
    const rbPlanRes = await app.inject({
      method: "GET",
      url: `/api/v1/imports/${p4.batch.id}/rollback`,
      headers: readHeaders(user),
    });
    expect(rbPlanRes.statusCode).toBe(200);
    const rbPlan = rbPlanRes.json() as {
      canFullRollback: boolean;
      blocked: Array<{ id: string; reason: string; reasons: string[] }>;
    };
    expect(rbPlan.canFullRollback).toBe(false);
    expect(rbPlan.blocked).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: targetTxId,
          reason: "EXTERNAL_BOOKING_CONFIRMATION",
        }),
        expect.objectContaining({
          id: secondTxId,
          reasons: expect.arrayContaining(["LATER_BATCH_EFFECT"]),
        }),
      ]),
    );

    // Also verify standalone blockers(tx, [targetTxId, secondTxId]) reports all three reasons!
    const blockerMap = await withScope(
      user.ctx,
      (tx) => blockers(tx, [targetTxId, secondTxId]),
      { pool: appPool },
    );
    expect(blockerMap.get(targetTxId) ?? []).toContain("EXTERNAL_BOOKING_CONFIRMATION");
    expect(blockerMap.get(targetTxId) ?? []).toContain("LATER_BATCH_REFERENCE");
    expect(blockerMap.get(secondTxId) ?? []).toContain("LATER_BATCH_EFFECT");
  });

  it("[Finding #4] trims whitespace-padded CSV sourceId in preview voided-candidate inspection and restores cleanly", async () => {
    const user = await signUpUser("TrimmedSourceId");
    const openingMinor = 100_000n;
    const acc = await createAccount(user, {
      name: "Trimmed Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: openingMinor.toString(10),
    });

    const paddedRows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-03-05", "Biedronka", "Groceries", "-42.99", "PLN", "  SRC-PAD-4299  "]];

    const p1 = await previewCsv(user, acc.id, paddedRows);
    expect(p1.rows[0]!.sourceId).toBe("SRC-PAD-4299");
    const c1 = (
      await app.inject({
        method: "POST",
        url: `/api/v1/imports/${p1.batch.id}/commit`,
        headers: writeHeaders(user, `pad-c1-${crypto.randomUUID()}`),
        payload: { revision: p1.batch.revision, inputHash: p1.batch.inputHash },
      })
    ).json() as CommitResponseBody;
    const txId = c1.postedIds[0]!;
    await fullRollback(user, p1.batch.id);

    // Re-upload the SAME whitespace-padded CSV -> preview MUST classify eligible: true (NOT SOURCE_ID_MISMATCH!)
    const p2 = await previewCsv(user, acc.id, paddedRows);
    expect(p2.summary.voidedConflictCount).toBe(1);
    expect(p2.summary.restorableCount).toBe(1);
    expect(p2.rows[0]!.sourceId).toBe("SRC-PAD-4299");
    expect(p2.rows[0]!.voidedSource!.eligible).toBe(true);
    expect(p2.rows[0]!.voidedSource!.sourceId).toBe("SRC-PAD-4299");
    expect(p2.rows[0]!.voidedSource!.rejectionReason).toBeNull();

    const c2Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p2.batch.id}/commit`,
      headers: writeHeaders(user, `pad-c2-${crypto.randomUUID()}`),
      payload: {
        revision: p2.batch.revision,
        inputHash: p2.batch.inputHash,
        restores: [
          {
            rowIndex: 0,
            effectId: p2.rows[0]!.voidedSource!.effectId!,
            expectedRevision: p2.rows[0]!.voidedSource!.expectedRevision!,
          },
        ],
      },
    });
    expect(c2Res.statusCode).toBe(200);
    const c2 = c2Res.json() as CommitResponseBody;
    expect(c2.restoredIds).toEqual([txId]);
    expect(await getPostedAndDelta(user, acc.id, openingMinor, "2026-03-10")).toEqual([
      1,
      -4299n,
    ]);
  });

  it("[Finding #5] rejects standalone restoreSource when booked_on < account.opening_balance_on on a known-opening account", async () => {
    const user = await signUpUser("StandalonePreOpeningGuard");
    const acc = await createAccount(user, {
      name: "Standalone Guard Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    const preRows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [["2026-02-15", "Biedronka", "Pre-opening row", "-42.99", "PLN", "SRC-ST-PRE"]];

    const p1 = await previewCsv(user, acc.id, preRows);
    const c1Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p1.batch.id}/commit`,
      headers: writeHeaders(user, `st-pre-c1-${crypto.randomUUID()}`),
      payload: {
        revision: p1.batch.revision,
        inputHash: p1.batch.inputHash,
        acceptOpeningChange: true,
        expectedOpening: p1.opening.proposed,
      },
    });
    expect(c1Res.statusCode).toBe(200);
    const txId = (c1Res.json() as CommitResponseBody).postedIds[0]!;
    await fullRollback(user, p1.batch.id);

    // Account opening_balance_on is back at 2026-03-01; row booked_on is 2026-02-15
    const p2 = await previewCsv(user, acc.id, preRows);
    expect(p2.rows[0]!.voidedSource!.eligible).toBe(true);

    await expect(
      withScope(
        user.ctx,
        (tx) =>
          restoreSource(
            tx,
            p2.batch.id,
            p2.rows[0]!.rowId,
            p2.rows[0]!.voidedSource!.effectId!,
            BigInt(p2.rows[0]!.voidedSource!.expectedRevision!),
          ),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "RESTORE_REQUIRES_OPENING_REBASE",
    });

    // Transaction remains voided and preview batch revision remains untouched ("1")
    const stateCheck = await withScope(
      user.ctx,
      async (tx) => {
        const txRow = await tx.client.query<{ status: string }>(
          `SELECT status FROM public.transactions WHERE id = $1::uuid`,
          [txId],
        );
        const batchRow = await tx.client.query<{ revision: string }>(
          `SELECT revision::text AS revision FROM public.import_batches WHERE id = $1::uuid`,
          [p2.batch.id],
        );
        return {
          status: txRow.rows[0]!.status,
          batchRevision: batchRow.rows[0]!.revision,
        };
      },
      { pool: appPool },
    );
    expect(stateCheck).toEqual({ status: "voided", batchRevision: "1" });
  });

  it("[Block A2 I2] finalizes expired multi-row partial standalone restore batches for rollback while rejecting expired zero-effect preview batches", async () => {
    const user = await signUpUser("ExpiredPartialStandaloneI2");
    const acc = await createAccount(user, {
      name: "ExpiredPartial Checking",
      openingBalanceOn: "2026-03-01",
      openingBalanceMinor: "100000",
    });

    const twoRows: ReadonlyArray<
      readonly [string, string, string, string, string, string]
    > = [
      ["2026-03-05", "Shop A", "Row 0", "-25.00", "PLN", "I2-EXP-0"],
      ["2026-03-06", "Shop B", "Row 1", "-35.00", "PLN", "I2-EXP-1"],
    ];
    const dupKeepRow: readonly [string, string, string, string, string, string] = [
      "2026-03-07",
      "Shop C",
      "Posted Sibling",
      "-45.00",
      "PLN",
      "I2-EXP-DUP",
    ];
    const confirmedDupRow: readonly [string, string, string, string, string, string] = [
      "2026-03-08",
      "Shop D",
      "Confirmed Sibling",
      "-55.00",
      "PLN",
      "I2-EXP-CONF-DUP",
    ];

    // Seed two committed sibling batches:
    // - siblingTxId appears as an UNCONFIRMED preview-only 'duplicate' row inside pPartial (cleared to 'skip')
    // - confirmedDupTxId has a persisted booking_confirmations row for pPartial (MUST be preserved!)
    const pSibling = await previewCsv(user, acc.id, [dupKeepRow, confirmedDupRow]);
    const cSiblingRes = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${pSibling.batch.id}/commit`,
      headers: writeHeaders(user, `i2-sib-${crypto.randomUUID()}`),
      payload: {
        revision: pSibling.batch.revision,
        inputHash: pSibling.batch.inputHash,
      },
    });
    expect(cSiblingRes.statusCode).toBe(200);
    const [siblingTxId, confirmedDupTxId] = (
      cSiblingRes.json() as CommitResponseBody
    ).postedIds;

    const p1 = await previewCsv(user, acc.id, twoRows);
    const c1Res = await app.inject({
      method: "POST",
      url: `/api/v1/imports/${p1.batch.id}/commit`,
      headers: writeHeaders(user, `i2-c1-${crypto.randomUUID()}`),
      payload: { revision: p1.batch.revision, inputHash: p1.batch.inputHash },
    });
    expect(c1Res.statusCode).toBe(200);
    const [tx0Id] = (c1Res.json() as CommitResponseBody).postedIds;
    await fullRollback(user, p1.batch.id);

    // Stage two multi-row preview batches:
    // - pPartial includes row 0 (voided), row 1 (voided), row 2 (unconfirmed preview 'duplicate' -> siblingTxId),
    //   and row 3 ('duplicate' -> confirmedDupTxId with persisted booking_confirmations for pPartial),
    //   and executes standalone restoreSource on row 0 ONLY (leaving batch in 'preview')
    // - pZeroEffects executes ZERO restores
    const pPartial = await previewCsv(user, acc.id, [
      ...twoRows,
      dupKeepRow,
      confirmedDupRow,
    ]);
    expect(pPartial.rows[2]!.decision).toBe("duplicate");
    expect(pPartial.rows[2]!.transactionId).toBe(siblingTxId);
    expect(pPartial.rows[3]!.decision).toBe("duplicate");
    expect(pPartial.rows[3]!.transactionId).toBe(confirmedDupTxId);
    const pZeroEffects = await previewCsv(user, acc.id, twoRows);

    // Record a persisted booking_confirmations row for row 3 on pPartial (simulating
    // an earlier held reconcile confirmation) so finalizeRestoredBatch MUST preserve row 3!
    await withScope(
      user.ctx,
      async (tx) => {
        await tx.client.query(
          `INSERT INTO public.booking_confirmations (
             workspace_id, scope_id, owner_user_id, visibility,
             transaction_id, batch_id, source, source_ref, confirmed_at
           )
           SELECT workspace_id, scope_id, owner_user_id, visibility,
                  $1::uuid, $2::uuid, 'import:csv', 'I2-EXP-CONF-DUP', now()
           FROM public.import_batches
           WHERE id = $2::uuid`,
          [confirmedDupTxId, pPartial.batch.id],
        );
      },
      { pool: appPool },
    );

    const restoredTx0Id = await withScope(
      user.ctx,
      (tx) =>
        restoreSource(
          tx,
          pPartial.batch.id,
          pPartial.rows[0]!.rowId,
          pPartial.rows[0]!.voidedSource!.effectId!,
          BigInt(pPartial.rows[0]!.voidedSource!.expectedRevision!),
        ),
      { pool: appPool },
    );
    expect(restoredTx0Id).toBe(tx0Id);

    // Age BOTH preview batches into the past so expires_at <= now()
    await withScope(
      user.ctx,
      async (tx) => {
        await tx.client.query(
          `UPDATE public.import_batches
           SET expires_at = now() - interval '1 hour'
           WHERE id = ANY($1::uuid[])`,
          [[pPartial.batch.id, pZeroEffects.batch.id]],
        );
      },
      { pool: appPool },
    );

    // Additional restoreSource on row 1 of the expired preview MUST reject with 409 IMPORT_BATCH_EXPIRED
    await expect(
      withScope(
        user.ctx,
        (tx) =>
          restoreSource(
            tx,
            pPartial.batch.id,
            pPartial.rows[1]!.rowId,
            pPartial.rows[1]!.voidedSource!.effectId!,
            BigInt(pPartial.rows[1]!.voidedSource!.expectedRevision!),
          ),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "IMPORT_BATCH_EXPIRED",
    });

    // Expired preview batch with ZERO persisted import_effects MUST STILL be rejected!
    await expect(
      withScope(
        user.ctx,
        (tx) => finalizeRestoredBatch(tx, pZeroEffects.batch.id),
        { pool: appPool },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "IMPORT_BATCH_EXPIRED",
    });

    // Expired preview batch WITH persisted import_effects MUST finalize cleanly (and be idempotent!)
    await withScope(
      user.ctx,
      (tx) => finalizeRestoredBatch(tx, pPartial.batch.id),
      { pool: appPool },
    );
    await withScope(
      user.ctx,
      (tx) => finalizeRestoredBatch(tx, pPartial.batch.id),
      { pool: appPool },
    );

    // Verify batch is now 'committed', remaining un-restored row 1 is marked 'skip',
    // and rollback cleanly inspects and reverses the applied effect!
    const postFinalizeState = await withScope(
      user.ctx,
      async (tx) => {
        const bRes = await tx.client.query<{ status: string }>(
          `SELECT status FROM public.import_batches WHERE id = $1::uuid`,
          [pPartial.batch.id],
        );
        const rRes = await tx.client.query<{
          row_index: number;
          decision: string;
          transaction_id: string | null;
        }>(
          `SELECT row_index, decision, transaction_id
           FROM public.import_rows
           WHERE batch_id = $1::uuid
           ORDER BY row_index ASC`,
          [pPartial.batch.id],
        );
        return { status: bRes.rows[0]!.status, rows: rRes.rows };
      },
      { pool: appPool },
    );
    expect(postFinalizeState).toEqual({
      status: "committed",
      rows: [
        { row_index: 0, decision: "import", transaction_id: tx0Id },
        { row_index: 1, decision: "skip", transaction_id: null },
        { row_index: 2, decision: "skip", transaction_id: null },
        { row_index: 3, decision: "duplicate", transaction_id: confirmedDupTxId },
      ],
    });

    // Clearing unconfirmed preview 'duplicate' row 2 guarantees siblingTxId stays safe (no
    // spurious LATER_BATCH_REFERENCE), while confirmed row 3 keeps confirmedDupTxId protected!
    const siblingPlan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, pSibling.batch.id),
      { pool: appPool },
    );
    expect(siblingPlan.safe).toEqual([siblingTxId]);
    expect(siblingPlan.blocked).toEqual([
      expect.objectContaining({
        id: confirmedDupTxId,
        reason: "EXTERNAL_BOOKING_CONFIRMATION",
      }),
    ]);

    const rbPlan = await withScope(
      user.ctx,
      (tx) => planRollback(tx, pPartial.batch.id),
      { pool: appPool },
    );
    expect(rbPlan.safe).toEqual([tx0Id]);
    expect(rbPlan.blocked).toEqual([]);

    await withScope(
      user.ctx,
      (tx) => reverseBatch(tx, user.ctx, pPartial.batch.id, rbPlan.digest, "full"),
      { pool: appPool },
    );

    const txAfterRb = await withScope(
      user.ctx,
      async (tx) => {
        const res = await tx.client.query<{ status: string }>(
          `SELECT status FROM public.transactions WHERE id = $1::uuid`,
          [tx0Id],
        );
        return res.rows[0]!.status;
      },
      { pool: appPool },
    );
    expect(txAfterRb).toBe("voided");
  });
});
